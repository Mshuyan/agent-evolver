import { type EvolverDryRunResult, type EvolverRecordMistakeInput, type EvolverRecordMistakeResult } from "../shared/contracts.ts";
import { errorMessage, isRecord, asString, capText } from "./bridge-fs.ts";
import { cliFlag, runCliJson } from "./cli-process.ts";
import type { EvolverBridgeOptions } from "./types.ts";

export { resolveCliEntry, resolveEvolverHome, runCliJson, unwrapWindowsCmdShim, type CliResolution } from "./cli-process.ts";
export { createEvolutionSession } from "./evolution-session.ts";
export {
  getEvolverConfig, saveEvolverConfig, checkEvolverPush, subscribeEvolverPack, runEvolverEvolve,
  runEvolverRollback, runEvolverDoctor, manageEvolverScheduler, getEvolverLogs, manageEvolverProject,
  inspectEvolverMethodology, applyEvolverGlobalReview,
} from "./control-plane.ts";
export type { EvolverBridgeOptions, PaseoApi, SyncMethodologyOptions } from "./types.ts";
export { installOrUpdateCore, uninstallCoreFromPlugin, type EvolverCoreLifecycleOptions } from "./core-lifecycle.ts";
export { getEvolverStatus } from "./status.ts";
export { lookupMethodology } from "./lookup.ts";
export { scheduleStartupUpdateCheck, syncMethodology } from "./remote-sync.ts";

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
