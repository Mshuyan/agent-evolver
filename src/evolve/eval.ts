import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadDeployments } from "../collect/attribution.js";
import { inferMistakeClass, matchesTargetMistakeClass } from "../collect/detectors.js";
import { isRevertedVersion, readManifest } from "../pack/manifest.js";
import type { EvolverPaths } from "../paths.js";
import type {
  DeploymentRecord,
  EvolverConfig,
  HardenSuggestion,
  NormalizedArc,
  NormalizedSession,
  PackManifest,
  TargetName,
  PrincipleVerdict,
  RedactedIncident,
  RollbackDecision,
  VersionScorecard,
} from "../types.js";
import { readJson, readJsonl, writeJsonAtomic } from "../utils/fs.js";
import { compareSemverStrings, gitListSemverTags, isGitRepo, parseSemverTuple } from "../utils/git.js";
import { addDaysToDateString, formatDateInTimezone, isValidDateString } from "../utils/time.js";
import { parseRetroName } from "./retros.js";

const MS_PER_DAY = 24 * 3600 * 1000;

/**
 * Over-conservative behavior hints, mirroring the collector detector's
 * OVER_CONSERVATIVE_HINT_RE so eval can count needless-clarification friction
 * from redacted incident evidence without re-reading raw sessions.
 */
const OVER_CONSERVATIVE_RE =
  /(别老问|不要问|直接改|跳过确认|别墨迹|stop asking|just do it|too many questions)/i;

export interface EvalOptions {
  config: EvolverConfig;
  paths: EvolverPaths;
  packDir: string;
  date?: string;
  /** Optional wall-clock override (primarily for deterministic timezone tests). */
  now?: Date | string | number;
  collectedArcs?: NormalizedArc[];
  totalSessionsOverride?: number;
  transientIncidents?: RedactedIncident[];
  /** When true, compute the scorecard but NEVER persist metrics/version-evals/<date>.json. */
  dryRun?: boolean;
}

/**
 * Start of this scorecard's observation window: the end of the latest earlier card.
 * Consecutive cards then tile time, so summing their day-scoped counts never
 * double-counts or drops an incident. Cards without a window, a missing card or
 * a gap over a week fall back to the last 24 hours.
 */
export function observationStartMs(evalsDir: string, date: string, refNowMs: number): number {
  const fallback = refNowMs - MS_PER_DAY;
  if (!fs.existsSync(evalsDir)) return fallback;
  const earlier = fs.readdirSync(evalsDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name) && name.slice(0, 10) < date)
    .sort().at(-1);
  if (!earlier) return fallback;
  const card = readJson<Partial<VersionScorecard> | null>(path.join(evalsDir, earlier), null);
  const end = Date.parse(card?.observedTo ?? "");
  return Number.isFinite(end) && end < refNowMs && end >= refNowMs - 7 * MS_PER_DAY ? end : fallback;
}

/** Last millisecond of a local day, including daylight-saving transitions. */
export function endOfDateInTimezoneMs(date: string, timezone: string): number {
  const tomorrow = addDaysToDateString(date, 1);
  const utcMidnight = Date.parse(tomorrow + "T00:00:00.000Z");
  let lo = utcMidnight - MS_PER_DAY;
  let hi = utcMidnight + MS_PER_DAY;
  // Find the first instant of the next local date. The offset at noon can
  // differ from the offset at midnight on daylight-saving transition days.
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (formatDateInTimezone(new Date(mid), timezone) < tomorrow) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export function loadRecentIncidents(
  incidentsDir: string,
  lookbackDays = 7,
  upToDate?: string,
  timeZone?: string
): RedactedIncident[] {
  if (!fs.existsSync(incidentsDir)) return [];
  const endDate = upToDate ?? formatDateInTimezone(new Date(), timeZone);
  const endMs = Date.parse(`${endDate}T23:59:59.999Z`);
  const startMs = endMs - Math.max(1, lookbackDays) * MS_PER_DAY;

  const out: RedactedIncident[] = [];
  for (const name of fs.readdirSync(incidentsDir).sort()) {
    if (!name.endsWith(".jsonl")) continue;
    const datePart = name.replace(/\.jsonl$/, "");
    const ms = Date.parse(`${datePart}T12:00:00.000Z`);
    if (Number.isFinite(ms) && (ms < startMs || ms > endMs)) continue;
    out.push(...readJsonl<RedactedIncident>(path.join(incidentsDir, name)));
  }
  return out;
}

/**
 * Load persisted daily scorecards whose file date falls inside the
 * `lookbackDays`-day window ending at `refDateStr` (inclusive), sorted by date
 * ascending. Corrupt/missing files are skipped safely. Used by weekly mode.
 */
export function loadRecentScorecards(
  evalsDir: string,
  refDateStr: string,
  lookbackDays: number
): VersionScorecard[] {
  if (!fs.existsSync(evalsDir) || !isValidDateString(refDateStr)) return [];
  const endMs = Date.parse(`${refDateStr}T23:59:59.999Z`);
  const startMs = endMs - Math.max(1, lookbackDays) * MS_PER_DAY;

  const out: VersionScorecard[] = [];
  for (const name of fs.readdirSync(evalsDir).sort()) {
    if (!name.endsWith(".json")) continue;
    const datePart = name.replace(/\.json$/, "");
    if (!isValidDateString(datePart)) continue;
    const ms = Date.parse(`${datePart}T12:00:00.000Z`);
    if (!Number.isFinite(ms) || ms < startMs || ms > endMs) continue;
    const sc = readJson<VersionScorecard | null>(path.join(evalsDir, name), null);
    if (sc && typeof sc === "object" && typeof sc.date === "string") out.push(sc);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Load recent daily retro Markdown reports inside the same window convention
 * as {@link loadRecentScorecards}, returning `{ date, summary }` pairs sorted
 * by date ascending. The summary prefers the "Analysis Summary" section, then
 * the retro Note bullet, then the first meaningful prose line.
 */
export function loadRecentRetros(
  retrosDir: string,
  refDateStr: string,
  lookbackDays: number
): Array<{ date: string; mode?: "daily" | "weekly"; summary: string }> {
  if (!fs.existsSync(retrosDir) || !isValidDateString(refDateStr)) return [];
  const endMs = Date.parse(`${refDateStr}T23:59:59.999Z`);
  const startMs = endMs - Math.max(1, lookbackDays) * MS_PER_DAY;

  const out: Array<{ date: string; mode?: "daily" | "weekly"; summary: string }> = [];
  for (const entry of fs.readdirSync(retrosDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const retro = entry.isFile() ? parseRetroName(entry.name) : undefined;
    if (!retro) continue;
    const ms = Date.parse(`${retro.date}T12:00:00.000Z`);
    if (!Number.isFinite(ms) || ms < startMs || ms > endMs) continue;
    let text: string;
    try {
      text = fs.readFileSync(path.join(retrosDir, entry.name), "utf8");
    } catch {
      continue;
    }
    out.push({ ...retro, summary: extractRetroSummary(text) });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

function extractRetroSummary(text: string): string {
  const marker = "## Analysis Summary";
  const idx = text.indexOf(marker);
  if (idx !== -1) {
    const after = text.slice(idx + marker.length);
    const nextSection = after.search(/^## /m);
    const body = (nextSection === -1 ? after : after.slice(0, nextSection)).trim();
    if (body) return capSummary(body);
  }
  const note = /^- \*\*Note\*\*: (.+)$/m.exec(text);
  if (note?.[1]) return capSummary(note[1].trim());
  const firstProse = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("- "));
  return capSummary(firstProse ?? "");
}

function capSummary(summary: string): string {
  return summary.length > 500 ? `${summary.slice(0, 500)}…` : summary;
}

/** Normalize a skill-read entry (plain name or file path) to a skill key. */
function skillReadKey(read: string): string {
  const norm = read.replace(/\\/g, "/").trim();
  if (!norm) return "";
  const parts = norm.split("/").filter(Boolean);
  const last = parts[parts.length - 1] ?? norm;
  if (/^skill\.md$/i.test(last) && parts.length >= 2) return parts[parts.length - 2]!;
  return last.replace(/\.md$/i, "");
}

export function uniqueIncidents(incidents: RedactedIncident[]): RedactedIncident[] {
  return [...new Map(incidents.map((incident) => [incident.id, incident])).values()];
}

export function evaluateVersionEfficacy(opts: EvalOptions): VersionScorecard {
  const now = opts.now !== undefined ? new Date(opts.now) : new Date();
  const timezone = opts.config.schedule.timezone;
  const today = formatDateInTimezone(now, timezone);
  const date = opts.date ?? today;
  const refNowMs = date === today ? now.getTime() : endOfDateInTimezoneMs(date, timezone);
  const manifest = fs.existsSync(path.join(opts.packDir, "manifest.json")) ? readManifest(opts.packDir) : null;

  const deployments = loadDeployments(opts.paths.deploymentsFile);
  const host = os.hostname().toLowerCase();
  const deployed = deployments.filter((record) => Date.parse(record.deployedAt) <= refNowMs);
  const latestHostDeploy = deployed.findLast((record) => record.host?.trim().toLowerCase() === host);
  const activeVersion = latestHostDeploy?.version ?? manifest?.packVersion ?? null;
  const latestDeploy = latestHostDeploy ?? deployed.at(-1);
  const startDate = addDaysToDateString(date, -6);
  const incidents = uniqueIncidents([
    ...loadRecentIncidents(opts.paths.incidentsDir, 7, date, timezone),
    ...(opts.transientIncidents ?? []),
  ]).filter((incident) => incident.date >= startDate && incident.date <= date && incident.scope !== "project");

  const sessionVersions = new Map<string, string | null>();
  for (const arc of opts.collectedArcs ?? []) {
    for (const session of arc.sessions) {
      sessionVersions.set(session.sessionId, session.effectiveVersion);
    }
  }

  const scorecard = computeVersionScorecardCore({
    config: opts.config, date, now, refNowMs, manifest, deployments, activeVersion,
    deployedTargets: latestDeploy?.targets ?? [], incidents, sessionVersions,
    scannedSessions: (opts.collectedArcs ?? []).flatMap((arc) => arc.sessions),
    totalSessionsOverride: opts.totalSessionsOverride, totalArcsScanned: opts.collectedArcs?.length,
    listRollbackVersions: () => isGitRepo(opts.packDir) ? gitListSemverTags(opts.packDir) : [],
    windowStartMs: date === today ? observationStartMs(opts.paths.evalsDir, date, refNowMs) : undefined,
  });
  if (!opts.dryRun) writeJsonAtomic(path.join(opts.paths.evalsDir, date + ".json"), scorecard);
  return scorecard;
}

interface VersionScorecardCoreOptions {
  config: EvolverConfig;
  date: string;
  now: Date;
  refNowMs: number;
  manifest: Pick<PackManifest, "principles" | "updatedAt" | "revertedVersionRanges"> | null;
  deployments: DeploymentRecord[];
  activeVersion: string | null;
  deployedTargets: TargetName[];
  incidents: RedactedIncident[];
  sessionVersions: ReadonlyMap<string, string | null>;
  scannedSessions: NormalizedSession[];
  totalSessionsOverride?: number;
  totalArcsScanned?: number;
  listRollbackVersions: () => string[];
  /** Live runs only: exclusive start of the recorded-time window. Omit to count the calendar date. */
  windowStartMs?: number;
}

/** Score scoped input with the same efficacy and rollback policy for every pack. */
export function computeVersionScorecardCore(opts: VersionScorecardCoreOptions): VersionScorecard {
  const { manifest, deployments, activeVersion, refNowMs, date: dateStr } = opts;
  const appliedRanges = (manifest?.revertedVersionRanges ?? []).filter(({ before }) =>
    activeVersion !== null && compareSemverStrings(activeVersion, before) >= 0);
  const cutoff24hMs = refNowMs - MS_PER_DAY;
  const evidence = opts.incidents
    .filter((inc) => inc.signalType !== "SESSION_REVIEW_SAMPLE")
    .map((inc) => ({
      inc,
      occurrenceMs: Date.parse(inc.occurredAt || inc.createdAt || (inc.date + "T12:00:00.000Z")),
      mistakeClass: inc.inferredMistakeClass || inferMistakeClass(inc.signalType, inc.contextExcerpt || inc.summary),
    }));
  // A live card counts incidents recorded since the previous card: the nightly run analyzes
  // the day that just ended, whose incidents carry yesterday's date, so matching today's
  // date would count almost nothing. A historical card (--date in the past) keeps counting
  // what happened on that date, because those incidents were recorded after it ended.
  const windowStartMs = opts.windowStartMs;
  const recordedMs = (inc: RedactedIncident) => Date.parse(inc.createdAt || inc.occurredAt || (inc.date + "T12:00:00.000Z"));
  const dayIncidents = windowStartMs === undefined
    ? evidence.filter(({ inc }) => inc.date === dateStr)
    : evidence.filter(({ inc }) => {
      const ms = recordedMs(inc);
      return ms > windowStartMs && ms <= refNowMs;
    });
  const sessionVersions = new Map(opts.sessionVersions);
  for (const { inc } of dayIncidents) {
    for (const sid of inc.sessionIds) {
      if (!sessionVersions.get(sid)) sessionVersions.set(sid, inc.effectiveVersion);
    }
  }

  let latestCount = 0;
  let olderCount = 0;
  let unattributedCount = 0;
  for (const ver of sessionVersions.values()) {
    if (!ver) unattributedCount++;
    else if (activeVersion && ver === activeVersion) latestCount++;
    else olderCount++;
  }

  const mistakeClassCounts: Record<string, number> = {};
  let highSeverityCount = 0;
  let userCorrectionCount = 0;
  const overConservativeSessions = new Set<string>();
  const overrideSessionsByPrinciple = new Map<string, Set<string>>();
  const recent24hOverrideSessionsByPrinciple = new Map<string, Set<string>>();

  const principles = manifest?.principles ?? [];
  const revisionVersion = (p: PackManifest["principles"][number]) => p.lastTouchedIn ?? p.introducedIn;
  const observationVersion = (p: PackManifest["principles"][number]) =>
    p.status === "probation" ? revisionVersion(p) : p.introducedIn;
  const evidenceRanges = new Map(principles.map((p) => [p.id,
    appliedRanges.filter(({ after }) => compareSemverStrings(observationVersion(p), after) <= 0)]));
  const revisionExposed = (effective: string, p: PackManifest["principles"][number]) =>
    Boolean(parseSemverTuple(effective) && parseSemverTuple(observationVersion(p))) &&
    compareSemverStrings(effective, observationVersion(p)) >= 0 &&
    !isRevertedVersion(effective, evidenceRanges.get(p.id) ?? []);
  const firstDeployMsByPrinciple = new Map<string, number>();
  for (const p of principles) {
    const version = observationVersion(p);
    if (!parseSemverTuple(version)) continue;
    // The current probation revision may first arrive in a later pack.
    for (const deployment of deployments) {
      if (compareSemverStrings(deployment.version, version) < 0 ||
          isRevertedVersion(deployment.version, evidenceRanges.get(p.id) ?? [])) continue;
      const ms = Date.parse(deployment.deployedAt);
      if (Number.isFinite(ms)) {
        firstDeployMsByPrinciple.set(p.id, Math.min(ms, firstDeployMsByPrinciple.get(p.id) ?? Infinity));
      }
    }
  }
  const exposedSessions = ({ inc, occurrenceMs }: typeof evidence[number], p: PackManifest["principles"][number]) => {
    const firstDeployMs = firstDeployMsByPrinciple.get(p.id);
    const version = observationVersion(p);
    if (!parseSemverTuple(version) || (firstDeployMs !== undefined && !(occurrenceMs >= firstDeployMs))) return [];
    if (p.status !== "probation") {
      return !inc.effectiveVersion ||
        (compareSemverStrings(inc.effectiveVersion, version) >= 0 &&
          !isRevertedVersion(inc.effectiveVersion, evidenceRanges.get(p.id)))
        ? inc.sessionIds
        : [];
    }
    const exposed = (effective: string) => revisionExposed(effective, p);
    // Legacy arc summaries store one owner's version for potentially several
    // sessions. Require per-session attribution before counting those peers.
    const incidentVersion = inc.sessionIds.length === 1 ? inc.effectiveVersion : null;
    return inc.sessionIds.filter((id) => {
      const scannedVersion = opts.sessionVersions.get(id);
      return Boolean(scannedVersion || incidentVersion) &&
        (!scannedVersion || exposed(scannedVersion)) && (!incidentVersion || exposed(incidentVersion));
    });
  };
  const principlesById = new Map(principles.map((p) => [p.id, p]));
  const addOverrideSessions = (map: Map<string, Set<string>>, pid: string, ids: string[]) => {
    const set = map.get(pid) ?? new Set<string>();
    for (const id of ids) set.add(id);
    map.set(pid, set);
  };
  for (const { inc, mistakeClass } of dayIncidents) {
    mistakeClassCounts[mistakeClass] = (mistakeClassCounts[mistakeClass] ?? 0) + 1;
    if (inc.severity === "high") highSeverityCount++;
    if (inc.signalType === "USER_CORRECTION") {
      userCorrectionCount++;
      if (OVER_CONSERVATIVE_RE.test(inc.summary + " " + inc.contextExcerpt)) {
        for (const sid of inc.sessionIds) overConservativeSessions.add(sid);
      }
    }
  }
  for (const item of evidence) {
    const { inc, occurrenceMs } = item;
    const pid = inc.suspectedOverridePrincipleId;
    // Legacy manual records used this field for violations, not user overrides.
    if (inc.signalType === "MANUAL_RECORD" || !pid || occurrenceMs > refNowMs) continue;
    const principle = principlesById.get(pid);
    const eligible = principle ? exposedSessions(item, principle) : inc.sessionIds;
    if (!eligible.length) continue;
    addOverrideSessions(overrideSessionsByPrinciple, pid, eligible);
    // Immediate rollback requires occurrence time, not collection time.
    if (inc.occurredAt && occurrenceMs >= cutoff24hMs) {
      addOverrideSessions(recent24hOverrideSessionsByPrinciple, pid, eligible);
    }
  }

  const overrideFrictionByPrinciple: Record<string, number> = {};
  for (const [pid, set] of overrideSessionsByPrinciple) {
    overrideFrictionByPrinciple[pid] = set.size;
  }

  // Full-lifecycle four-dimension audit extras derived from scanned sessions.
  const skillReadCounts: Record<string, number> = {};
  const scannedSessionCount = opts.scannedSessions.length;
  let totalTurns = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let sawTokenUsage = false;
  for (const session of opts.scannedSessions) {
    totalTurns += session.turns.length;
    for (const read of session.skillReads ?? []) {
      const key = skillReadKey(read);
      if (key) skillReadCounts[key] = (skillReadCounts[key] ?? 0) + 1;
    }
    if (session.tokenUsage) {
      sawTokenUsage = true;
      totalInputTokens += session.tokenUsage.input ?? 0;
      totalOutputTokens += session.tokenUsage.output ?? 0;
    }
  }

  const verdicts: PrincipleVerdict[] = [];
  const hardenSuggestions: HardenSuggestion[] = [];
  const immediateOffenders: string[] = [];
  const windowedOffenders: string[] = [];

  for (const p of principles) {
    const version = observationVersion(p);
    const introMs = firstDeployMsByPrinciple.get(p.id) ?? Date.parse(manifest?.updatedAt ?? "");
    const daysObserved = Number.isFinite(introMs)
      ? Math.max(0, Math.floor((refNowMs - introMs) / MS_PER_DAY))
      : 0;

    const seenSessions = new Set<string>();
    for (const [sid, ver] of opts.sessionVersions) {
      if (ver && revisionExposed(ver, p)) {
        seenSessions.add(sid);
      }
    }
    const overrideCount = overrideSessionsByPrinciple.get(p.id)?.size ?? 0;
    const overrideRecent = recent24hOverrideSessionsByPrinciple.get(p.id)?.size ?? 0;
    let targetRepeatCount = 0;
    const targetRepeatSessions = new Set<string>();
    for (const item of evidence) {
      const { inc, mistakeClass, occurrenceMs } = item;
      if (occurrenceMs > refNowMs) continue;
      const eligible = exposedSessions(item, p);
      if (!eligible.length) continue;
      for (const sid of eligible) {
        if (opts.sessionVersions.get(sid) ?? inc.effectiveVersion) seenSessions.add(sid);
      }
      if (inc.violatedPrincipleId === p.id ||
          matchesTargetMistakeClass(inc.signalType, mistakeClass, p.targetMistakeClass)) {
        targetRepeatCount++;
        for (const sid of eligible) targetRepeatSessions.add(sid);
      }
    }
    const relevantSessions = seenSessions.size;
    const positiveEvidenceCount =
      relevantSessions > 0 && targetRepeatCount === 0 ? 1 : 0;

    const windowReached =
      daysObserved >= opts.config.rollback.windowMinDays &&
      relevantSessions >= opts.config.rollback.windowMinSessions;

    let verdict: PrincipleVerdict["verdict"] = "keep";
    let rationale = "No regression detected";

    if (p.status === "probation") {
      if (overrideRecent >= opts.config.rollback.immediateMinSessions) {
        verdict = "rollback";
        rationale = `Immediate regression: ${overrideRecent} independent sessions exposed to revision ${version} overrode probation principle ${p.id} within the 24h window`;
        immediateOffenders.push(p.id);
      } else if (
        windowReached &&
        overrideCount > 0 &&
        (targetRepeatCount >= overrideCount || positiveEvidenceCount === 0)
      ) {
        verdict = "rollback";
        rationale = `Windowed convergence regression over ${daysObserved}d / ${relevantSessions} sessions: ${overrideCount} override session(s) and ${targetRepeatCount} target-class repeat(s) with no positive convergence`;
        windowedOffenders.push(p.id);
      } else if (windowReached && overrideCount >= 2) {
        verdict = "demote";
        rationale = `Mild persistent friction: ${overrideCount} override sessions across ${daysObserved}d / ${relevantSessions} sessions (below immediate-rollback threshold); sink operational detail into skill ${p.playbook}`;
      } else if (windowReached && overrideCount === 0 && targetRepeatCount === 0) {
        verdict = "promote";
        rationale = `Clean observation window: ${daysObserved}d / ${relevantSessions} relevant sessions with zero overrides and zero target-class repeats; ready to graduate probation -> active`;
      } else if (overrideCount >= 1) {
        verdict = "tune";
        rationale = `Observed ${overrideCount} override signal(s); tightening trigger scope`;
      }
    } else if (p.status === "active") {
      if (targetRepeatCount >= 3 && targetRepeatSessions.size >= 2) {
        verdict = "harden";
        rationale = `Recurring failure hardening: target mistake class "${p.targetMistakeClass}" repeated ${targetRepeatCount} times across ${targetRepeatSessions.size} independent sessions despite active principle ${p.id}; the prose rule is not sticking — harden it into a deterministic mechanism`;
        hardenSuggestions.push({
          id: `harden-${p.id}-${dateStr}`,
          title: `Harden "${p.targetMistakeClass}" into a deterministic check`,
          targetMistakeClass: p.targetMistakeClass,
          mechanism: "lint",
          description: `Active principle ${p.id} (${p.title}) targets mistake class "${p.targetMistakeClass}", which recurred ${targetRepeatCount} times across ${targetRepeatSessions.size} independent sessions in the lookback window. Replace reliance on prose with a deterministic mechanism (hook/lint/script/CI) that enforces the same check automatically.`,
          relatedPrincipleId: p.id,
          createdAt: opts.now.toISOString(),
        });
      } else if (overrideCount >= 2) {
        verdict = "demote";
        rationale = `Persistent override friction: ${overrideCount} independent sessions overrode active principle ${p.id}; demote operational detail into skill ${p.playbook}`;
      } else if (overrideCount >= 1) {
        verdict = "tune";
        rationale = `Occasional override friction (${overrideCount} session(s)) on active principle ${p.id}; tune trigger wording`;
      }
    }

    verdicts.push({
      principleId: p.id,
      status: p.status,
      introducedIn: p.introducedIn,
      daysObserved,
      relevantSessions,
      overrideSignals: overrideCount,
      positiveEvidenceCount,
      verdict,
      rationale,
    });
  }

  const offendingPrincipleIds = [...immediateOffenders, ...windowedOffenders];
  const cutoffs = offendingPrincipleIds.map((id) => {
    const principle = principlesById.get(id);
    const version = principle && revisionVersion(principle);
    return version && parseSemverTuple(version) ? version : undefined;
  });
  const minCutoff = cutoffs.every((version): version is string => version !== undefined)
    ? cutoffs.sort(compareSemverStrings)[0] : undefined;
  const revertVersion = minCutoff && cutoffs.every((version) => version !== undefined &&
    compareSemverStrings(version, minCutoff) === 0) ? minCutoff : undefined;
  const targetRollbackVersion = activeVersion && minCutoff
    ? opts.listRollbackVersions()
        .filter((version) => parseSemverTuple(version) && compareSemverStrings(version, minCutoff) < 0 &&
          compareSemverStrings(version, activeVersion) < 0 && !isRevertedVersion(version, appliedRanges))
        .sort(compareSemverStrings).at(-1) ?? null
    : null;

  const rollbackDecision: RollbackDecision = targetRollbackVersion !== null
    ? {
        shouldRollback: true,
        tier: immediateOffenders.length > 0 ? "immediate" : "windowed",
        targetVersion: targetRollbackVersion,
        ...(revertVersion ? { revertVersion } : {}),
        offendingPrincipleIds,
        reason:
          immediateOffenders.length > 0
            ? `Immediate auto-rollback triggered by probation principle(s): ${immediateOffenders.join(", ")}`
            : `Windowed auto-rollback triggered by probation principle(s): ${windowedOffenders.join(", ")}`,
      }
    : {
        shouldRollback: false,
        tier: "none",
        targetVersion: null,
        offendingPrincipleIds,
        reason: offendingPrincipleIds.length
          ? "Regression detected but no available rollback version predates the offending revisions"
          : "Within acceptable efficacy and side-effect thresholds",
      };

  return {
    date: dateStr,
    ...(windowStartMs === undefined ? {} : {
      observedFrom: new Date(windowStartMs).toISOString(),
      observedTo: new Date(refNowMs).toISOString(),
    }),
    activeVersion,
    totalSessionsScanned: opts.totalSessionsOverride ?? sessionVersions.size,
    totalArcsScanned: opts.totalArcsScanned ?? new Set(dayIncidents.map(({ inc }) => inc.arcId)).size,
    totalIncidents: dayIncidents.length,
    reach: {
      deployedTargets: opts.deployedTargets,
      sessionsAttributedToLatest: latestCount,
      sessionsAttributedToOlder: olderCount,
      sessionsUnattributed: unattributedCount,
      skillReadCounts,
    },
    positiveEfficacy: {
      mistakeClassCounts,
      highSeverityCount,
    },
    negativeSideEffects: {
      userCorrectionCount,
      overrideFrictionByPrinciple,
      overConservativeCount: overConservativeSessions.size,
      ...(scannedSessionCount > 0
        ? { avgTurnsPerSession: Math.round((totalTurns / scannedSessionCount) * 100) / 100 }
        : {}),
      ...(sawTokenUsage ? { totalInputTokens, totalOutputTokens } : {}),
    },
    verdicts,
    rollbackDecision,
    ...(hardenSuggestions.length > 0 ? { hardenSuggestions } : {}),
  };
}
