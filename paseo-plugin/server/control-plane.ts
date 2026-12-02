import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import {
  doctorCheckSchema, evolverConfigSchema, evolverConfigGetRpc, evolverConfigSaveRpc,
  evolverDoctorRpc, evolverEvolveInputSchema, evolverEvolveRpc, evolverLogsRpc, evolverProjectRpc, evolverRollbackRpc,
  evolverSchedulerRpc, evolverSubscribeRpc, projectDetailsSchema, scheduleSchema, schedulerHealthSchema,
  subscribeResultSchema, workspaceSchema,
} from "../shared/contracts.ts";
import { resolveDataHome, runCliJson } from "./cli-process.ts";
import type { EvolverBridgeOptions, PaseoApi } from "./evolver-bridge.ts";

type ConfigGet = z.infer<typeof evolverConfigGetRpc.output>;
type ConfigSave = z.infer<typeof evolverConfigSaveRpc.output>;
type Subscribe = z.infer<typeof evolverSubscribeRpc.output>;
type Evolve = z.infer<typeof evolverEvolveRpc.output>;
type Rollback = z.infer<typeof evolverRollbackRpc.output>;
type Doctor = z.infer<typeof evolverDoctorRpc.output>;
type Scheduler = z.infer<typeof evolverSchedulerRpc.output>;
type Logs = z.infer<typeof evolverLogsRpc.output>;
type Project = z.infer<typeof evolverProjectRpc.output>;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function msg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function cliRecord(args: string[], opts: EvolverBridgeOptions): Promise<Record<string, unknown>> {
  const value = record(await runCliJson(args, opts));
  if (!value) throw new Error("核心未返回 JSON 对象");
  return value;
}

function optionalFlag(args: string[], flag: string, value?: string | number | boolean): void {
  if (value === undefined) return;
  // A leading "-" is meaningful text, not a second option.
  if (typeof value === "boolean" || String(value).startsWith("-")) args.push(flag + "=" + value);
  else args.push(flag, String(value));
}

async function listWorkspaces(paseo?: PaseoApi): Promise<ConfigGet["workspaces"]> {
  try {
    const page = await paseo?.workspaces.list();
    if (!page) return [];
    return page.entries.flatMap((item) => {
      const workspace = record(item);
      if (!workspace) return [];
      const cwd = str(workspace.workspaceDirectory) ?? str(workspace.cwd) ?? str(workspace.projectRootPath);
      const result = workspaceSchema.safeParse({
        workspaceId: workspace.workspaceId ?? workspace.id,
        title: str(workspace.title) ?? str(workspace.name) ?? cwd,
        cwd,
      });
      return result.success ? [result.data] : [];
    });
  } catch {
    return [];
  }
}

export async function getEvolverConfig(opts: EvolverBridgeOptions = {}, paseo?: PaseoApi): Promise<ConfigGet> {
  const [config, workspaces] = await Promise.allSettled([runCliJson(["config"], opts), listWorkspaces(paseo)]);
  const choices = workspaces.status === "fulfilled" ? workspaces.value : [];
  try {
    if (config.status === "rejected") throw config.reason;
    if (!record(config.value)) throw new Error("核心未返回配置对象");
    return { ok: true, config: evolverConfigSchema.parse(config.value), workspaces: choices, error: null };
  } catch (error) {
    return { ok: false, config: null, workspaces: choices, error: msg(error) };
  }
}

export async function saveEvolverConfig(input: z.infer<typeof evolverConfigSaveRpc.input>, opts: EvolverBridgeOptions = {}): Promise<ConfigSave> {
  try {
    const args = ["config", "--patch", JSON.stringify(input.patch)];
    if (input.reloadScheduler) args.push("--reload-scheduler");
    const config = evolverConfigSchema.parse(await cliRecord(args, opts));
    return { ok: true, config, error: null };
  } catch (error) {
    return { ok: false, config: null, error: msg(error) };
  }
}

export async function subscribeEvolverPack(input: z.infer<typeof evolverSubscribeRpc.input>, opts: EvolverBridgeOptions = {}): Promise<Subscribe> {
  try {
    if (input.remoteUrl.startsWith("-")) throw new Error("订阅地址不能以连字符开头。本机相对目录可用 ./ 前缀。");
    const args = ["subscribe"];
    if (input.installScheduler === false) args.push("--no-scheduler");
    // End option parsing so a local path is always a positional argument.
    args.push("--", input.remoteUrl);
    const result = subscribeResultSchema.parse(await cliRecord(args, opts));
    return { ok: true, result, error: null };
  } catch (error) {
    return { ok: false, result: null, error: msg(error) };
  }
}

export async function runEvolverEvolve(input: z.infer<typeof evolverEvolveInputSchema>, opts: EvolverBridgeOptions = {}): Promise<Evolve> {
  try {
    const args = ["evolve", "--mode", input.mode, "--scope", input.scope];
    optionalFlag(args, "--project", input.projectDir);
    if (input.dryRun) args.push("--dry-run");
    if (input.force) args.push("--force");
    const raw = await cliRecord(args, { timeoutMs: 660_000, ...opts, allowNonZeroJson: true });
    const global = record(raw.global);
    const projects = Array.isArray(raw.projects) ? raw.projects : null;
    const singleProject = projects?.length === 1 ? record(record(projects[0])?.result) : null;
    const result = global ?? singleProject ?? raw;
    const action = str(result.action);
    if (!action && (!projects || typeof raw.ok !== "boolean")) throw new Error("核心未返回进化结果");
    const version = str(result.newVersion) ?? str(result.version) ?? str(record(result.publish)?.newVersion);
    const ok = raw.ok !== false && action !== "lint_rejected" && action !== "reviewer_rejected";
    const scopeSummary = projects ? "处理了 " + projects.length + " 个项目" : "";
    const projectActions = projects?.map((item: unknown) => str(record(record(item)?.result)?.action)).filter(Boolean) ?? [];
    const summary = [scopeSummary, action, ...(!action ? projectActions : []), version].filter(Boolean).join(" · ") || "进化已完成";
    return { ok, action, version, summary, raw, error: ok ? null : str(result.error) ?? "进化未完成，请查看结果详情" };
  } catch (error) {
    return { ok: false, summary: "进化命令执行失败", raw: null, error: msg(error) };
  }
}

export async function runEvolverRollback(input: z.infer<typeof evolverRollbackRpc.input>, opts: EvolverBridgeOptions = {}): Promise<Rollback> {
  try {
    const args = ["rollback"];
    optionalFlag(args, "--to", input.toTag);
    optionalFlag(args, "--reason", input.reason);
    const { rollback, synced } = await cliRecord(args, opts);
    const rb = record(rollback);
    const rolledBackTo = str(rb?.restoredFromTag);
    if (!rolledBackTo) throw new Error("核心未返回回滚目标");
    const newVersion = str(rb?.newVersion);
    const sync = record(synced);
    const summary = "已恢复 " + rolledBackTo + (newVersion ? "，新版本 " + newVersion : "") +
      (sync?.skipped === true ? "，同步已跳过" : "");
    return { ok: true, rolledBackTo, summary, error: null };
  } catch (error) {
    return { ok: false, summary: "回滚命令未确认成功", error: msg(error) };
  }
}

export async function runEvolverDoctor(opts: EvolverBridgeOptions = {}): Promise<Doctor> {
  try {
    const raw = await cliRecord(["doctor"], { ...opts, allowNonZeroJson: true });
    if (typeof raw.ok !== "boolean" || !Array.isArray(raw.checks)) throw new Error("核心未返回体检报告");
    return { ok: true, reportOk: raw.ok, checks: raw.checks.map((item: unknown) => doctorCheckSchema.parse(item)), error: null };
  } catch (error) {
    return { ok: false, reportOk: false, checks: [], error: msg(error) };
  }
}

export async function manageEvolverScheduler(input: z.infer<typeof evolverSchedulerRpc.input>, opts: EvolverBridgeOptions = {}): Promise<Scheduler> {
  let savedSchedule: Scheduler["schedule"] = null;
  try {
    if (input.action === "install" && input.schedule && Object.keys(input.schedule).length) {
      const saved = await saveEvolverConfig({ patch: { schedule: input.schedule } }, opts);
      if (!saved.ok || !saved.config) throw new Error(saved.error ?? "定时配置未保存");
      savedSchedule = saved.config.schedule;
    }
    const args = ["scheduler", input.action];
    optionalFlag(args, "--backend", input.backend);
    const raw = await cliRecord(args, opts);
    const health = schedulerHealthSchema.parse({
      ...(input.action === "status" ? raw : record(raw.health)),
      schedule: scheduleSchema.parse(raw.schedule),
    });
    if (typeof raw.ok !== "boolean") throw new Error("核心未返回定时任务结果");
    const ok = input.action === "status" || raw.ok;
    const backend = input.action === "install" && raw.backend === "none" ? "none" : health.backend;
    return {
      ok, schedulerOk: health.ok, backend, details: health.details,
      schedule: health.schedule, warnings: Array.isArray(raw.warnings) ? raw.warnings.filter((v): v is string => typeof v === "string") : [],
      error: ok ? null : (savedSchedule ? "配置已保存，但定时任务未安装" : "定时任务操作未完成"),
    };
  } catch (error) {
    return { ok: false, schedulerOk: false, backend: "none", details: [], schedule: savedSchedule, warnings: [],
      error: (savedSchedule ? "配置已保存，但定时任务未重载：" : "") + msg(error) };
  }
}

export async function getEvolverLogs(input: z.infer<typeof evolverLogsRpc.input>, opts: EvolverBridgeOptions = {}): Promise<Logs> {
  try {
    const args = ["logs"];
    optionalFlag(args, "--limit", input.limit);
    optionalFlag(args, "--command", input.command);
    optionalFlag(args, "--status", input.status);
    optionalFlag(args, "--trigger", input.trigger);
    return evolverLogsRpc.output.parse({ ...await cliRecord(args, opts), error: null });
  } catch (error) {
    return { ok: false, logFile: null, total: 0, entries: [], error: msg(error) };
  }
}

function boundedText(file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size <= 1024 * 1024 ? fs.readFileSync(file, "utf8") : null;
  } catch { return null; }
}

/** Enrich the CLI status with only the managed charter and its pending review records. */
function addProjectDetails(data: Record<string, unknown>, opts: EvolverBridgeOptions): Record<string, unknown> {
  const parsed = projectDetailsSchema.safeParse(data);
  if (!parsed.success) return data;
  const { project, pendingReviews } = parsed.data;
  const content = boundedText(path.join(project.rootPath, "AGENTS.md"));
  const charter = content?.match(/<!--\s*AGENT-METHODOLOGY-PROJECT:BEGIN(?:\s+[^>]*)?\s*-->\s*([\s\S]*?)\s*<!--\s*AGENT-METHODOLOGY-PROJECT:END\s*-->/)?.[1] ?? null;
  const reviewsDir = path.join(resolveDataHome(opts.evolverHome), "private", "projects", project.id, "reviews");
  const reviewSummaries = pendingReviews.map((file) => {
    let entry: Record<string, unknown> | null = null;
    if (path.dirname(path.resolve(file)) === reviewsDir) {
      try { entry = record(JSON.parse(boundedText(file) ?? "null")); } catch { /* unavailable */ }
    }
    if (entry?.projectId !== project.id) entry = null;
    const changes = record(entry?.proposal)?.principleChanges;
    const principles = Array.isArray(changes) ? changes.flatMap((value: unknown) => {
      const change = record(value);
      const id = str(change?.id);
      const action = str(change?.action);
      return id && action ? [{ id, action, title: str(change?.title) ?? "" }] : [];
    }) : [];
    return { path: file, summary: str(entry?.summary) ?? null, version: str(entry?.newVersion) ?? null, principles };
  });
  return { ...data, charter, reviewSummaries };
}

const projectMessages = {
  list: "项目列表已读取", status: "项目详情已读取", enable: "项目已启用", disable: "项目已停用",
  apply: "评审已应用", rollback: "项目已回滚", uninstall: "项目托管已卸载",
} as const;

export async function manageEvolverProject(input: z.infer<typeof evolverProjectRpc.input>, opts: EvolverBridgeOptions = {}): Promise<Project> {
  try {
    const args = ["project", input.action];
    const project = input.dirOrId ?? input.dir;
    if (input.action !== "list") {
      if (!project) throw new Error("请选择项目或填写项目路径");
      optionalFlag(args, "--project", project);
    }
    if (input.action === "enable") {
      optionalFlag(args, "--name", input.name);
      optionalFlag(args, "--publish-mode", input.publishMode);
      optionalFlag(args, "--claude-rules", input.syncClaudeProjectRules);
      optionalFlag(args, "--skills", input.syncSkills);
    }
    if (input.action === "apply") optionalFlag(args, "--review", input.reviewPath);
    if (input.action === "rollback") {
      optionalFlag(args, "--to", input.toVersion);
      optionalFlag(args, "--reason", input.reason);
    }
    if (input.action === "uninstall") {
      optionalFlag(args, "--keep-config", input.keepConfig);
      optionalFlag(args, "--remove-private", input.removePrivate);
    }
    const raw = await runCliJson(args, opts);
    const object = record(raw);
    const data = input.action === "status" && object ? addProjectDetails(object, opts) : raw;
    const result = evolverProjectRpc.output.parse({ ok: object?.ok !== false, data, message: projectMessages[input.action], error: null });
    return result.ok ? result : { ...result, message: "项目操作未完成", error: str(object?.error) ?? "核心返回了失败结果" };
  } catch (error) {
    return { ok: false, data: null, message: "项目操作未完成", error: msg(error) };
  }
}
