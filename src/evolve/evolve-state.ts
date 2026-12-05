import fs from "node:fs";
import path from "node:path";
import type { RedactedIncident } from "../types.js";
import { readJson, readJsonl, writeJsonAtomic } from "../utils/fs.js";
import { withFileLockSync } from "../utils/lock.js";
import { addDaysToDateString, formatDateInTimezone } from "../utils/time.js";
import { uniqueIncidents } from "./eval.js";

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
  source: "watermark" | "fallback_2d" | "explicit_date";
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
  const lastMs = state.lastSuccessfulDailyAt ? Date.parse(state.lastSuccessfulDailyAt) : NaN;
  if (Number.isFinite(lastMs) && lastMs < opts.nowMs) {
    const minFromMs = opts.nowMs - MAX_DAILY_LOOKBACK_DAYS * MS_PER_DAY;
    const truncatedToMaxDays = lastMs < minFromMs;
    const fromMs = truncatedToMaxDays ? minFromMs : lastMs;
    return {
      from: new Date(fromMs).toISOString(),
      to: toIso,
      fromMs,
      toMs: opts.nowMs,
      source: "watermark",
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
  if (!window || window.source !== "watermark") return undefined;
  return {
    from: window.from,
    to: window.to,
    ...(window.truncatedToMaxDays ? { truncated: true } : {}),
  };
}
