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
  WatermarkStore,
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
import { attributeVersion, loadDeployments } from "./attribution.js";
import { detectFrictionSignals, inferMistakeClass } from "./detectors.js";
import { redactText, truncateWindow, type RedactOptions } from "./redactor.js";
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
  sessions: NormalizedSession[];
  arcs: NormalizedArc[];
  incidents: RedactedIncident[];
  projectIncidents?: Record<string, RedactedIncident[]>;
  byProject?: Record<string, number>;
  /** Non-fatal adapter warnings (e.g. undecodable DSH session files). */
  warnings?: string[];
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

/** Keep paths under this project useful without retaining its absolute root. */
export function redactProjectText(input: string, projectRoot: string, opts: RedactOptions): string {
  const root = slashPath(projectRoot);
  const esc = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rootPattern = root.split("/").map(esc).join("[/\\\\]");
  const flags = process.platform === "win32" || /^[a-z]:/i.test(root) ? "gi" : "g";
  const boundary = "(?=$|[\\s\"`'()\\[\\]{},;:<>])";
  const start = "(?<![\\w./\\\\-])";
  const prefix = new RegExp(`${start}${rootPattern}[/\\\\]+`, flags);
  const standalone = new RegExp(`${start}${rootPattern}${boundary}`, flags);
  let out = root ? input.replace(prefix, "").replace(standalone, ".") : input;

  // Match home paths in either slash style before the fallback for unfamiliar
  // home/host mounts. Known workspace roots retain their workspace labels.
  const workspaceRoots = (opts.workspaceRoots ?? [])
    .filter((candidate) => projectPathKey(candidate) !== projectPathKey(projectRoot))
    .map((candidate) => {
      const other = slashPath(candidate);
      // A nested workspace's absolute prefix has already been shortened by
      // the replacement above. Match the remaining nested prefix as well.
      return root && isPathWithinProject(other, root) ? other.slice(root.length + 1) : other;
    });
  out = redactText(out, { ...opts, workspaceRoots, redactHostMounts: false, maxLen: Infinity });
  const home = slashPath(opts.homeDir);
  if (home) {
    const homePattern = home.split("/").map(esc).join("[/\\\\]");
    const homeFlags = process.platform === "win32" || /^[a-z]:/i.test(home) ? "gi" : "g";
    out = out.replace(new RegExp(`${start}${homePattern}(?=[/\\\\])|${start}${homePattern}${boundary}`, homeFlags), "<HOME>");
  }
  out = out.replace(/(?<![\w./\\-])(?:\/mnt\/host-[a-z](?:\/[^\s"'\x60),;:]+)?|\/home\/[^/\s"'\x60]+|\/Users\/[^/\s"'\x60]+|[a-z]:[/\\]Users[/\\][^/\\\s"'\x60]+)(?=$|[/\\\s"'\x60),;:])/gi, "<HOME>");
  return truncateWindow(out, opts.maxLen ?? 1200, opts.focusPattern);
}

function explicitProjectOverride(session: NormalizedSession, turnIndex: number): string | undefined {
  const index = session.turns.findIndex((turn) => turn.index === turnIndex);
  if (index < 0) return undefined;
  const pattern = /\b(PP-[A-Z]+-\d{2})\b/;
  const assistant = session.turns.slice(0, index).findLast((turn) => turn.role === "assistant");
  return pattern.exec(session.turns[index]!.text)?.[1] ?? pattern.exec(assistant?.text ?? "")?.[1];
}

function inferSignalClass(signal: FrictionSignal): string | undefined {
  if (signal.type === "SESSION_REVIEW_SAMPLE") return undefined;
  // The added context aids reflection, but does not redefine what the user corrected.
  const evidence = signal.type === "USER_CORRECTION"
    ? signal.evidenceExcerpt.split("\n", 1)[0] ?? signal.evidenceExcerpt
    : signal.evidenceExcerpt;
  return inferMistakeClass(signal.type, evidence);
}

function persistIncidents(incidentsDir: string, candidates: RedactedIncident[]): RedactedIncident[] {
  const accepted: RedactedIncident[] = [];
  const existingIdsByDate = new Map<string, Set<string>>();
  for (const incident of candidates) {
    const dayFile = path.join(incidentsDir, `${incident.date}.jsonl`);
    let seen = existingIdsByDate.get(incident.date);
    if (!seen) {
      seen = new Set(readJsonl<RedactedIncident>(dayFile).map((i) => i.id));
      existingIdsByDate.set(incident.date, seen);
    }
    if (seen.has(incident.id)) continue;
    appendJsonl(dayFile, incident);
    seen.add(incident.id);
    accepted.push(incident);
  }
  return accepted;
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
  const workingWatermarks: WatermarkStore = ignoreWatermarks
    ? { schemaVersion: 1, entries: {} }
    : structuredClone(
        readJson<WatermarkStore>(paths.watermarksFile, {
          schemaVersion: 1,
          entries: {},
        })
      );

  const sinceMs = opts?.since ? Date.parse(opts.since) : undefined;
  const paseoIndex =
    config.paseo.enabled === "off"
      ? undefined
      : loadPaseoAgentIndex(paths.paseoAgentsDir);

  const warnings: string[] = [];
  const adapterOpts = {
    sinceMs: sinceMs && Number.isFinite(sinceMs) ? sinceMs : undefined,
    ignoreWatermarks: Boolean(ignoreWatermarks || opts?.dryRun),
    paseoIndex,
    warnings,
  };

  const allSessions: NormalizedSession[] = [];
  const bySource: Record<string, number> = {};

  for (const source of config.sources.enabled) {
    let batch: NormalizedSession[] = [];
    if (source === "claude") {
      batch = collectClaudeSessions(paths.claudeProjectsDir, workingWatermarks, adapterOpts);
    } else if (source === "antigravity") {
      batch = collectAntigravitySessions(
        paths.antigravityBrainDir,
        workingWatermarks,
        adapterOpts
      );
    } else if (source === "dsh") {
      batch = collectDshSessions(paths.dshSessionsDir, workingWatermarks, adapterOpts);
    } else if (source === "opencode") {
      batch = await collectOpenCodeSessions(
        paths.opencodeDb,
        workingWatermarks,
        adapterOpts
      );
    } else if (source === "codex") {
      batch = collectCodexSessions(paths.codexSessionsDir, workingWatermarks, adapterOpts);
    }
    bySource[source] = batch.length;
    allSessions.push(...batch);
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
  const redactGlobal = (text: string, focusPattern?: string) =>
    redactText(text, { ...globalRedactOpts, focusPattern });

  const candidates: RedactedIncident[] = [];
  const projectState = new Map<string, {
    privatePaths: ReturnType<typeof resolveProjectPrivatePaths>;
    manifest: ReturnType<typeof readProjectManifest> | null;
    deployments: ReturnType<typeof loadDeployments>;
    redactOpts: RedactOptions;
    candidates: RedactedIncident[];
  }>();
  const nowIso = new Date().toISOString();

  for (const arc of arcs) {
    const project = match(arc.cwd);
    const arcOccurredAt = [arc.endedAt, arc.startedAt].find((time) => Number.isFinite(Date.parse(time))) ?? nowIso;

    for (const sig of arc.frictionSignals) {
      const isSample = sig.type === "SESSION_REVIEW_SAMPLE";
      const owners = arc.sessions.filter((session) => session.frictionSignals.some((signal) =>
        signal === sig || (!isSample && signal.type === sig.type && signal.evidenceExcerpt === sig.evidenceExcerpt)));
      const ownerSession = owners[0];
      const ownerEndedAt = ownerSession?.endedAt ?? arcOccurredAt;
      const turnTime = ownerSession?.turns[sig.turnIndex]?.timestamp || ownerEndedAt;
      const occurredAt = [turnTime, ownerEndedAt].find((time) => Number.isFinite(Date.parse(time))) ?? arcOccurredAt;
      const dateStr = formatDateInTimezone(new Date(occurredAt), config.schedule.timezone);
      const sources = [...new Set(owners.map((session) => session.source))];
      const sessionIds = [...new Set(owners.map((session) => session.sessionId))];
      const sampleIdentity = isSample ? ":" + sessionIds.join(",") : "";
      const id = crypto
        .createHash("sha256")
        .update(`${arc.arcId}:${sig.type}:${sig.turnIndex}:${sig.summary}${sampleIdentity}`)
        .digest("hex")
        .slice(0, 16);

      candidates.push({
        id,
        date: dateStr,
        arcId: arc.arcId,
        sources: sources.length > 0 ? sources : arc.sources,
        sessionIds,
        effectiveVersion: ownerSession?.effectiveVersion ?? arc.effectiveVersion,
        signalType: sig.type,
        severity: sig.severity,
        summary: redactGlobal(sig.summary),
        contextExcerpt: redactGlobal(sig.evidenceExcerpt, sig.type === "USER_CORRECTION" ? "" : undefined),
        suspectedOverridePrincipleId: sig.suspectedOverridePrincipleId,
        createdAt: nowIso,
        occurredAt,
        inferredMistakeClass: inferSignalClass(sig),
        scope: "global",
        projectId: project?.id ?? null,
        projectRoot: null,
      });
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
      collectProjectIncidents(owner, sessions, arc, arcOccurredAt);
    }
  }

  function collectProjectIncidents(
    project: ProjectEvolutionEntry,
    sessions: NormalizedSession[],
    arc: NormalizedArc,
    occurredAt: string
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
        deployments: loadDeployments(privatePaths.deploymentsFile),
        redactOpts: {
          homeDir: paths.homeDir,
          workspaceRoots: workspaceRoots.filter((root) => match(root)?.id !== project.id),
          denylistPatterns: config.redaction.denylistPatterns,
        },
        candidates: [],
      };
      projectState.set(project.id, state);
    }
    const effectiveVersion =
      attributeVersion(arc.startedAt, state.deployments) ?? state.manifest?.packVersion ?? null;
    const projectPrinciples = state.manifest?.principles;
    for (const session of sessions) {
      const signals: FrictionSignal[] = projectPrinciples?.length
        ? detectFrictionSignals(session, projectPrinciples)
        : session.frictionSignals.filter((signal) => arc.frictionSignals.includes(signal));
      for (const sig of signals) {
        const overrideId = sig.type === "USER_CORRECTION" && !sig.suspectedOverridePrincipleId?.startsWith("PP-")
          ? explicitProjectOverride(session, sig.turnIndex) ?? sig.suspectedOverridePrincipleId
          : sig.suspectedOverridePrincipleId;
        const turnTime = session.turns.find((turn) => turn.index === sig.turnIndex)?.timestamp;
        const signalTime = [turnTime, session.endedAt, occurredAt].find(
          (value): value is string => Boolean(value && Number.isFinite(Date.parse(value)))
        )!;
        const id = crypto.createHash("sha256")
          .update(`${project.id}:${arc.arcId}:${session.sessionId}:${sig.type}:${sig.turnIndex}:${sig.summary}`)
          .digest("hex").slice(0, 16);
        state.candidates.push({
          id,
          date: formatDateInTimezone(new Date(signalTime), config.schedule.timezone),
          arcId: arc.arcId,
          sources: [session.source],
          sessionIds: [session.sessionId],
          effectiveVersion,
          signalType: sig.type,
          severity: sig.severity,
          summary: redactProjectText(sig.summary, project.rootPath, state.redactOpts),
          contextExcerpt: redactProjectText(sig.evidenceExcerpt, project.rootPath, {
            ...state.redactOpts,
            focusPattern: sig.type === "USER_CORRECTION" ? "" : undefined,
          }),
          suspectedOverridePrincipleId: overrideId,
          createdAt: nowIso,
          occurredAt: signalTime,
          inferredMistakeClass: inferSignalClass(sig),
          scope: "project",
          projectId: project.id,
          projectRoot: project.rootPath,
        });
      }
    }
  }

  let incidents = candidates;
  if (!opts?.dryRun) {
    // Serialize incident dedup/append and watermark persistence against
    // concurrent collector processes.
    incidents = withFileLockSync(paths.lockFile, () => {
      const accepted = persistIncidents(paths.incidentsDir, candidates);
      if (!ignoreWatermarks) {
        writeJsonAtomic(paths.watermarksFile, workingWatermarks);
      }
      return accepted;
    });
  }

  const projectIncidents = Object.fromEntries([...projectState].map(([id, state]) => [
    id,
    opts?.dryRun || state.candidates.length === 0
      ? state.candidates
      : withFileLockSync(state.privatePaths.lockFile, () =>
          persistIncidents(state.privatePaths.incidentsDir, state.candidates)),
  ]));
  const byProject = Object.fromEntries(Object.entries(projectIncidents).map(([id, items]) => [id, items.length]));

  return {
    sessionsCollected: allSessions.length,
    arcsStitched: arcs.length,
    incidentsCreated: incidents.length,
    bySource,
    sessions: allSessions,
    arcs,
    incidents,
    ...(registered.some((entry) => entry.enabled) ? { projectIncidents, byProject } : {}),
    warnings,
  };
}
