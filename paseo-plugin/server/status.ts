import { execFile } from "node:child_process";
import { privateRuleUrl, syncModelSchema } from "../shared/sync-model.ts";
import fs from "node:fs";
import { parseRetroName } from "./retro-names.ts";
import path from "node:path";
import { type EvolverProjectOverview, type EvolverStatusResult, runLogEntrySchema, scheduleSchema } from "../shared/contracts.ts";
import { errorMessage, isRecord, asString, asStringArray, capText, isFile, readJsonSafe, readTextSafe, readManifest, readLooseConfig, resolveLocalRepo, readRegisteredProjects, normalizeProjectPath, projectManifestPath, listDateFiles, type LooseProject } from "./bridge-fs.ts";
import { coreVersion, resolveCliEntry, resolveDataHome } from "./cli-process.ts";
import { manageEvolverScheduler } from "./control-plane.ts";
import type { EvolverBridgeOptions } from "./types.ts";

function countProjectReviews(privateDir: string, id: string): number {
  // CLI project IDs are single, filesystem-safe segments. Do not follow a malformed ID out of projects/.
  if (!/^[a-z0-9._-]+$/i.test(id) || id === "." || id === "..") return 0;
  try {
    return fs.readdirSync(path.join(privateDir, "projects", id, "reviews"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

function readProjectOverview(entry: LooseProject, privateDir: string): EvolverProjectOverview {
  const manifest = readManifest(projectManifestPath(normalizeProjectPath(entry.rootPath)));
  return {
    id: entry.id,
    name: entry.name,
    rootPath: entry.rootPath,
    enabled: entry.enabled !== false,
    publishMode: entry.publishMode === "auto" ? "auto" : "review",
    packVersion: asString(manifest?.packVersion),
    principleCount: Array.isArray(manifest?.principles) ? manifest.principles.length : 0,
    pendingReviewsCount: countProjectReviews(privateDir, entry.id),
  };
}

function readLatestScorecard(evalsDir: string): EvolverStatusResult["latestScorecard"] {
  for (const name of listDateFiles(evalsDir, ".json")) {
    const result = readJsonSafe(path.join(evalsDir, name));
    if (!result.ok || !isRecord(result.value)) continue;
    const card = result.value;
    const decision = isRecord(card.rollbackDecision) ? card.rollbackDecision : {};
    return {
      date: asString(card.date) ?? name.slice(0, -".json".length),
      activeVersion: asString(card.activeVersion),
      totalIncidents: typeof card.totalIncidents === "number" ? card.totalIncidents : 0,
      rollbackDecision: {
        shouldRollback: decision.shouldRollback === true,
        tier: asString(decision.tier) ?? "none",
        reason: asString(decision.reason) ?? "",
      },
    };
  }
  return null;
}

function extractRetroSummary(text: string): string {
  const marker = "## Analysis Summary";
  const idx = text.indexOf(marker);
  if (idx !== -1) {
    const after = text.slice(idx + marker.length);
    const nextSection = after.search(/^## /m);
    const body = (nextSection === -1 ? after : after.slice(0, nextSection)).trim();
    if (body) return capText(body, 200);
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(">") || trimmed.startsWith("<!--")) continue;
    return capText(trimmed.replace(/^[-*]\s*/, ""), 200);
  }
  return "";
}

function readRecentRetros(retrosDir: string, limit: number): Array<{ date: string; mode?: "daily" | "weekly"; summary: string }> {
  const out: ReturnType<typeof readRecentRetros> = [];
  let names: string[];
  try { names = fs.readdirSync(retrosDir, { withFileTypes: true }).filter((entry) => entry.isFile()).map(({ name }) => name); }
  catch { return out; }
  const modeOrder = { weekly: 2, daily: 1, legacy: 0 };
  const retros = names.flatMap((name) => {
    const retro = parseRetroName(name);
    return retro ? [{ name, ...retro }] : [];
  }).sort((a, b) => b.date.localeCompare(a.date) ||
    modeOrder[b.mode ?? "legacy"] - modeOrder[a.mode ?? "legacy"]);
  for (const { name, ...retro } of retros) {
    if (out.length >= limit) break;
    const text = readTextSafe(path.join(retrosDir, name));
    if (text === null) continue;
    out.push({ ...retro, summary: extractRetroSummary(text) });
  }
  return out;
}

function readHardenSuggestionsCount(file: string): number {
  const result = readJsonSafe(file);
  return result.ok && Array.isArray(result.value) ? result.value.length : 0;
}

function countRecentRuns(file: string): number {
  return (readTextSafe(file) ?? "").split("\n").reduce((count, line) => {
    try { return count + Number(runLogEntrySchema.safeParse(JSON.parse(line)).success); }
    catch { return count; }
  }, 0);
}

function listRollbackTags(repo: string): Promise<string[]> {
  // Don't accidentally read tags from a parent Git worktree.
  if (!fs.existsSync(path.join(repo, ".git"))) return Promise.resolve([]);
  return new Promise((resolve) => execFile(
    "git", ["tag", "--list", "--sort=-version:refname"],
    { cwd: repo, timeout: 3_000, windowsHide: true, maxBuffer: 1024 * 1024 },
    (error, stdout) => resolve(error ? [] : stdout.split(/\r?\n/).filter((tag) => /^v?\d+\.\d+\.\d+$/.test(tag))),
  ));
}

/**
 * Read local evolver state without a CLI command unless health is requested. Missing or
 * corrupt files degrade to null/empty fields instead of throwing.
 */
export async function getEvolverStatus(opts: EvolverBridgeOptions & { includeScheduler?: boolean } = {}): Promise<EvolverStatusResult> {
  const evolverHome = resolveDataHome(opts.evolverHome);
  const empty: EvolverStatusResult = {
    ok: true,
    installed: false,
    cliPath: null,
    coreVersion: null,
    managedCorePath: null,
    evolverHome,
    packVersion: null,
    lastSyncedAt: null,
    lastCheckedAt: null,
    deployedTargets: [],
    principleCount: 0,
    skillCount: 0,
    latestScorecard: null,
    recentRetros: [],
    hardenSuggestionsCount: 0,
    defaultScope: "global",
    projectsCount: 0,
    projects: [],
    remoteUrl: null,
    scheduler: null,
    schedule: null,
    rollbackTags: [],
    recentRunCount: 0,
    error: null,
  };
  try {
    const cli = resolveCliEntry(opts.cliPath, { evolverHome });
    const managedCli = path.join(evolverHome, "core", "dist", "cli.js");
    const { config, corrupt } = readLooseConfig(evolverHome);
    const localRepo = resolveLocalRepo(evolverHome, config);
    const privateDir = path.join(evolverHome, "private");

    const stateResult = readJsonSafe(path.join(privateDir, "sync-state.json"));
    const state = stateResult.ok && isRecord(stateResult.value) ? stateResult.value : {};

    let deployedTargets: string[] = [];
    let lastDeploymentAt: string | null = null;
    const deploymentsRaw = readTextSafe(path.join(privateDir, "deployments.jsonl"));
    if (deploymentsRaw !== null) {
      const lines = deploymentsRaw.split("\n").map((line) => line.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const record: unknown = JSON.parse(lines[i]!);
          if (isRecord(record) && Array.isArray(record.targets)) {
            deployedTargets = asStringArray(record.targets);
            lastDeploymentAt = asString(record.deployedAt);
            break;
          }
        } catch {
          // Skip corrupt ledger lines; keep scanning older records.
        }
      }
    }
    if (deployedTargets.length === 0) deployedTargets = asStringArray(state.syncedTargets);

    const manifest = readManifest(path.join(localRepo, "manifest.json"));
    const activeSource = asString(config?.pack?.remoteUrl);
    const remoteUrl = activeSource && !privateRuleUrl(activeSource) ? activeSource : null;
    const syncModel = config?.schemaVersion === 2 ? syncModelSchema.safeParse(config.syncModel).data : undefined;
    const storedPublication = syncModel ? readJsonSafe(path.join(privateDir, "pending-rule-publication.json")) : null;
    const pending = storedPublication?.ok && isRecord(storedPublication.value) ? storedPublication.value : null;
    const candidate = pending && typeof pending.repo === "string" && path.resolve(pending.repo) === path.resolve(localRepo) &&
      typeof pending.head === "string" && pending.head ? pending : null;
    const release = isRecord(candidate?.release) ? candidate.release : null;
    const tagPending = release?.branchConfirmed === true && release.source === remoteUrl && release.branch === config?.pack?.branch;
    const configuredScope = config?.projects?.defaultScope;
    const defaultScope = configuredScope === "project" || configuredScope === "all" ? configuredScope : "global";
    const projects = readRegisteredProjects(config).map((entry) => readProjectOverview(entry, privateDir));

    const configFile = path.join(evolverHome, "config.json");
    const installed = !corrupt && cli.ok && fs.existsSync(configFile);
    const error = !cli.ok
      ? cli.error
      : corrupt
        ? `${configFile} 已损坏无法解析，请修复或重新初始化 agent-evolver`
        : null;

    const [rollbackTags, health] = await Promise.all([
      listRollbackTags(localRepo),
      cli.ok && opts.includeScheduler
        ? manageEvolverScheduler({ action: "status" }, { ...opts, timeoutMs: 5_000 })
        : null,
    ]);
    return {
      ok: true,
      installed,
      cliPath: cli.ok ? cli.entry : null,
      coreVersion: coreVersion(evolverHome, cli),
      managedCorePath: isFile(managedCli) ? managedCli : null,
      evolverHome,
      packVersion: asString(manifest?.packVersion) ?? asString(state.currentVersion),
      lastSyncedAt: asString(state.lastSyncedAt),
      lastCheckedAt: asString(state.lastCheckedAt),
      lastPulledAt: asString(state.lastPulledAt),
      ...(syncModel ? { syncModel, lastRemoteHead: asString(state.remoteHash), lastDeploymentAt,
        publicationState: candidate ? (tagPending ? "tag-pending" : candidate.deploymentCandidate ? "deployment-pending" : "pending") : undefined } : {}),
      deployedTargets,
      principleCount: Array.isArray(manifest?.principles) ? manifest.principles.length : 0,
      skillCount: Array.isArray(manifest?.skills) ? manifest.skills.length : 0,
      latestScorecard: readLatestScorecard(path.join(privateDir, "metrics", "version-evals")),
      recentRetros: readRecentRetros(path.join(privateDir, "retros"), 3),
      hardenSuggestionsCount: readHardenSuggestionsCount(path.join(privateDir, "metrics", "harden-suggestions.json")),
      defaultScope,
      projectsCount: projects.length,
      projects,
      remoteUrl,
      scheduler: health?.ok && health.schedule ? { ok: health.schedulerOk, backend: health.backend, details: health.details, schedule: health.schedule,
        available: health.available, unavailableReason: health.unavailableReason, platform: health.platform } : null,
      schedule: scheduleSchema.safeParse(config?.schedule).data ?? null,
      rollbackTags,
      recentRunCount: countRecentRuns(path.join(privateDir, "logs", "runs.jsonl")),
      error,
    };
  } catch (error) {
    return { ...empty, ok: false, error: errorMessage(error) };
  }
}
