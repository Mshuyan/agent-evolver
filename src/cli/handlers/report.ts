import path from "node:path";
import { listReports, readReport, writeReport } from "../../evolve/reports.js";
import { describeEvolutionFailure, renderEvolutionReport } from "../../evolve/report-content.js";
import { resolvePaths } from "../../paths.js";
import { resolveRunTrigger } from "../../utils/run-log.js";
import { textFlag, type ParsedFlags } from "../args.js";

export function report({ positional, flags }: ParsedFlags): void {
  if (positional.length !== 1) throw new Error("用法：agent-evolver report [--list | --id <编号>] [--limit <数量>] [--json]");
  const id = textFlag(flags, "id");
  const limitFlag = textFlag(flags, "limit");
  const limit = limitFlag === undefined ? undefined : Number(limitFlag);
  if (limitFlag !== undefined && (!/^\d+$/.test(limitFlag) || !Number.isSafeInteger(limit) || limit! < 1)) {
    throw new Error("--limit 必须是正整数");
  }
  if (flags.list && id) throw new Error("--list 与 --id 不能一起使用");
  const paths = resolvePaths({ evolverHome: textFlag(flags, "evolver-home") });
  const dir = path.join(paths.privateDir, "reports");
  const json = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  if (flags.list) {
    const reports = listReports(dir, limit);
    if (flags.json) json(reports);
    else process.stdout.write(reports.length ? reports.map((item) =>
      item.id + "  " + item.createdAt + "  " + item.headline).join("\n") + "\n" : "最近 30 天没有进化报告。\n");
    return;
  }
  const selected = id ?? listReports(dir, 1)[0]?.id;
  const result = selected ? readReport(dir, selected) : null;
  if (selected && !result) throw new Error("未找到该报告，或报告已过期");
  if (flags.json) json(result);
  else process.stdout.write(result?.markdown ?? "最近 30 天没有进化报告。\n");
}

/** Parsed, non-preview evolve can fail before its handler has a valid config. */
export function recordEvolutionPreflightFailure({ flags }: ParsedFlags, error: unknown): void {
  if (flags["dry-run"]) return;
  try {
    const paths = resolvePaths({ evolverHome: textFlag(flags, "evolver-home") });
    const trigger = resolveRunTrigger(flags.trigger);
    writeReport(path.join(paths.privateDir, "reports"), renderEvolutionReport({
      mode: flags.mode === "weekly" ? "weekly" : "daily",
      scope: flags.scope === "all" || flags.scope === "project" ? flags.scope : "global",
      trigger, createdAt: new Date(), timezone: "UTC", version: null, projects: [],
      failure: describeEvolutionFailure(error),
    }));
  } catch {
    // Invalid data-home/trigger options may not identify a safe place to write.
  }
}
