import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadDeployments } from "../collect/attribution.js";
import { inferMistakeClass, matchesTargetMistakeClass } from "../collect/detectors.js";
import { readManifest } from "../pack/manifest.js";
import type { EvolverPaths } from "../paths.js";
import type {
  DeploymentRecord,
  EvolverConfig,
  HardenSuggestion,
  NormalizedArc,
  PrincipleVerdict,
  RedactedIncident,
  RollbackDecision,
  VersionScorecard,
} from "../types.js";
import { readJson, readJsonl, writeJsonAtomic } from "../utils/fs.js";
import { compareSemverStrings, gitListSemverTags, isGitRepo } from "../utils/git.js";
import { formatDateInTimezone, isValidDateString } from "../utils/time.js";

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
  /** When true, compute the scorecard but NEVER persist metrics/version-evals/<date>.json. */
  dryRun?: boolean;
}

/**
 * Compute UTC epoch ms corresponding to 23:59:59.999 of `dateStr` in `timeZone`
 * (gracefully falling back to UTC when `timeZone` is omitted or invalid).
 */
function endOfDateInTimezoneMs(dateStr: string, timeZone?: string): number {
  const utcEnd = Date.parse(`${dateStr}T23:59:59.999Z`);
  if (!timeZone || !Number.isFinite(utcEnd)) return utcEnd;
  try {
    const noonUtc = Date.parse(`${dateStr}T12:00:00.000Z`);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(noonUtc));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
    const asUtc = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
      get("second")
    );
    const offsetMs = asUtc - noonUtc;
    return utcEnd - offsetMs;
  } catch {
    return utcEnd;
  }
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
): Array<{ date: string; summary: string }> {
  if (!fs.existsSync(retrosDir) || !isValidDateString(refDateStr)) return [];
  const endMs = Date.parse(`${refDateStr}T23:59:59.999Z`);
  const startMs = endMs - Math.max(1, lookbackDays) * MS_PER_DAY;

  const out: Array<{ date: string; summary: string }> = [];
  for (const name of fs.readdirSync(retrosDir).sort()) {
    if (!name.endsWith(".md")) continue;
    const datePart = name.replace(/\.md$/, "");
    if (!isValidDateString(datePart)) continue;
    const ms = Date.parse(`${datePart}T12:00:00.000Z`);
    if (!Number.isFinite(ms) || ms < startMs || ms > endMs) continue;
    let text: string;
    try {
      text = fs.readFileSync(path.join(retrosDir, name), "utf8");
    } catch {
      continue;
    }
    out.push({ date: datePart, summary: extractRetroSummary(text) });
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

export function evaluateVersionEfficacy(opts: EvalOptions): VersionScorecard {
  const now = opts.now !== undefined ? new Date(opts.now) : new Date();
  const todayStr = formatDateInTimezone(now, opts.config.schedule.timezone);
  const dateStr = opts.date ?? todayStr;
  const manifest = fs.existsSync(path.join(opts.packDir, "manifest.json"))
    ? readManifest(opts.packDir)
    : null;

  const deployments = loadDeployments(opts.paths.deploymentsFile);
  const host = os.hostname();
  let latestHostDeploy: DeploymentRecord | undefined;
  for (let i = deployments.length - 1; i >= 0; i--) {
    if (deployments[i]!.host === host) {
      latestHostDeploy = deployments[i];
      break;
    }
  }
  const latestDeploy = latestHostDeploy ?? deployments[deployments.length - 1];
  // activeVersion: prefer this host's latest real deployment record; fall back
  // to the local manifest version only when this host never deployed.
  const activeVersion = latestHostDeploy?.version ?? manifest?.packVersion ?? null;

  const recentIncidents = loadRecentIncidents(opts.paths.incidentsDir, 7, dateStr)
    .filter((incident) => incident.signalType !== "SESSION_REVIEW_SAMPLE");
  const dayIncidents = recentIncidents.filter((inc) => inc.date === dateStr);

  // Build unique session inventory from arcs if supplied, otherwise from incidents
  const sessionVersions = new Map<string, string | null>();
  if (opts.collectedArcs) {
    for (const arc of opts.collectedArcs) {
      for (const s of arc.sessions) {
        sessionVersions.set(s.sessionId, s.effectiveVersion ?? arc.effectiveVersion);
      }
    }
  }
  for (const inc of dayIncidents) {
    for (const sid of inc.sessionIds) {
      if (!sessionVersions.has(sid)) {
        sessionVersions.set(sid, inc.effectiveVersion);
      }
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

  // Anchor rolling 24h window and daysObserved to actual wall-clock `now` when
  // evaluating today's date in `schedule.timezone` (preventing UTC+N timezones
  // from pushing cutoff24hMs into the future), or true local end-of-day for past dates.
  const refNowMs =
    dateStr === todayStr
      ? now.getTime()
      : endOfDateInTimezoneMs(dateStr, opts.config.schedule.timezone);
  // Fixed: the immediate rollback window is strictly 24h (was mistakenly 48h).
  const cutoff24hMs = refNowMs - 24 * 3600 * 1000;

  // First-deployment timestamp per principle, used to validate that an override
  // actually happened AFTER the principle was first deployed on this host.
  const firstDeployMsByPrinciple = new Map<string, number | null>();
  for (const p of manifest?.principles ?? []) {
    const fd = deployments.find((d) => d.version === p.introducedIn);
    const ms = fd ? Date.parse(fd.deployedAt) : NaN;
    firstDeployMsByPrinciple.set(p.id, Number.isFinite(ms) ? ms : null);
  }

  for (const inc of recentIncidents) {
    if (inc.date === dateStr) {
      // Aggregate by inferred mistake class (deterministic detector fallback),
      // not by raw signal type.
      const mistakeClass =
        inc.inferredMistakeClass ||
        inferMistakeClass(inc.signalType, inc.contextExcerpt || inc.summary);
      mistakeClassCounts[mistakeClass] = (mistakeClassCounts[mistakeClass] ?? 0) + 1;
      if (inc.severity === "high") highSeverityCount++;
      if (inc.signalType === "USER_CORRECTION") {
        userCorrectionCount++;
        if (OVER_CONSERVATIVE_RE.test(`${inc.summary} ${inc.contextExcerpt}`)) {
          for (const sid of inc.sessionIds) overConservativeSessions.add(sid);
        }
      }
    }

    if (inc.suspectedOverridePrincipleId) {
      const pid = inc.suspectedOverridePrincipleId;
      const setAll = overrideSessionsByPrinciple.get(pid) ?? new Set<string>();
      for (const sid of inc.sessionIds) setAll.add(sid);
      overrideSessionsByPrinciple.set(pid, setAll);

      // Fixed: compare against the REAL occurrence time (occurredAt), not the
      // collection write time (createdAt), and require the override to happen
      // after the principle's first deployment when a deployment record exists.
      const incMs = Date.parse(
        inc.occurredAt || inc.createdAt || `${inc.date}T12:00:00.000Z`
      );
      const firstDeployMs = firstDeployMsByPrinciple.get(pid) ?? null;
      const afterFirstDeploy = firstDeployMs === null || incMs >= firstDeployMs;
      if (Number.isFinite(incMs) && incMs >= cutoff24hMs && afterFirstDeploy) {
        const set24 = recent24hOverrideSessionsByPrinciple.get(pid) ?? new Set<string>();
        for (const sid of inc.sessionIds) set24.add(sid);
        recent24hOverrideSessionsByPrinciple.set(pid, set24);
      }
    }
  }

  const overrideFrictionByPrinciple: Record<string, number> = {};
  for (const [pid, set] of overrideSessionsByPrinciple) {
    overrideFrictionByPrinciple[pid] = set.size;
  }

  // Full-lifecycle four-dimension audit extras derived from scanned sessions.
  const skillReadCounts: Record<string, number> = {};
  let scannedSessionCount = 0;
  let totalTurns = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let sawTokenUsage = false;
  for (const arc of opts.collectedArcs ?? []) {
    for (const s of arc.sessions) {
      scannedSessionCount++;
      totalTurns += s.turns.length;
      for (const read of s.skillReads ?? []) {
        const key = skillReadKey(read);
        if (!key) continue;
        skillReadCounts[key] = (skillReadCounts[key] ?? 0) + 1;
      }
      if (s.tokenUsage) {
        sawTokenUsage = true;
        totalInputTokens += s.tokenUsage.input ?? 0;
        totalOutputTokens += s.tokenUsage.output ?? 0;
      }
    }
  }

  const verdicts: PrincipleVerdict[] = [];
  const hardenSuggestions: HardenSuggestion[] = [];
  const immediateOffenders: string[] = [];
  const windowedOffenders: string[] = [];

  for (const p of manifest?.principles ?? []) {
    const firstDeploy = deployments.find((d) => d.version === p.introducedIn);
    const introMs = Date.parse(firstDeploy?.deployedAt ?? manifest?.updatedAt ?? "");
    const daysObserved = Number.isFinite(introMs)
      ? Math.max(0, Math.floor((refNowMs - introMs) / MS_PER_DAY))
      : 0;

    // Count sessions attributed to versions >= p.introducedIn
    const seenSessions = new Set<string>();
    for (const [sid, ver] of sessionVersions) {
      if (ver && compareSemverStrings(ver, p.introducedIn) >= 0) {
        seenSessions.add(sid);
      }
    }
    for (const inc of recentIncidents) {
      if (
        inc.effectiveVersion &&
        compareSemverStrings(inc.effectiveVersion, p.introducedIn) >= 0
      ) {
        for (const sid of inc.sessionIds) seenSessions.add(sid);
      }
    }
    const relevantSessions = seenSessions.size;

    const overrideCount = overrideSessionsByPrinciple.get(p.id)?.size ?? 0;
    const overrideRecent = recent24hOverrideSessionsByPrinciple.get(p.id)?.size ?? 0;

    // Fixed: precise mistake-class matching via the deterministic detector
    // contract. The old `signalType === targetMistakeClass` comparison could
    // never match (signal types are UPPER_SNAKE, classes are kebab/snake words),
    // which made the windowed-convergence rollback branch dead code.
    let targetRepeatCount = 0;
    const targetRepeatSessions = new Set<string>();
    for (const inc of recentIncidents) {
      if (matchesTargetMistakeClass(inc.signalType, inc.inferredMistakeClass, p.targetMistakeClass)) {
        targetRepeatCount++;
        for (const sid of inc.sessionIds) targetRepeatSessions.add(sid);
      }
    }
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
        rationale = `Immediate regression: ${overrideRecent} independent sessions overrode probation principle ${p.id} within the 24h window (occurrence time, after first deployment)`;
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
          createdAt: new Date().toISOString(),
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

  let targetRollbackVersion: string | null = null;
  if (
    (immediateOffenders.length > 0 || windowedOffenders.length > 0) &&
    activeVersion &&
    isGitRepo(opts.packDir)
  ) {
    const tags = gitListSemverTags(opts.packDir).filter(
      (t) => compareSemverStrings(t, `v${activeVersion}`) < 0
    );
    targetRollbackVersion = tags[tags.length - 1] ?? null;
  }

  const shouldRollback =
    (immediateOffenders.length > 0 || windowedOffenders.length > 0) &&
    targetRollbackVersion !== null;

  const rollbackDecision: RollbackDecision = shouldRollback
    ? {
        shouldRollback: true,
        tier: immediateOffenders.length > 0 ? "immediate" : "windowed",
        targetVersion: targetRollbackVersion,
        offendingPrincipleIds:
          immediateOffenders.length > 0 ? immediateOffenders : windowedOffenders,
        reason:
          immediateOffenders.length > 0
            ? `Immediate auto-rollback triggered by probation principle(s): ${immediateOffenders.join(", ")}`
            : `Windowed auto-rollback triggered by probation principle(s): ${windowedOffenders.join(", ")}`,
      }
    : {
        shouldRollback: false,
        tier: "none",
        targetVersion: null,
        offendingPrincipleIds: [],
        reason: "Within acceptable efficacy and side-effect thresholds",
      };

  const scorecard: VersionScorecard = {
    date: dateStr,
    activeVersion,
    totalSessionsScanned: opts.totalSessionsOverride ?? sessionVersions.size,
    totalArcsScanned: opts.collectedArcs?.length ?? dayIncidents.length,
    totalIncidents: dayIncidents.length,
    reach: {
      deployedTargets: latestDeploy?.targets ?? [],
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

  // dryRun must never write metrics/version-evals/<date>.json.
  if (!opts.dryRun) {
    writeJsonAtomic(path.join(opts.paths.evalsDir, `${dateStr}.json`), scorecard);
  }
  return scorecard;
}
