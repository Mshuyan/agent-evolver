import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getGlobalDenylistPatterns } from "../config.js";
import { expandTilde, resolveProjectPrivatePaths, resolveProjectRepoPaths, type EvolverPaths } from "../paths.js";
import { readManifest } from "../pack/manifest.js";
import { readProjectManifest } from "../pack/project-pack.js";
import type {
  EvolverConfig,
  FrictionSignal,
  NormalizedArc,
  NormalizedSession,
  PrincipleMeta,
  ProjectEvolutionEntry,
  RedactedIncident,
  WatermarkEntry,
  WatermarkStore,
  FailedSource,
} from "../types.js";
import { appendJsonl, readJson, readJsonl, writeJsonAtomic } from "../utils/fs.js";
import { gitResolveRepoRoot } from "../utils/git.js";
import { withFileLockSync } from "../utils/lock.js";
import { formatDateInTimezone } from "../utils/time.js";
import { collectAntigravitySessions } from "./adapters/antigravity.js";
import { collectClaudeSessions } from "./adapters/claude.js";
import { collectCodexSessions } from "./adapters/codex.js";
import { collectDshSessions } from "./adapters/dsh.js";
import { collectOpenCodeSessions } from "./adapters/opencode.js";
import { loadPaseoAgentIndex } from "./adapters/shared.js";
import { attributeVersion, loadDeployments, projectExposureDeployments } from "./attribution.js";
import { detectFrictionSignals, extractSkillReads, inferMistakeClass } from "./detectors.js";
import { canonicalizeSession, isInternalEvolverSession } from "./normalize.js";
import { redactProjectText, redactText, type RedactOptions } from "./redactor.js";
import { stitchTaskArcs } from "./stitcher.js";

export interface CollectOptions {
  since?: string;
  dryRun?: boolean;
  ignoreWatermarks?: boolean;
}

export interface CollectSummary {
  sessionsCollected: number;
  arcsStitched: number;
  incidentsCreated: number;
  bySource: Record<string, number>;
  failedSources: FailedSource[];
  sessions: NormalizedSession[];
  arcs: NormalizedArc[];
  incidents: RedactedIncident[];
  projectIncidents?: Record<string, RedactedIncident[]>;
  byProject?: Record<string, number>;
  /** Non-fatal adapter warnings (e.g. undecodable DSH session files). */
  warnings?: string[];
}

export function incompleteEvidenceReason(failedSources: readonly FailedSource[]): string | undefined {
  if (!failedSources.length) return undefined;
  return "Incomplete collection evidence; unattended changes blocked. Failed sources: " +
    failedSources.map(({ source, error }) => source + " (" + error + ")").join(", ");
}

/** Load pack principles for semantic override attribution; best-effort. */
function loadPackPrinciples(config: EvolverConfig, paths: EvolverPaths): PrincipleMeta[] | undefined {
  try {
    const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
    const manifestPath = path.join(packDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) return undefined;
    return readManifest(packDir).principles;
  } catch {
    return undefined;
  }
}

function slashPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function projectPathKey(value: string): string {
  const normalized = slashPath(value);
  return process.platform === "win32" || /^[a-z]:/i.test(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

/** Lexical matching also works against paths recorded on another platform. */
export function isPathWithinProject(value: string, root: string): boolean {
  const normalized = projectPathKey(value);
  const parent = projectPathKey(root);
  return normalized === parent || normalized.startsWith(`${parent}/`);
}

function resolveSessionPath(cwd: string): string {
  const normalized = cwd.replace(/\\/g, "/");
  return path.win32.isAbsolute(normalized) && /^[a-z]:/i.test(normalized) && process.platform !== "win32"
    ? path.win32.normalize(normalized)
    : path.resolve(normalized);
}

export function matchEnabledProject(
  cwd: string | null | undefined,
  registered: ProjectEvolutionEntry[]
): ProjectEvolutionEntry | null {
  if (!cwd || !registered.some((entry) => entry.enabled)) return null;
  const resolved = resolveSessionPath(cwd);
  const gitRoot = gitResolveRepoRoot(resolved);
  let best: ProjectEvolutionEntry | null = null;
  for (const entry of registered) {
    if (!entry.enabled) continue;
    if (
      (isPathWithinProject(resolved, entry.rootPath) ||
        (gitRoot !== null && isPathWithinProject(gitRoot, entry.rootPath))) &&
      (!best || slashPath(entry.rootPath).length > slashPath(best.rootPath).length)
    ) {
      best = entry;
    }
  }
  return best;
}

export { redactProjectText } from "./redactor.js";

function resolveIncidentFacts(
  sig: FrictionSignal,
  session: NormalizedSession,
  arc: NormalizedArc,
  fallbackOccurredAt: string,
  timezone: string,
) {
  const occurredAt = [
    session.turns.find((turn) => turn.index === sig.turnIndex)?.timestamp,
    session.endedAt, session.startedAt, arc.endedAt, arc.startedAt,
  ].find((time): time is string => Boolean(time && Number.isFinite(Date.parse(time)))) ?? fallbackOccurredAt;
  const normalizedExcerpt = sig.evidenceExcerpt.normalize("NFC").trim().replace(/\s+/g, " ");
  const excerptHash = crypto.createHash("sha256").update(normalizedExcerpt).digest("hex").slice(0, 12);
  const id = crypto.createHash("sha256")
    .update(JSON.stringify([session.source, session.sessionId, sig.turnIndex, sig.type, excerptHash]))
    .digest("hex").slice(0, 16);
  return {
    id,
    occurredAt,
    date: formatDateInTimezone(new Date(occurredAt), timezone),
    sources: [session.source],
    sessionIds: [session.sessionId],
  };
}

function incidentExcerptOptions(sig: FrictionSignal): Pick<RedactOptions, "truncateMode"> {
  return sig.type === "USER_CORRECTION" || sig.type === "SESSION_REVIEW_SAMPLE" ? { truncateMode: "head" } : {};
}

function inferSignalClass(signal: FrictionSignal): string | undefined {
  if (signal.type === "SESSION_REVIEW_SAMPLE") return undefined;
  // The added context aids reflection, but does not redefine what the user corrected.
  const evidence = signal.type === "USER_CORRECTION"
    ? signal.evidenceExcerpt.split("\n", 1)[0] ?? signal.evidenceExcerpt
    : signal.evidenceExcerpt;
  return inferMistakeClass(signal.type, evidence);
}

interface IncidentCandidate {
  incident: RedactedIncident;
  legacyId: (row: RedactedIncident) => string;
}

function incidentCandidate(incident: RedactedIncident, signal: FrictionSignal): IncidentCandidate {
  return {
    incident,
    legacyId: (row) => {
      const origin = incident.scope === "project"
        ? [incident.projectId, row.arcId, incident.sessionIds[0]]
        : [row.arcId];
      const fields = [...origin, signal.type, signal.turnIndex, signal.summary];
      if (incident.scope !== "project" && signal.type === "SESSION_REVIEW_SAMPLE") {
        fields.push(row.sessionIds.join(","));
      }
      return crypto.createHash("sha256").update(fields.join(":")).digest("hex").slice(0, 16);
    },
  };
}

function persistIncidents(incidentsDir: string, candidates: IncidentCandidate[]): RedactedIncident[] {
  const accepted: RedactedIncident[] = [];
  const existingByDate = new Map<string, {
    ids: Set<string>;
    bySession: Map<string, RedactedIncident[]>;
  }>();
  const key = (sessionId: string, signal: string) => JSON.stringify([sessionId, signal]);
  for (const { incident, legacyId } of candidates) {
    const dayFile = path.join(incidentsDir, `${incident.date}.jsonl`);
    let seen = existingByDate.get(incident.date);
    if (!seen) {
      seen = { ids: new Set(), bySession: new Map() };
      for (const row of readJsonl<RedactedIncident>(dayFile)) {
        if (!row || typeof row.id !== "string") continue;
        seen.ids.add(row.id);
        if (!Array.isArray(row.sessionIds) || !Array.isArray(row.sources)) continue;
        for (const sessionId of row.sessionIds) {
          const sessionKey = key(sessionId, row.signalType);
          const rows = seen.bySession.get(sessionKey) ?? [];
          rows.push(row);
          seen.bySession.set(sessionKey, rows);
        }
      }
      existingByDate.set(incident.date, seen);
    }
    if (seen.ids.has(incident.id) || seen.bySession.get(key(incident.sessionIds[0]!, incident.signalType))
      ?.some((row) => row.contextExcerpt === incident.contextExcerpt &&
        incident.sources.every((source) => row.sources.includes(source)) && row.id === legacyId(row))) continue;
    appendJsonl(dayFile, incident);
    seen.ids.add(incident.id);
    accepted.push(incident);
  }
  return accepted;
}

function loadWatermarks(file: string): WatermarkStore {
  return readJson<WatermarkStore>(file, { schemaVersion: 1, entries: {} });
}

function sameWatermark(a?: WatermarkEntry, b?: WatermarkEntry): boolean {
  return a?.mtimeMs === b?.mtimeMs && a?.size === b?.size &&
    a?.lastTimestamp === b?.lastTimestamp && a?.lastLine === b?.lastLine;
}

function mergeWatermarks(file: string, baseline: WatermarkStore, updates: Map<string, WatermarkEntry>): void {
  if (!updates.size) return;
  const current = loadWatermarks(file);
  for (const [key, update] of updates) {
    const committed = current.entries[key];
    // An overlapping run may already have committed newer progress. For
    // ambiguous ties use its signature rather than imposing an order on sizes
    // (a replacement/checkpoint can shrink a file).
    if (!committed || sameWatermark(committed, baseline.entries[key]) ||
        (update.mtimeMs > committed.mtimeMs &&
          (update.lastTimestamp ?? "") >= (committed.lastTimestamp ?? ""))) {
      current.entries[key] = update;
    }
  }
  writeJsonAtomic(file, current);
}

export async function collectSessionsAndIncidents(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: CollectOptions
): Promise<CollectSummary> {
  const ignoreWatermarks = Boolean(opts?.ignoreWatermarks);
  // With --ignore-watermarks we run against a disposable in-memory store and
  // NEVER write it back over the persisted watermarks (which would reset
  // incremental collection for every later run).
  const persisted = loadWatermarks(paths.watermarksFile);
  const baseline: WatermarkStore = ignoreWatermarks || opts?.dryRun
    ? { schemaVersion: 1, entries: {} }
    : persisted;
  const priorKeys = Object.keys(persisted.entries);
  const watermarkUpdates = new Map<string, WatermarkEntry>();

  const sinceMs = opts?.since ? Date.parse(opts.since) : undefined;
  const paseoIndex =
    config.paseo.enabled === "off"
      ? undefined
      : loadPaseoAgentIndex(paths.paseoAgentsDir);

  const warnings: string[] = [];
  const failedSources: FailedSource[] = [];
  const adapterOpts = {
    sinceMs: sinceMs && Number.isFinite(sinceMs) ? sinceMs : undefined,
    ignoreWatermarks: Boolean(ignoreWatermarks || opts?.dryRun),
    paseoIndex,
    warnings,
  };

  const allSessions: NormalizedSession[] = [];
  const bySource: Record<string, number> = {};

  const adapters = {
    claude: [collectClaudeSessions, paths.claudeProjectsDir],
    antigravity: [collectAntigravitySessions, paths.antigravityBrainDir],
    dsh: [collectDshSessions, paths.dshSessionsDir],
    opencode: [collectOpenCodeSessions, paths.opencodeDb],
    codex: [collectCodexSessions, paths.codexSessionsDir],
  } as const;
  for (const source of config.sources.enabled) {
    bySource[source] = 0;
    const adapter = adapters[source];
    if (!adapter) continue;
    const [collect, input] = adapter;
    const localWatermarks = structuredClone(baseline);
    const reportFailure = (error: unknown) => {
      const summary = redactText(error instanceof Error ? error.message : String(error), {
        homeDir: paths.homeDir,
        denylistPatterns: getGlobalDenylistPatterns(config),
      }).replace(/\s+/g, " ").slice(0, 300) || "Unknown adapter error";
      warnings.push(`${source} adapter failed: ${summary}`);
      if (!failedSources.some((failure) => failure.source === source)) {
        failedSources.push({ source, error: summary });
      }
    };
    try {
      if (!fs.existsSync(input) && priorKeys.some((key) => key.startsWith(source + ":") || key.startsWith(source + "-"))) {
        throw new Error("Previously collected source input is missing");
      }
      const batch = (await collect(input, localWatermarks, { ...adapterOpts, reportFailure }))
        .map((raw) => canonicalizeSession(raw, extractSkillReads))
        .filter((session) => !isInternalEvolverSession(session));
      for (const session of batch) allSessions.push(session);
      bySource[source] = batch.length;
      for (const [key, update] of Object.entries(localWatermarks.entries)) {
        if (!sameWatermark(update, baseline.entries[key])) watermarkUpdates.set(key, update);
      }
    } catch (error) {
      reportFailure(error);
    }
  }

  const deployments = loadDeployments(paths.deploymentsFile);
  const principles = loadPackPrinciples(config, paths);
  for (const session of allSessions) {
    session.effectiveVersion = attributeVersion(session.startedAt, deployments);
    session.frictionSignals = detectFrictionSignals(session, principles);
  }

  const arcs = config.sources.arcStitching.enabled
    ? stitchTaskArcs(allSessions, config.sources.arcStitching.maxGapMinutes)
    : allSessions.map((s) => {
        const arc: NormalizedArc = {
          arcId: s.sessionId,
          sources: [s.source],
          sessionIds: [s.sessionId],
          linkReason: "single" as const,
          cwd: s.cwd,
          startedAt: s.startedAt,
          endedAt: s.endedAt,
          effectiveVersion: s.effectiveVersion,
          sessions: [s],
          frictionSignals: s.frictionSignals,
        };
        if (s.skillReads && s.skillReads.length > 0) arc.skillReads = [...s.skillReads];
        if (s.gitBranch) arc.gitBranch = s.gitBranch;
        if (s.tokenUsage) arc.tokenUsage = { ...s.tokenUsage };
        return arc;
      });

  const registered = config.projects?.registered ?? [];
  const matchCache = new Map<string | null, ProjectEvolutionEntry | null>();
  const match = (cwd: string | null) => {
    if (!matchCache.has(cwd)) matchCache.set(cwd, matchEnabledProject(cwd, registered));
    return matchCache.get(cwd) ?? null;
  };
  const workspaceRoots = [...new Set([
    ...allSessions.flatMap((s) => s.cwd ? [s.cwd] : []),
    ...registered.filter((entry) => entry.enabled).map((entry) => entry.rootPath),
  ].map(slashPath).filter(Boolean))];
  const globalWorkspaceRoots = [...new Set([
    ...workspaceRoots,
    ...registered.map((entry) => slashPath(entry.rootPath)).filter(Boolean),
  ])];
  const globalRedactOpts = {
    homeDir: paths.homeDir,
    workspaceRoots: globalWorkspaceRoots,
    denylistPatterns: getGlobalDenylistPatterns(config),
  };
  const candidates: IncidentCandidate[] = [];
  const projectState = new Map<string, {
    privatePaths: ReturnType<typeof resolveProjectPrivatePaths>;
    manifest: ReturnType<typeof readProjectManifest> | null;
    deployments: ReturnType<typeof loadDeployments>;
    redactOpts: RedactOptions;
    candidates: IncidentCandidate[];
  }>();
  const nowIso = new Date().toISOString();

  for (const arc of arcs) {
    for (const session of arc.sessions) {
      for (const sig of session.frictionSignals) {
        const identity = resolveIncidentFacts(sig, session, arc, nowIso, config.schedule.timezone);
        candidates.push(incidentCandidate({
          ...identity,
          arcId: arc.arcId,
          effectiveVersion: session.effectiveVersion,
          signalType: sig.type,
          severity: sig.severity,
          summary: redactText(sig.summary, globalRedactOpts),
          contextExcerpt: redactText(sig.evidenceExcerpt, { ...globalRedactOpts, ...incidentExcerptOptions(sig) }),
          suspectedOverridePrincipleId: sig.suspectedOverridePrincipleId,
          createdAt: nowIso,
          inferredMistakeClass: inferSignalClass(sig),
          scope: "global",
          projectId: match(session.cwd)?.id ?? null,
          projectRoot: null,
        }, sig));
      }
    }

    const projectSessions = new Map<ProjectEvolutionEntry, NormalizedSession[]>();
    for (const session of arc.sessions) {
      const owner = match(session.cwd);
      if (!owner) continue;
      const sessions = projectSessions.get(owner) ?? [];
      sessions.push(session);
      projectSessions.set(owner, sessions);
    }
    for (const [owner, sessions] of projectSessions) {
      collectProjectIncidents(owner, sessions, arc);
    }
  }

  function collectProjectIncidents(
    project: ProjectEvolutionEntry,
    sessions: NormalizedSession[],
    arc: NormalizedArc,
  ): void {
    let state = projectState.get(project.id);
    if (!state) {
      const privatePaths = resolveProjectPrivatePaths(paths, project.id);
      const { manifestFile } = resolveProjectRepoPaths(project.rootPath);
      let manifest: ReturnType<typeof readProjectManifest> | null = null;
      try {
        if (fs.existsSync(manifestFile)) manifest = readProjectManifest(manifestFile);
      } catch (error) {
        warnings.push(`Project ${project.id} manifest unavailable for attribution: ${(error as Error).message}`);
      }
      state = {
        privatePaths,
        manifest,
        deployments: projectExposureDeployments(loadDeployments(privatePaths.deploymentsFile), manifest),
        redactOpts: {
          homeDir: paths.homeDir,
          workspaceRoots: workspaceRoots.filter((root) => match(root)?.id !== project.id),
          denylistPatterns: config.redaction.denylistPatterns,
        },
        candidates: [],
      };
      projectState.set(project.id, state);
    }
    const projectPrinciples = state.manifest?.principles;
    for (const session of sessions) {
      const effectiveVersion = attributeVersion(session.startedAt, state.deployments);
      const signals: FrictionSignal[] = projectPrinciples?.length
        ? detectFrictionSignals(session, projectPrinciples)
        : session.frictionSignals;
      for (const sig of signals) {
        const identity = resolveIncidentFacts(sig, session, arc, nowIso, config.schedule.timezone);
        state.candidates.push(incidentCandidate({
          ...identity,
          arcId: arc.arcId,
          effectiveVersion,
          signalType: sig.type,
          severity: sig.severity,
          summary: redactProjectText(sig.summary, project.rootPath, state.redactOpts),
          contextExcerpt: redactProjectText(sig.evidenceExcerpt, project.rootPath, {
            ...state.redactOpts,
            ...incidentExcerptOptions(sig),
          }),
          suspectedOverridePrincipleId: sig.suspectedOverridePrincipleId,
          createdAt: nowIso,
          inferredMistakeClass: inferSignalClass(sig),
          scope: "project",
          projectId: project.id,
          projectRoot: project.rootPath,
        }, sig));
      }
    }
  }

  const commitProjects = () => Object.fromEntries([...projectState].map(([id, state]) => [
    id,
    opts?.dryRun || state.candidates.length === 0
      ? state.candidates.map(({ incident }) => incident)
      : withFileLockSync(state.privatePaths.lockFile, () =>
          persistIncidents(state.privatePaths.incidentsDir, state.candidates)),
  ]));
  const { incidents, projectIncidents } = opts?.dryRun
    ? { incidents: candidates.map(({ incident }) => incident), projectIncidents: commitProjects() }
    : withFileLockSync(paths.lockFile, () => {
        const incidents = persistIncidents(paths.incidentsDir, candidates);
        const projectIncidents = commitProjects();
        // A failed incident write must leave source progress retryable.
        if (!ignoreWatermarks) mergeWatermarks(paths.watermarksFile, baseline, watermarkUpdates);
        return { incidents, projectIncidents };
      });
  const byProject = Object.fromEntries(Object.entries(projectIncidents).map(([id, items]) => [id, items.length]));

  return {
    sessionsCollected: allSessions.length,
    arcsStitched: arcs.length,
    incidentsCreated: incidents.length,
    bySource,
    failedSources,
    sessions: allSessions,
    arcs,
    incidents,
    ...(registered.some((entry) => entry.enabled) ? { projectIncidents, byProject } : {}),
    warnings,
  };
}
