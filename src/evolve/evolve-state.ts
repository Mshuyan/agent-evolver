import fs from "node:fs";
import path from "node:path";
import type { RedactedIncident } from "../types.js";
import { readJson, readJsonl, writeJsonAtomic } from "../utils/fs.js";
import { withFileLockSync } from "../utils/lock.js";
import { addDaysToDateString, formatDateInTimezone } from "../utils/time.js";
import { uniqueIncidents } from "./eval.js";
import { isDailyWatermarkSuccessAction } from "./shared.js";

const MS_PER_DAY = 24 * 3600 * 1000;
export const MAX_DAILY_LOOKBACK_DAYS = 30;

export interface EvolveState {
  schemaVersion: 1;
  lastSuccessfulDailyAt?: string;
}

export interface ReviewWindowSummary {
  from: string;
  to: string;
  truncated?: boolean;
}

export interface DailyReviewWindow {
  from: string;
  to: string;
  fromMs: number;
  toMs: number;
  /**
   * watermark: persisted evolve-state; run_log: no state yet, bootstrapped from
   * the last successful daily run in runs.jsonl (e.g. first run after upgrade);
   * fallback_2d: no history at all; explicit_date: historical --date replay.
   */
  source: "watermark" | "run_log" | "fallback_2d" | "explicit_date";
  truncatedToMaxDays: boolean;
}

export function loadEvolveState(file: string): EvolveState {
  const raw = readJson<Record<string, unknown> | null>(file, null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { schemaVersion: 1 };
  }
  const iso = typeof raw.lastSuccessfulDailyAt === "string" ? raw.lastSuccessfulDailyAt : undefined;
  const parsedMs = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(parsedMs)
    ? { schemaVersion: 1, lastSuccessfulDailyAt: new Date(parsedMs).toISOString() }
    : { schemaVersion: 1 };
}

export function advanceLastSuccessfulDailyAt(file: string, lockFile: string, iso: string): void {
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return;
  const normalizedIso = new Date(targetMs).toISOString();
  withFileLockSync(lockFile, () => {
    const current = loadEvolveState(file);
    const prevMs = current.lastSuccessfulDailyAt ? Date.parse(current.lastSuccessfulDailyAt) : NaN;
    if (Number.isFinite(prevMs) && prevMs >= targetMs) return;
    writeJsonAtomic(file, {
      schemaVersion: 1,
      lastSuccessfulDailyAt: normalizedIso,
    } satisfies EvolveState);
  });
}

export function resolveDailyReviewWindow(opts: {
  stateFile: string;
  nowMs: number;
  timezone: string;
  explicitDate?: string;
  /** Lazily consulted only when no watermark has been persisted yet. */
  bootstrapFromMs?: () => number | undefined;
}): DailyReviewWindow {
  const toIso = new Date(opts.nowMs).toISOString();
  if (opts.explicitDate) {
    const fromDate = addDaysToDateString(opts.explicitDate, -1);
    const fromMs = Date.parse(`${fromDate}T00:00:00.000Z`);
    return {
      from: Number.isFinite(fromMs) ? new Date(fromMs).toISOString() : toIso,
      to: toIso,
      fromMs: Number.isFinite(fromMs) ? fromMs : opts.nowMs - 2 * MS_PER_DAY,
      toMs: opts.nowMs,
      source: "explicit_date",
      truncatedToMaxDays: false,
    };
  }

  const state = loadEvolveState(opts.stateFile);
  const watermarkMs = state.lastSuccessfulDailyAt ? Date.parse(state.lastSuccessfulDailyAt) : NaN;
  const bootstrapMs = Number.isFinite(watermarkMs) ? NaN : opts.bootstrapFromMs?.() ?? NaN;
  const lastMs = Number.isFinite(watermarkMs) ? watermarkMs : bootstrapMs;
  if (Number.isFinite(lastMs) && lastMs < opts.nowMs) {
    const minFromMs = opts.nowMs - MAX_DAILY_LOOKBACK_DAYS * MS_PER_DAY;
    const truncatedToMaxDays = lastMs < minFromMs;
    const fromMs = truncatedToMaxDays ? minFromMs : lastMs;
    return {
      from: new Date(fromMs).toISOString(),
      to: toIso,
      fromMs,
      toMs: opts.nowMs,
      source: Number.isFinite(watermarkMs) ? "watermark" : "run_log",
      truncatedToMaxDays,
    };
  }

  const fallbackFromMs = opts.nowMs - 2 * MS_PER_DAY;
  return {
    from: new Date(fallbackFromMs).toISOString(),
    to: toIso,
    fromMs: fallbackFromMs,
    toMs: opts.nowMs,
    source: "fallback_2d",
    truncatedToMaxDays: false,
  };
}

/** Daily windows other than an explicit --date replay select incidents by recorded time. */
export function usesRecordedTimeWindow(window: DailyReviewWindow | undefined): window is DailyReviewWindow {
  return window !== undefined && window.source !== "explicit_date";
}

export type RunLogUnitTarget = { unit: "global" } | { unit: "project"; projectId: string };

/**
 * Finish time of the most recent successful daily evolution for one unit, read
 * from runs.jsonl. Used once to seed the watermark so that nights which failed
 * before evolve-state.json existed are still reviewed. Finish (not start) time
 * is used because that run collected and reviewed its own batch after it
 * started; seeding from the start would re-feed that whole batch and crowd the
 * prompt's incident budget. Legacy logs do not record the collection cutoff.
 */
export function lastSuccessfulDailyFinishFromRunLog(runsLogFile: string, target: RunLogUnitTarget): number | undefined {
  let text: string;
  try { text = fs.readFileSync(runsLogFile, "utf8"); } catch { return undefined; }
  let best: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try { entry = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (!entry || entry.command !== "evolve" || entry.action !== "daily") continue;
    const details = entry.details && typeof entry.details === "object" ? entry.details as Record<string, unknown> : undefined;
    if (details?.explicitDate === true) continue;
    let succeeded = false;
    if (Array.isArray(details?.units)) {
      succeeded = details.units.some((raw) => {
        const unit = raw as Record<string, unknown> | null;
        if (!unit || unit.unit !== target.unit || unit.status !== "completed") return false;
        if (target.unit === "project" && unit.projectId !== target.projectId) return false;
        return isDailyWatermarkSuccessAction(unit.action);
      });
    } else if (target.unit === "global" && entry.scope === "global" && entry.status !== "error") {
      // Legacy single-scope global run: summary is "Evolution: <action>".
      const match = typeof entry.summary === "string" ? /^Evolution: ([a-z_]+)/.exec(entry.summary) : null;
      succeeded = Boolean(match && isDailyWatermarkSuccessAction(match[1]));
    }
    const finishedMs = typeof entry.finishedAt === "string" ? Date.parse(entry.finishedAt) : NaN;
    if (succeeded && Number.isFinite(finishedMs) && (best === undefined || finishedMs > best)) best = finishedMs;
  }
  return best;
}

function incidentRecordedMs(incident: RedactedIncident): number {
  return Date.parse(incident.createdAt || incident.occurredAt || `${incident.date}T12:00:00.000Z`);
}

export function loadIncidentsInWindow(
  incidentsDir: string,
  fromMs: number,
  toMs: number,
  timezone: string
): RedactedIncident[] {
  if (!fs.existsSync(incidentsDir) || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    return [];
  }
  const startDate = addDaysToDateString(formatDateInTimezone(new Date(fromMs), timezone), -1);
  const endDate = addDaysToDateString(formatDateInTimezone(new Date(toMs), timezone), 1);

  const raw: RedactedIncident[] = [];
  for (const name of fs.readdirSync(incidentsDir).sort()) {
    if (!name.endsWith(".jsonl")) continue;
    const datePart = name.slice(0, -".jsonl".length);
    if (datePart < startDate || datePart > endDate) continue;
    raw.push(...readJsonl<RedactedIncident>(path.join(incidentsDir, name)));
  }

  return uniqueIncidents(raw).filter((incident) => {
    const ts = incidentRecordedMs(incident);
    return Number.isFinite(ts) && ts > fromMs && ts <= toMs;
  });
}

export function collectionCutoffMs(
  incidents: readonly Pick<RedactedIncident, "createdAt">[],
  nowMs = Date.now(),
): number {
  let maxMs = nowMs;
  for (const incident of incidents) {
    if (!incident.createdAt) continue;
    const ms = Date.parse(incident.createdAt);
    if (Number.isFinite(ms) && ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

export function toReviewWindowSummary(window: DailyReviewWindow | undefined): ReviewWindowSummary | undefined {
  if (!window || (window.source !== "watermark" && window.source !== "run_log")) return undefined;
  return {
    from: window.from,
    to: window.to,
    ...(window.truncatedToMaxDays ? { truncated: true } : {}),
  };
}
