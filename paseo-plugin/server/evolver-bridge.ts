import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cliFlag, DEFAULT_TIMEOUT_MS, resolveCliEntry, resolveDataHome, runCliJson } from "./cli-process.ts";
import { manageEvolverScheduler } from "./control-plane.ts";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  EvolverDryRunResult,
  EvolverHostEntry,
  EvolverHostReport,
  EvolverLookupMatch,
  EvolverLookupResult,
  EvolverProjectOverview,
  EvolverRecordMistakeInput,
  EvolverRecordMistakeResult,
  EvolverStatusResult,
  EvolverSyncResult,
} from "../shared/contracts.ts";
import { runLogEntrySchema, scheduleSchema } from "../shared/contracts.ts";

export { resolveCliEntry, resolveEvolverHome, runCliJson, unwrapWindowsCmdShim, type CliResolution } from "./cli-process.ts";
export { createEvolutionSession } from "./evolution-session.ts";
export {
  getEvolverConfig, saveEvolverConfig, subscribeEvolverPack, runEvolverEvolve,
  runEvolverRollback, runEvolverDoctor, manageEvolverScheduler, getEvolverLogs, manageEvolverProject,
  inspectEvolverMethodology, applyEvolverGlobalReview,
} from "./control-plane.ts";

/** The Paseo SDK surface a plugin handler receives (verified against @getpaseo/plugin 0.18.2). */
export type PaseoApi = PluginHandlerContext["paseo"];

export interface EvolverBridgeOptions {
  /** Optional explicit CLI path (settings.cliPath). */
  cliPath?: string;
  /** Optional override of ~/.agent-evolver (settings.evolverHome). */
  evolverHome?: string;
  /** CLI subprocess timeout; defaults to 30_000ms. */
  timeoutMs?: number;
  allowNonZeroJson?: boolean;
  signal?: AbortSignal;
}

const DATE_NAME_RE = /^\d{4}-\d{2}-\d{2}$/;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function capText(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

/** Expand a leading `~` against the real user home; resolve other paths as given. */
function expandHome(inputPath: string): string {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return path.resolve(inputPath);
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}


interface LooseConfig {
  pack?: { localRepo?: unknown; remoteUrl?: unknown };
  targets?: { enabled?: unknown };
  projects?: { defaultScope?: unknown; registered?: unknown };
  schedule?: unknown;
}

function readJsonSafe(file: string): { ok: true; value: unknown } | { ok: false; missing: boolean } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { ok: false, missing: (error as NodeJS.ErrnoException).code === "ENOENT" };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, missing: false };
  }
}

function readTextSafe(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readManifest(file: string): Record<string, unknown> | null {
  const result = readJsonSafe(file);
  return result.ok && isRecord(result.value) ? result.value : null;
}

function readLooseConfig(evolverHome: string): { config: LooseConfig | null; corrupt: boolean } {
  const result = readJsonSafe(path.join(evolverHome, "config.json"));
  if (result.ok && isRecord(result.value)) return { config: result.value as LooseConfig, corrupt: false };
  return { config: null, corrupt: result.ok || !result.missing };
}

function resolveLocalRepo(evolverHome: string, config: LooseConfig | null): string {
  const raw = asString(config?.pack?.localRepo);
  return expandHome(raw ?? path.join(evolverHome, "pack"));
}

interface LooseProject {
  id: string;
  name: string;
  rootPath: string;
  enabled?: unknown;
  publishMode?: unknown;
}

function readRegisteredProjects(config: LooseConfig | null): LooseProject[] {
  const entries = config?.projects?.registered;
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry): entry is LooseProject =>
    isRecord(entry) && typeof entry.id === "string" && typeof entry.name === "string" &&
    typeof entry.rootPath === "string" && entry.rootPath.trim().length > 0,
  );
}

function normalizeProjectPath(input: string): string {
  return path.resolve(input.replace(/[\\/]/g, path.sep));
}

function projectManifestPath(root: string): string {
  return path.join(root, ".evolver", "manifest.json");
}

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

function isDateName(name: string): boolean {
  return DATE_NAME_RE.test(name) && Number.isFinite(Date.parse(`${name}T12:00:00.000Z`));
}

function listDateFiles(dir: string, extension: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(extension) && isDateName(name.slice(0, -extension.length)))
      .sort()
      .reverse();
  } catch {
    return [];
  }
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

function readRecentRetros(retrosDir: string, limit: number): Array<{ date: string; summary: string }> {
  const out: Array<{ date: string; summary: string }> = [];
  for (const name of listDateFiles(retrosDir, ".md")) {
    if (out.length >= limit) break;
    const text = readTextSafe(path.join(retrosDir, name));
    if (text === null) continue;
    out.push({ date: name.slice(0, -".md".length), summary: extractRetroSummary(text) });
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
    const { config, corrupt } = readLooseConfig(evolverHome);
    const localRepo = resolveLocalRepo(evolverHome, config);
    const privateDir = path.join(evolverHome, "private");

    const stateResult = readJsonSafe(path.join(privateDir, "sync-state.json"));
    const state = stateResult.ok && isRecord(stateResult.value) ? stateResult.value : {};

    let deployedTargets: string[] = [];
    const deploymentsRaw = readTextSafe(path.join(privateDir, "deployments.jsonl"));
    if (deploymentsRaw !== null) {
      const lines = deploymentsRaw.split("\n").map((line) => line.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const record: unknown = JSON.parse(lines[i]!);
          if (isRecord(record) && Array.isArray(record.targets)) {
            deployedTargets = asStringArray(record.targets);
            break;
          }
        } catch {
          // Skip corrupt ledger lines; keep scanning older records.
        }
      }
    }
    if (deployedTargets.length === 0) deployedTargets = asStringArray(state.syncedTargets);

    const manifest = readManifest(path.join(localRepo, "manifest.json"));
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
      evolverHome,
      packVersion: asString(manifest?.packVersion) ?? asString(state.currentVersion),
      lastSyncedAt: asString(state.lastSyncedAt),
      lastCheckedAt: asString(state.lastCheckedAt),
      deployedTargets,
      principleCount: Array.isArray(manifest?.principles) ? manifest.principles.length : 0,
      skillCount: Array.isArray(manifest?.skills) ? manifest.skills.length : 0,
      latestScorecard: readLatestScorecard(path.join(privateDir, "metrics", "version-evals")),
      recentRetros: readRecentRetros(path.join(privateDir, "retros"), 3),
      hardenSuggestionsCount: readHardenSuggestionsCount(path.join(privateDir, "metrics", "harden-suggestions.json")),
      defaultScope,
      projectsCount: projects.length,
      projects,
      remoteUrl: asString(config?.pack?.remoteUrl),
      scheduler: health?.ok && health.schedule ? { ok: health.schedulerOk, backend: health.backend, details: health.details, schedule: health.schedule } : null,
      schedule: scheduleSchema.safeParse(config?.schedule).data ?? null,
      rollbackTags,
      recentRunCount: countRecentRuns(path.join(privateDir, "logs", "runs.jsonl")),
      error,
    };
  } catch (error) {
    return { ...empty, ok: false, error: errorMessage(error) };
  }
}

interface CoreCard {
  id: string;
  title: string;
  body: string;
}

/** Parse level-three principle cards using the ID format of the selected pack. */
function parsePrincipleCards(text: string, headingPattern: RegExp): CoreCard[] {
  const cards: CoreCard[] = [];
  for (const section of text.split(/^### /m).slice(1)) {
    const nl = section.indexOf("\n");
    const heading = (nl === -1 ? section : section.slice(0, nl)).trim();
    const body = (nl === -1 ? "" : section.slice(nl + 1)).trim();
    const match = headingPattern.exec(heading);
    if (!match) continue;
    cards.push({ id: match[1]!, title: match[2]!.trim(), body });
  }
  return cards;
}

function skillDocTitle(text: string, fallback: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ")) return trimmed.slice(2).trim();
  }
  return fallback;
}

function excerptAround(text: string, query: string, max: number): string {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return capText(text, max);
  const start = Math.max(0, idx - 200);
  return capText(text.slice(start, start + max), max);
}

type LookupScope = "global" | "project";
const PROJECT_BLOCK_RE = /<!--\s*AGENT-METHODOLOGY-PROJECT:BEGIN(?:\s+[^>]*)?\s*-->([\s\S]*?)<!--\s*AGENT-METHODOLOGY-PROJECT:END\s*-->/;

function resolveLookupProjectRoot(projectDir: string, config: LooseConfig | null): string {
  const dir = normalizeProjectPath(projectDir);
  let best: string | undefined;
  for (const entry of readRegisteredProjects(config)) {
    const root = normalizeProjectPath(entry.rootPath);
    // The native Windows path.relative comparison is case-insensitive.
    const relative = path.relative(root, dir);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
    if (!best || root.length > best.length) best = root;
  }
  return best ?? dir;
}

function skillMatch(
  dir: string,
  name: string,
  text: string,
  scope: LookupScope,
  query?: string,
): EvolverLookupMatch {
  return {
    kind: "skill",
    id: name,
    title: skillDocTitle(text, name),
    excerpt: query ? excerptAround(text, query, 1200) : capText(text, 1200),
    path: `${dir}/${name}/SKILL.md`,
    scope,
  };
}

/** Validate the actual file and its resolved parent chain before reading any pack content. */
function readLookupFile(root: string, file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 512 * 1024) return null;
    const realRoot = fs.realpathSync(root);
    const realFile = fs.realpathSync(file);
    const relative = path.relative(realRoot, realFile);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return null;
    return fs.readFileSync(realFile, "utf8");
  } catch {
    return null;
  }
}

function readLookupManifest(root: string, file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readLookupFile(root, file) ?? "null");
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function readPlaybook(
  root: string,
  scope: LookupScope,
  name: string | null,
  globalRoot: string,
): EvolverLookupMatch | null {
  if (!name || !/^(?:project|methodology)-[a-z0-9._-]*$/i.test(name)) return null;
  if (scope === "project") {
    const dir = ".agents/skills";
    const text = readLookupFile(root, path.join(root, dir, name, "SKILL.md"));
    if (text !== null) return skillMatch(dir, name, text, "project");
  }
  if (name.startsWith("methodology-")) {
    // Follow an explicit project playbook reference to the shared skill, not a global keyword search.
    const dir = "skills";
    const text = readLookupFile(globalRoot, path.join(globalRoot, dir, name, "SKILL.md"));
    if (text !== null) return skillMatch(dir, name, text, "global");
  }
  return null;
}

function lookupPack(root: string, scope: LookupScope, query: string, globalRoot: string): EvolverLookupMatch[] {
  const project = scope === "project";
  const exactId = /^(P|PP)-[A-Z]+-\d{2}$/i.exec(query);
  if (exactId && (exactId[1]!.toUpperCase() === "PP") !== project) return [];

  const manifest = readLookupManifest(root, project ? projectManifestPath(root) : path.join(root, "manifest.json"));
  const principles = Array.isArray(manifest?.principles) ? manifest.principles.filter(isRecord) : [];
  const skills = Array.isArray(manifest?.skills) ? manifest.skills.filter(isRecord) : [];
  const cardsFile = project ? "AGENTS.md" : "CORE.md";
  const text = readLookupFile(root, path.join(root, cardsFile)) ?? "";
  const cards = project
    ? parsePrincipleCards(PROJECT_BLOCK_RE.exec(text)?.[1] ?? "", /^(PP-[A-Z]+-\d{2})\s+(.+)$/)
    : parsePrincipleCards(text, /^(P-[A-Z]+-\d{2})\s+(.+)$/);

  const matches: EvolverLookupMatch[] = [];
  if (exactId) {
    const id = query.toUpperCase();
    const meta = principles.find((principle) => asString(principle.id)?.toUpperCase() === id);
    const card = cards.find((candidate) => candidate.id === id);
    if (!meta && !card) return matches;
    matches.push({
      kind: "principle",
      id,
      title: asString(meta?.title) ?? card?.title ?? id,
      excerpt: capText(card?.body ?? JSON.stringify(meta), 800),
      path: cardsFile,
      scope,
    });
    const playbook = readPlaybook(root, scope, asString(meta?.playbook), globalRoot);
    if (playbook) matches.push(playbook);
    return matches;
  }

  const skillsDir = project ? ".agents/skills" : "skills";
  const prefix = project ? "project-" : "methodology-";
  const skillDocs = new Map<string, string>();
  try {
    for (const name of fs.readdirSync(path.join(root, skillsDir))) {
      if (!name.startsWith(prefix)) continue;
      const doc = readLookupFile(root, path.join(root, skillsDir, name, "SKILL.md"));
      if (doc !== null) skillDocs.set(name, doc);
    }
  } catch {
    // No skills directory: principle cards alone still answer queries.
  }

  const lower = query.toLowerCase();
  const matchedSkills = new Set<string>();
  for (const [name, doc] of skillDocs) {
    const description = asString(skills.find((skill) => asString(skill.name) === name)?.description) ?? "";
    if (name.toLowerCase().includes(lower) || lower.includes(name.toLowerCase()) || description.toLowerCase().includes(lower)) {
      matches.push(skillMatch(skillsDir, name, doc, scope, query));
      matchedSkills.add(name);
    }
  }
  for (const card of cards) {
    const meta = principles.find((principle) => asString(principle.id) === card.id);
    const haystack = `${card.id} ${card.title} ${card.body} ${asString(meta?.targetMistakeClass) ?? ""}`.toLowerCase();
    if (haystack.includes(lower)) {
      matches.push({ kind: "principle", id: card.id, title: card.title, excerpt: capText(card.body, 800), path: cardsFile, scope });
    }
  }
  for (const [name, doc] of skillDocs) {
    if (!matchedSkills.has(name) && doc.toLowerCase().includes(lower)) {
      matches.push(skillMatch(skillsDir, name, doc, scope, query));
    }
  }
  return matches;
}

/** Read compact excerpts from the requested methodology scopes without running the CLI. */
export async function lookupMethodology(
  query: string,
  opts: EvolverBridgeOptions & { scope?: LookupScope | "all"; projectDir?: string } = {},
): Promise<EvolverLookupResult> {
  if (opts.signal?.aborted) return { ok: false, query, matches: [], error: "执行已取消" };
  const trimmed = query.trim();
  if (!trimmed) return { ok: false, query, matches: [], error: "检索词不能为空" };
  const scope = opts.scope ?? "all";
  const projectDir = opts.projectDir?.trim();
  if (scope === "project" && !projectDir) {
    return { ok: false, query: trimmed, matches: [], error: "检索项目方法论需要提供项目目录" };
  }
  try {
  const evolverHome = resolveDataHome(opts.evolverHome);
    const { config } = readLooseConfig(evolverHome);
    const localRepo = resolveLocalRepo(evolverHome, config);
    const projectMatches = scope !== "global" && projectDir
      ? lookupPack(resolveLookupProjectRoot(projectDir, config), "project", trimmed, localRepo)
      : [];
    let globalMatches: EvolverLookupMatch[] = [];
    if (scope !== "project") {
      if (fs.existsSync(localRepo)) {
        globalMatches = lookupPack(localRepo, "global", trimmed, localRepo);
      } else if (projectMatches.length === 0) {
        return { ok: false, query: trimmed, matches: [], error: `方法论包目录不存在：${localRepo}（请先执行 agent-evolver subscribe / sync）` };
      }
    }

    // Keep the existing excerpt cap while reserving room for hits from both packs.
    const limit = 8;
    const globalLimit = Math.max(limit / 2, limit - projectMatches.length);
    const matches = [...globalMatches.slice(0, globalLimit), ...projectMatches].slice(0, limit);
    return { ok: true, query: trimmed, matches, error: null };
  } catch (error) {
    return { ok: false, query: trimmed, matches: [], error: errorMessage(error) };
  }
}

export interface SyncMethodologyOptions extends EvolverBridgeOptions {
  force?: boolean;
  pushHosts?: boolean;
  /** Internal polling seam for tests; production callers omit it. */
  pollIntervalMs?: number;
}

/** Find the last balanced sync-result object, ignoring braces inside JSON strings. */
function extractSyncJson(text: string): Record<string, unknown> | null {
  for (let end = text.lastIndexOf("}"); end >= 0; end = text.lastIndexOf("}", end - 1)) {
    let quoted = false;
    let depth = 0;
    for (let start = end; start >= 0; start--) {
      const char = text[start];
      if (char === '"') {
        let first = start;
        while (first > 0 && text[first - 1] === "\\") first--;
        if ((start - first) % 2 === 0) quoted = !quoted;
      }
      if (quoted) continue;
      if (char === "}") depth++;
      if (char !== "{" || --depth !== 0) continue;
      try {
        const parsed: unknown = JSON.parse(text.slice(start, end + 1));
        if (isRecord(parsed) && (Array.isArray(parsed.syncedTargets) || typeof parsed.skipped === "boolean")) return parsed;
      } catch { /* Not a JSON result. */ }
      break;
    }
    if (end === 0) break;
  }
  return null;
}

function extractCliError(text: string): string | null {
  const explicit = /^Error: (.+)$/m.exec(text);
  if (explicit) return capText(explicit[1]!, 200);
  const missing = /command not found|is not recognized|ENOENT/i.exec(text);
  if (missing) {
    const line = text.split("\n").find((candidate) => candidate.includes(missing[0]));
    return capText(line ?? missing[0], 200);
  }
  return null;
}

interface RemoteTerminalLike {
  capture?: (options?: { stripAnsi?: boolean }) => Promise<{ lines?: unknown[] }>;
  kill?: () => Promise<unknown>;
}

interface RemoteDeadline {
  signal: AbortSignal;
  cancellation(): Error;
  run<T>(call: () => Promise<T>): Promise<T>;
}

function closeRemoteTerminal(terminal: RemoteTerminalLike): Promise<unknown> {
  return Promise.resolve().then(() => terminal.kill?.()).catch(() => undefined);
}

/**
 * Dispatch `agent-evolver sync` on one online remote host through the verified
 * SDK chain: hosts.client(serverId) -> workspaces.list() -> terminals.create()
 * -> capture() -> kill(). Every failure is reported, never thrown.
 */
async function dispatchRemoteSync(
  remote: unknown,
  opts: SyncMethodologyOptions,
  deadline: RemoteDeadline,
): Promise<{ dispatched: boolean; ok: boolean | null; detail: string }> {
  const api = remote as {
    workspaces?: { list?: () => Promise<{ entries?: unknown[] }> };
    terminals?: {
      create?: (options: { workspaceId: string; name?: string; command?: string; args?: string[] }) => Promise<unknown>;
    };
  };
  if (typeof api?.workspaces?.list !== "function" || typeof api?.terminals?.create !== "function") {
    return { dispatched: false, ok: null, detail: "远端 SDK 未提供 workspaces.list / terminals.create，无法派发同步" };
  }
  const listing = await deadline.run(() => api.workspaces!.list!());
  const entries = Array.isArray(listing?.entries) ? listing.entries.filter(isRecord) : [];
  const target =
    entries.find((workspace) => !workspace.archivingAt && workspace.background !== true && workspace.internal !== true) ??
    entries[0];
  const workspaceId = asString(target?.id);
  if (!workspaceId) {
    return { dispatched: false, ok: null, detail: "远端主机没有可用工作区，无法创建同步终端" };
  }
  const args = ["sync", ...(opts.force ? ["--force"] : [])];
  let terminal: RemoteTerminalLike | undefined;
  try {
    terminal = await deadline.run(async () => {
      const created = (await api.terminals!.create!({
        workspaceId, name: "agent-evolver-sync", command: "agent-evolver", args,
      }) ?? {}) as RemoteTerminalLike;
      // This SDK cannot cancel a create already sent. Reap a late terminal
      // without extending the fan-out deadline or issuing another command.
      if (deadline.signal.aborted) void closeRemoteTerminal(created);
      return created;
    });
    const capture = terminal.capture?.bind(terminal);
    if (!capture) return { dispatched: true, ok: false, detail: "同步终端不支持读取结果" };
    const interval = opts.pollIntervalMs ?? 500;
    for (;;) {
      await delay(interval, undefined, { signal: deadline.signal });
      const captured = await deadline.run(() => capture({ stripAnsi: true }));
      const lastText = Array.isArray(captured?.lines)
        ? captured.lines.filter((line): line is string => typeof line === "string").join("\n")
        : "";
      const parsed = extractSyncJson(lastText);
      if (parsed) {
        const version = asString(parsed.version) ?? "未知";
        const targets = asStringArray(parsed.syncedTargets).join(", ") || "无";
        const skipped = parsed.skipped === true ? `（跳过：${asString(parsed.reason) ?? "up-to-date"}）` : "";
        return { dispatched: true, ok: true, detail: `远端同步完成${skipped}：版本 ${version}，目标 ${targets}` };
      }
      const failure = extractCliError(lastText);
      if (failure) return { dispatched: true, ok: false, detail: `远端同步失败：${failure}` };
    }
  } catch (error) {
    return { dispatched: Boolean(terminal), ok: false, detail: `远端同步未确认：${errorMessage(deadline.signal.aborted ? deadline.cancellation() : error)}` };
  } finally {
    if (terminal) {
      const closing = closeRemoteTerminal(terminal);
      if (!deadline.signal.aborted) await deadline.run(() => closing).catch(() => undefined);
    }
  }
}

/**
 * Detect remote Paseo hosts through the real SDK host directory and push sync
 * to online hosts only. Offline/unsupported hosts are reported, never fatal.
 */
async function pushSyncToOnlineHosts(paseo: PaseoApi, opts: SyncMethodologyOptions): Promise<EvolverHostReport> {
  const controller = new AbortController();
  const { signal } = controller;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let cancellation = new Error("在线主机同步已取消");
  const cancel = () => controller.abort();
  const timer = setTimeout(() => {
    cancellation = new Error("在线主机同步超过共享时限 " + timeoutMs + "ms");
    cancel();
  }, timeoutMs);
  if (opts.signal?.aborted) cancel();
  else opts.signal?.addEventListener("abort", cancel, { once: true });
  let removeAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(cancellation);
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      removeAbort = () => signal.removeEventListener("abort", onAbort);
    }
  });
  void aborted.catch(() => undefined);
  // SDK 0.18 host/terminal calls have no signal parameter. Race each wait
  // against the same signal and check it before starting any further call.
  const deadline: RemoteDeadline = {
    signal,
    cancellation: () => cancellation,
    async run<T>(call: () => Promise<T>): Promise<T> {
      if (signal.aborted) throw cancellation;
      return await Promise.race([call(), aborted]);
    },
  };
  try {
    return await dispatchOnlineHosts(paseo, opts, deadline);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", cancel);
    removeAbort();
  }
}

async function dispatchOnlineHosts(paseo: PaseoApi, opts: SyncMethodologyOptions, deadline: RemoteDeadline): Promise<EvolverHostReport> {
  const hostsApi = (paseo as { hosts?: { list?: () => Promise<unknown>; client?: (serverId: string) => Promise<unknown> } }).hosts;
  if (!hostsApi || typeof hostsApi.list !== "function") {
    return { supported: false, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: "当前 Paseo SDK 未提供 hosts.list，无法检测远端主机" };
  }
  let directory: unknown;
  try {
    directory = await deadline.run(() => hostsApi.list!());
  } catch (error) {
    return { supported: true, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: `读取主机列表失败：${errorMessage(error)}` };
  }
  const entries = isRecord(directory) && Array.isArray(directory.hosts) ? directory.hosts.filter(isRecord) : [];
  const hosts = await Promise.all(entries.map(async (entry): Promise<EvolverHostEntry> => {
    const serverId = asString(entry.serverId);
    const status = asString(entry.status) ?? "unknown";
    const online = status === "online" && entry.enabled !== false && serverId !== null;
    const base: EvolverHostEntry = {
      label: asString(entry.label) ?? asString(entry.targetDescription) ?? asString(entry.registrationId) ?? "未知主机",
      serverId,
      status,
      online,
      dispatched: false,
      ok: null,
      detail: null,
    };
    if (!online) {
      return { ...base, detail: `主机处于 ${status} 状态，跳过推送` };
    }
    if (typeof hostsApi.client !== "function") {
      return { ...base, detail: "当前 Paseo SDK 未提供 hosts.client，无法派发同步" };
    }
    try {
      const remote = await deadline.run(() => hostsApi.client!(serverId!));
      return { ...base, ...await dispatchRemoteSync(remote, opts, deadline) };
    } catch (error) {
      return { ...base, ok: false, detail: `派发失败：${errorMessage(error)}` };
    }
  }));
  const onlineCount = hosts.filter((host) => host.online).length;
  return { supported: true, enabled: true, onlineCount, offlineCount: hosts.length - onlineCount, hosts, note: null };
}

/**
 * Run `agent-evolver sync` locally, then optionally push sync to online remote
 * Paseo hosts. A host-side problem never fails the local sync result.
 */
export async function syncMethodology(
  opts: SyncMethodologyOptions = {},
  paseo?: PaseoApi | null,
): Promise<EvolverSyncResult> {
  let result: EvolverSyncResult;
  try {
    const args = ["sync", ...(opts.force ? ["--force"] : [])];
    const res = await runCliJson<Record<string, unknown>>(args, opts);
    result = {
      ok: true,
      skipped: res?.skipped === true,
      reason: asString(res?.reason),
      version: asString(res?.version),
      syncedTargets: asStringArray(res?.syncedTargets),
      warnings: asStringArray(res?.warnings),
      hostReport: null,
      error: null,
    };
  } catch (error) {
    result = {
      ok: false,
      skipped: false,
      reason: null,
      version: null,
      syncedTargets: [],
      warnings: [],
      hostReport: null,
      error: errorMessage(error),
    };
  }
  if (opts.pushHosts) {
    if (!result.ok) {
      result.hostReport = { supported: true, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: "本地同步失败，已跳过在线主机推送" };
    } else if (paseo) {
      try {
        result.hostReport = await pushSyncToOnlineHosts(paseo, opts);
      } catch (error) {
        result.hostReport = { supported: false, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: `在线主机推送异常：${errorMessage(error)}` };
      }
    } else {
      result.hostReport = { supported: false, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: "未传入 Paseo SDK，无法检测远端主机" };
    }
  }
  return result;
}

/** Record a manual mistake into today's evolution pool through the CLI. */
export async function recordMistake(
  input: EvolverRecordMistakeInput,
  opts: EvolverBridgeOptions = {},
): Promise<EvolverRecordMistakeResult> {
  try {
    const args = [
      "record-mistake",
      cliFlag("--summary", input.summary),
      "--severity",
      input.severity ?? "normal",
      cliFlag("--source", input.source ?? "paseo"),
    ];
    if (input.principle) args.push(cliFlag("--principle", input.principle));
    if (input.sessionId) args.push(cliFlag("--session-id", input.sessionId));
    if (input.context) args.push(cliFlag("--context", input.context));
    if (input.scope === "global" || input.scope === "project") args.push("--scope", input.scope);
    const projectDir = input.projectDir?.trim();
    if (projectDir) args.push(cliFlag("--project", projectDir));
    const incident = await runCliJson<Record<string, unknown>>(args, opts);
    const incidentId = asString(incident?.id);
    if (!incidentId) {
      return { ok: false, incidentId: null, date: null, message: "登记失败", error: "CLI 未返回有效的失误记录" };
    }
    const date = asString(incident?.date);
    const scopeNote = input.scope === "project" ? "（请求项目域）" : "";
    return {
      ok: true,
      incidentId,
      date,
      message: `已登记到 ${date ?? "当日"} 进化证据池${scopeNote}：${capText(asString(incident?.summary) ?? input.summary, 120)}`,
      error: null,
    };
  } catch (error) {
    return { ok: false, incidentId: null, date: null, message: "登记失败", error: errorMessage(error) };
  }
}

/** Preview session collection through `collect --dry-run` (zero LLM, zero writes). */
export async function previewCollectDryRun(opts: EvolverBridgeOptions = {}): Promise<EvolverDryRunResult> {
  try {
    const res = await runCliJson<Record<string, unknown>>(["collect", "--dry-run"], opts);
    const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    const bySource: Record<string, number> = {};
    if (isRecord(res?.bySource)) {
      for (const [source, count] of Object.entries(res.bySource)) {
        if (typeof count === "number" && Number.isFinite(count)) bySource[source] = count;
      }
    }
    return {
      ok: true,
      sessionsCollected: num(res?.sessionsCollected),
      arcsStitched: num(res?.arcsStitched),
      incidentsCreated: num(res?.incidentsCreated),
      bySource,
      error: null,
    };
  } catch (error) {
    return { ok: false, sessionsCollected: 0, arcsStitched: 0, incidentsCreated: 0, bySource: {}, error: errorMessage(error) };
  }
}
