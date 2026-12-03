import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  compareReportIds, evolverReportsRpc, reportDocumentSchema, reportIdSchema, reportMetadataSchema, reportStateSchema,
  type ReportMetadata, type ReportState,
} from "../shared/reports.ts";
import { cliFlag, detectCoreVersion, resolveDataHome, runCliJson } from "./cli-process.ts";
import { REPORTS_MIN_CORE, supportsReports } from "../shared/version.ts";
import type { EvolverBridgeOptions } from "./types.ts";

type Input = z.infer<typeof evolverReportsRpc.input>;
type Output = z.infer<typeof evolverReportsRpc.output>;

const EMPTY_STATE: ReportState = { lastSeenReportId: null, lastNotifiedReportId: null };
export const REPORTS_UNAVAILABLE = "进化报告需要核心 " + REPORTS_MIN_CORE + " 或更新版本。";

function stateFile(opts: EvolverBridgeOptions): string {
  const home = resolveDataHome(opts.evolverHome);
  const privateDir = path.join(home, "private");
  // A configured home may itself be redirected. The private subdirectory must not be.
  try {
    if (fs.realpathSync(privateDir) !== path.join(fs.realpathSync(home), "private")) {
      throw new Error("进化报告状态目录不是普通目录");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return path.join(privateDir, "paseo-plugin-state.json");
}

function readState(file: string): ReportState | null {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error("进化报告状态不是普通文件");
    const parsed = reportStateSchema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (!parsed.success) throw new Error("进化报告状态格式无效");
    return parsed.data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const maxId = (a: string | null, b: string | null) => a === null || (b !== null && compareReportIds(b, a) > 0) ? b : a;

export function newestReportId(items: readonly ReportMetadata[]): string | null {
  return items.reduce<string | null>((latest, item) => maxId(latest, item.id), null);
}

export function reportDirectory(opts: EvolverBridgeOptions): string {
  return path.join(path.dirname(stateFile(opts)), "reports");
}

/** Inspect filenames only; the CLI remains the authority on their contents and retention. */
export function newestReportFileId(directory: string): string | null {
  try {
    if (!fs.lstatSync(directory).isDirectory()) return null;
    return fs.readdirSync(directory, { withFileTypes: true }).reduce<string | null>((latest, entry) => {
      if (!entry.isFile() || !entry.name.endsWith(".json")) return latest;
      const parsed = reportIdSchema.safeParse(entry.name.slice(0, -5));
      return parsed.success ? maxId(latest, parsed.data) : latest;
    }, null);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function readReportState(opts: EvolverBridgeOptions): ReportState | null {
  return readState(stateFile(opts));
}

// RPC and the poller share this daemon process. No await between read and atomic rename.
export function advanceReportState(opts: EvolverBridgeOptions, patch: Partial<ReportState>, initialNotified: string | null): void {
  const file = stateFile(opts);
  const current = readState(file);
  const previous = current ?? { ...EMPTY_STATE, lastNotifiedReportId: initialNotified };
  const next = {
    lastSeenReportId: maxId(previous.lastSeenReportId, patch.lastSeenReportId ?? null),
    lastNotifiedReportId: maxId(previous.lastNotifiedReportId, patch.lastNotifiedReportId ?? null),
  };
  if (current && current.lastSeenReportId === next.lastSeenReportId && current.lastNotifiedReportId === next.lastNotifiedReportId) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* Nothing to clean after successful rename. */ }
  }
}

export async function listEvolverReports(opts: EvolverBridgeOptions, limit?: number): Promise<ReportMetadata[]> {
  const args = ["report", "--list", "--json"];
  if (limit !== undefined) args.push(cliFlag("--limit", limit));
  console.info("[agent-evolver] report list CLI start");
  return reportMetadataSchema.array().parse(await runCliJson(args, opts));
}

export async function manageEvolverReports(input: Input, opts: EvolverBridgeOptions): Promise<Output> {
  try {
    const selector = evolverReportsRpc.input.parse(input);
    if (!supportsReports(detectCoreVersion(opts))) return { ok: false, error: REPORTS_UNAVAILABLE };
    if (selector.action === "list") {
      // No report can exist without a metadata file. Avoid a process even when a
      // settings screen reloads and asks for its initial list.
      const reports = newestReportFileId(reportDirectory(opts)) ? await listEvolverReports(opts, selector.limit) : [];
      return { ok: true, action: "list", reports, lastSeenReportId: readReportState(opts)?.lastSeenReportId ?? null };
    }
    const result = reportDocumentSchema.parse(await runCliJson(
      ["report", "--json", cliFlag("--id", selector.id)], opts));
    if (result.report.id !== selector.id) throw new Error("核心返回了不同的报告编号");
    const initial = readReportState(opts) ? null : newestReportId(await listEvolverReports(opts));
    advanceReportState(opts, { lastSeenReportId: selector.id }, initial);
    return { ok: true, action: "read", ...result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
