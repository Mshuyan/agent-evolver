import fs from "node:fs";
import path from "node:path";
import type { EvolutionScope, RunTrigger } from "../types.js";
import { readJson, writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";
import { withFileLockSync } from "../utils/lock.js";
import { isValidDateString } from "../utils/time.js";
import { DAY_MS, REPORT_RETENTION_DAYS } from "./retros.js";

export const REPORT_OUTCOMES = ["published", "review_pending", "no_change", "failed", "rolled_back"] as const;
export type ReportOutcome = typeof REPORT_OUTCOMES[number];
export interface ReportMetadata {
  id: string;
  createdAt: string;
  mode: "daily" | "weekly";
  scope: EvolutionScope;
  trigger: RunTrigger;
  outcome: ReportOutcome;
  headline: string;
  needsAction: string | null;
  autoHandling: string;
  version: string | null;
  important: boolean;
}
export type ReportContent = { metadata: Omit<ReportMetadata, "id">; markdown: string };

const REPORT_ID = /^(\d{4}-\d{2}-\d{2})-([01]\d|2[0-3])([0-5]\d)([0-5]\d)(?:-(\d{3}))?-(daily|weekly)$/;
const LEGACY_AUTO_HANDLING = "旧版报告未记录系统处理情况。";

function idTime(id: string): number {
  const match = REPORT_ID.exec(id);
  if (!match || !isValidDateString(match[1]!)) return NaN;
  return Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5] ?? "000"}Z`);
}

export function compareReportIds(a: string, b: string): number {
  return idTime(a) - idTime(b) || a.localeCompare(b);
}

export function isReportId(id: string): boolean {
  return Number.isFinite(idTime(id));
}

function files(dir: string): fs.Dirent[] {
  try {
    if (!fs.lstatSync(path.dirname(dir)).isDirectory() || !fs.lstatSync(dir).isDirectory()) throw new Error("报告目录不是普通目录");
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

function dateTime(value: unknown): number {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && isValidDateString(value.slice(0, 10))
    ? Date.parse(value) : NaN;
}

function metadataAt(dir: string, id: string): ReportMetadata | null {
  const file = path.join(dir, id + ".json");
  try { if (!fs.lstatSync(file).isFile()) return null; } catch { return null; }
  const item = readJson<Partial<ReportMetadata> | null>(file, null);
  if (!item || item.id !== id || !Number.isFinite(dateTime(item.createdAt)) ||
      !["daily", "weekly"].includes(item.mode ?? "") || !id.endsWith("-" + item.mode) ||
      !["global", "project", "all"].includes(item.scope ?? "") ||
      !["scheduler", "paseo", "cli", "hook"].includes(item.trigger ?? "") ||
      !item.outcome || !REPORT_OUTCOMES.includes(item.outcome) ||
      typeof item.headline !== "string" || !item.headline.trim() ||
      !(item.needsAction === null || typeof item.needsAction === "string") ||
      !(item.autoHandling === undefined || (typeof item.autoHandling === "string" && item.autoHandling.trim())) ||
      !(item.version === null || typeof item.version === "string") ||
      item.important !== (item.outcome !== "no_change")) return null;
  const { createdAt, mode, scope, trigger, outcome, headline, version, important } = item as ReportMetadata;
  const approval = /(?:^|[。\s])有 ([1-9]\d*) 个版本等你审批(?:。|$)/.exec(item.needsAction ?? "");
  const needsAction = approval ? "有 " + approval[1] + " 个版本等你审批。" : null;
  return { id, createdAt, mode, scope, trigger, outcome, headline, needsAction,
    autoHandling: item.autoHandling ?? LEGACY_AUTO_HANDLING, version, important };
}

function cutoffFor(now: Date): number {
  return now.getTime() - REPORT_RETENTION_DAYS * DAY_MS;
}

export function listReports(dir: string, limit?: number, now = new Date()): ReportMetadata[] {
  const found = files(dir).flatMap((file) => {
    const id = file.name.slice(0, -5);
    if (!file.isFile() || !file.name.endsWith(".json") || !isReportId(id)) return [];
    const item = metadataAt(dir, id);
    return item && dateTime(item.createdAt) >= cutoffFor(now) ? [item] : [];
  }).sort((a, b) => dateTime(b.createdAt) - dateTime(a.createdAt) || compareReportIds(b.id, a.id));
  return limit === undefined ? found : found.slice(0, limit);
}

export function readReport(dir: string, id: string, now = new Date()): { report: ReportMetadata; markdown: string } | null {
  if (!isReportId(id)) throw new Error("无效的报告编号");
  // Validate the directory as well as its entries before following a path.
  if (!files(dir).length) return null;
  const report = metadataAt(dir, id);
  if (!report || dateTime(report.createdAt) < cutoffFor(now)) return null;
  const file = path.join(dir, id + ".md");
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    let markdown = fs.readFileSync(file, "utf8");
    if (report.autoHandling === LEGACY_AUTO_HANDLING) {
      markdown = markdown.replace(/^\*\*需要你做什么\*\*[：:].*$/m,
        "**需要你做什么**：" + (report.needsAction ?? "无") + "\n\n**系统会怎么处理**：" + LEGACY_AUTO_HANDLING);
    }
    return { report, markdown };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function pruneReports(dir: string, now = new Date()): void {
  const pairs = new Map<string, Map<string, string>>();
  for (const file of files(dir)) {
    const match = /^(.+)\.(json|md)$/.exec(file.name);
    if (!file.isFile() || !match) continue;
    const id = match[1]!;
    const ext = match[2]!;
    const pair = pairs.get(id) ?? new Map<string, string>();
    pair.set(ext, path.join(dir, file.name));
    pairs.set(id, pair);
  }
  for (const [id, pair] of pairs) {
    const json = pair.get("json");
    const parsedTime = json ? dateTime(readJson<{ createdAt?: unknown } | null>(json, null)?.createdAt) : NaN;
    const time = Number.isFinite(parsedTime) ? parsedTime : idTime(id);
    if (!(time < cutoffFor(now))) continue;
    // Remove the list entry before removing the document it references.
    for (const ext of ["json", "md"]) {
      const file = pair.get(ext);
      if (file) fs.unlinkSync(file);
    }
  }
}

export function writeReport(dir: string, content: ReportContent): ReportMetadata {
  fs.mkdirSync(dir, { recursive: true });
  // Do not place lock files through a redirected reports directory.
  files(dir);
  return withFileLockSync(path.join(dir, ".write.lock"), () => {
    const now = new Date(content.metadata.createdAt);
    const entries = files(dir);
    const occupied = new Set(entries.map((entry) => entry.name));
    const latest = entries.reduce((time, entry) => {
      if (!entry.isFile() || !entry.name.endsWith(".json")) return time;
      const next = idTime(entry.name.slice(0, -5));
      return Number.isFinite(next) ? Math.max(time, next) : time;
    }, now.getTime() - 1);
    let stamp = Math.max(now.getTime(), latest + 1);
    let id: string;
    do {
      id = new Date(stamp++).toISOString().slice(0, 23).replace("T", "-").replace(/:/g, "").replace(".", "-") + "-" + content.metadata.mode;
    } while (occupied.has(id + ".json") || occupied.has(id + ".md"));
    const metadata = { id, ...content.metadata };
    const markdown = path.join(dir, id + ".md");
    writeFileAtomic(markdown, content.markdown);
    try {
      writeJsonAtomic(path.join(dir, id + ".json"), metadata);
    } catch (error) {
      try { fs.unlinkSync(markdown); } catch { /* Preserve the actual write error. */ }
      throw error;
    }
    pruneReports(dir, now);
    return metadata;
  });
}
