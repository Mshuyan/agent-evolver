import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  configPatchInputSchema, doctorCheckSchema, evolverConfigSchema, evolverConfigGetRpc, evolverConfigSaveRpc,
  evolverDoctorRpc, evolverEvolveInputSchema, evolverEvolveRpc, evolverInspectRpc, evolverLogsRpc, evolverProjectRpc,
  evolverPushCheckRpc, pushCheckSchema,
  evolverReviewApplyRpc, evolverRollbackRpc, inspectCliResultSchema, reviewApplyCliResultSchema, runnerAdapterSchema,
  evolverSchedulerRpc, projectDetailsSchema, scheduleSchema, schedulerHealthSchema,
  runLogEntrySchema, subscribeResultSchema, workspaceSchema, type EvolverInspectResult, type ProviderCatalog,
} from "../shared/contracts.ts";
import { cliFlag, resolveDataHome, runCliJson } from "./cli-process.ts";
import { cleanDetail } from "./core-lifecycle.ts";
import type { EvolverBridgeOptions, PaseoApi } from "./types.ts";
import { parseRetroName } from "./retro-names.ts";
import { privateRuleUrl } from "../shared/sync-model.ts";
import { readLooseConfig } from "./bridge-fs.ts";

type ConfigGet = z.infer<typeof evolverConfigGetRpc.output>;
type ConfigSave = z.infer<typeof evolverConfigSaveRpc.output>;
type PushCheck = z.infer<typeof evolverPushCheckRpc.output>;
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
  if (value !== undefined) args.push(cliFlag(flag, value));
}

type ConfigSdk = {
  workspaces?: Pick<PaseoApi["workspaces"], "list">;
  providers?: Partial<Pick<PaseoApi["providers"], "snapshot" | "waitForReady" | "listModels">>;
};
type Snapshot = Awaited<ReturnType<PaseoApi["providers"]["snapshot"]>>;
type ProviderEntry = Snapshot["entries"][number];
type RunnerAdapter = z.infer<typeof runnerAdapterSchema>;
const providersByAdapter: Partial<Record<RunnerAdapter, readonly string[]>> = {
  "claude-cli": ["claude"],
  "antigravity-cli": ["antigravity-forms", "antigravity"],
  "codex-cli": ["codex"],
  "opencode-cli": ["opencode"],
  "dsh-cli": ["dsh-managed", "dsh"],
};
const mappedProviders = new Set(Object.values(providersByAdapter).flat());
const providerDiscoveryTimeoutMs = 2_500;

async function listWorkspaces(paseo?: ConfigSdk | null): Promise<ConfigGet["workspaces"]> {
  try {
    const page = await paseo?.workspaces?.list();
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

/** SDK methods without a timeout share the same deadline as discovery. */
async function beforeDeadline<T>(deadline: number, run: () => Promise<T>): Promise<T | undefined> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), remaining); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function discoverProviderCatalog(paseo: ConfigSdk | null | undefined, timeoutMs: number): Promise<ProviderCatalog> {
  try {
    const providers = paseo?.providers;
    if (!providers) return {};
    const deadline = Date.now() + timeoutMs;
    const entries = new Map<string, ProviderEntry>();
    const collect = (snapshot?: Snapshot) => {
      for (const entry of snapshot?.entries ?? []) {
        if (mappedProviders.has(entry.provider)) entries.set(entry.provider, entry);
      }
    };
    const initial = await beforeDeadline(deadline, async () => providers.snapshot?.());
    collect(initial);
    if (providers.waitForReady && (!initial || [...entries.values()].some((entry) => entry.enabled !== false && entry.status === "loading"))) {
      collect(await beforeDeadline(deadline, () => providers.waitForReady!({ timeoutMs: Math.max(1, deadline - Date.now()) })));
    }

    const available = (entry: ProviderEntry) => entry.enabled !== false && entry.status === "ready";
    const hydrated = await Promise.all([...entries.values()].map(async (entry) => {
      if (!available(entry) || entry.models !== undefined || !providers.listModels) return entry;
      const result = await beforeDeadline(deadline, () => providers.listModels!(entry.provider));
      return result && !result.error ? { ...entry, models: result.models } : entry;
    }));
    const byId = new Map(hydrated.map((entry) => [entry.provider, entry]));
    const catalog: ProviderCatalog = {};
    for (const adapter of runnerAdapterSchema.options) {
      const choices = (providersByAdapter[adapter] ?? []).flatMap((id) => {
        const entry = byId.get(id);
        return entry ? [entry] : [];
      });
      const selected = choices.find((entry) => available(entry) && entry.models?.length)
        ?? choices.find(available) ?? choices[0];
      if (!selected) continue;
      const ready = available(selected);
      catalog[adapter] = {
        available: ready, providerId: selected.provider,
        models: (ready ? selected.models ?? [] : []).map((model) => ({
          id: model.id, label: model.label,
          ...(model.isDefault === undefined ? {} : { isDefault: model.isDefault }),
          thinkingOptions: (model.thinkingOptions ?? []).map(({ id, label }) => ({ id, label })),
          ...(model.defaultThinkingOptionId === undefined ? {} : { defaultThinkingOptionId: model.defaultThinkingOptionId }),
        })),
      };
    }
    return catalog;
  } catch {
    return {};
  }
}

export async function getCoreCapabilities(opts: EvolverBridgeOptions): Promise<ConfigGet["capabilities"]> {
  try {
    const result = await cliRecord(["config", "--capabilities"], { ...opts, allowNonZeroJson: false,
      timeoutMs: Math.min(opts.timeoutMs ?? 5_000, 5_000) });
    if (result.ok !== true) return;
    const parsed = z.object({ checkPush: z.boolean().optional(), verifyPush: z.boolean().optional(), syncModel: z.unknown() })
      .safeParse(result.capabilities);
    if (!parsed.success) return;
    const { syncModel, ...legacy } = parsed.data;
    return syncModel === 1 ? { ...legacy, syncModel } : legacy;
  } catch { return; }
}

/** A legacy Core must not run new writes against a v2 (or unknown) local configuration. */
export async function requireCompatibleCore(opts: EvolverBridgeOptions) {
  const stored = readLooseConfig(resolveDataHome(opts.evolverHome));
  if (stored.corrupt) throw new Error("本机设置不可读，已停止操作。");
  const schema = stored.config?.schemaVersion;
  if (schema === undefined || schema === 1) return stored.config;
  if (schema !== 2 || (await getCoreCapabilities(opts))?.syncModel !== 1) {
    throw new Error("当前核心不能安全操作此版本的本机设置，请先升级核心。");
  }
  return stored.config;
}

export function parsePluginConfig(value: unknown) {
  const config = evolverConfigSchema.parse(value);
  if (config.pack.remoteUrl && privateRuleUrl(config.pack.remoteUrl)) config.pack.remoteUrl = null;
  return config;
}

export async function getEvolverConfig(
  opts: EvolverBridgeOptions & { providerTimeoutMs?: number } = {}, paseo?: ConfigSdk | null,
): Promise<ConfigGet> {
  const capabilityCheck = getCoreCapabilities(opts);
  const [config, workspaces, providerCatalog] = await Promise.allSettled([
    capabilityCheck.then(capabilities => runCliJson(["config", ...(capabilities?.syncModel === 1 ? ["--sync-model"] : [])], opts)), listWorkspaces(paseo),
    discoverProviderCatalog(paseo, Math.min(opts.providerTimeoutMs ?? providerDiscoveryTimeoutMs, providerDiscoveryTimeoutMs)),
  ]);
  const extras = {
    capabilities: await capabilityCheck,
    workspaces: workspaces.status === "fulfilled" ? workspaces.value : [],
    providerCatalog: providerCatalog.status === "fulfilled" ? providerCatalog.value : {},
  };
  try {
    if (config.status === "rejected") throw config.reason;
    if (!record(config.value)) throw new Error("核心未返回配置对象");
    return { ok: true, config: parsePluginConfig(config.value), ...extras, error: null };
  } catch (error) {
    return { ok: false, config: null, ...extras, error: cleanDetail(msg(error)) };
  }
}

export async function saveEvolverConfig(input: z.infer<typeof configPatchInputSchema>, opts: EvolverBridgeOptions = {}): Promise<ConfigSave> {
  try {
    const args = ["config", "--patch", JSON.stringify(input.patch)];
    if (input.reloadScheduler) args.push("--reload-scheduler");
    if (input.verifyPush === true) {
      const raw = await cliRecord(["config", "--capabilities"], {
        ...opts, timeoutMs: Math.min(opts.timeoutMs ?? 10_000, 10_000),
      });
      if (raw.ok !== true || record(raw.capabilities)?.verifyPush !== true) {
        return { ok: false, config: null, error: "当前核心版本不支持开启自动推送前的 Git 推送校验，请先升级核心" };
      }
      args.push("--verify-push");
    } else if (input.verifyPush === false) {
      args.push("--no-verify-push");
    }
    const config = parsePluginConfig(await cliRecord(args, opts));
    return { ok: true, config, error: null };
  } catch (error) {
    return { ok: false, config: null, error: cleanDetail(msg(error)) };
  }
}

export async function checkEvolverPush(opts: EvolverBridgeOptions = {}): Promise<PushCheck> {
  try {
    const raw = await cliRecord(["config", "--check-push"], {
      ...opts, allowNonZeroJson: true, timeoutMs: opts.timeoutMs ?? 20_000,
    });
    const parsed = pushCheckSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, result: null, error: "当前核心版本不支持推送权限校验，请先升级核心" };
    }
    const result = parsed.data;
    return { ok: result.ok, result, error: result.ok ? null : result.detail };
  } catch (error) {
    return { ok: false, result: null, error: cleanDetail(msg(error)) };
  }
}

export async function inspectEvolverMethodology(opts: EvolverBridgeOptions = {}): Promise<EvolverInspectResult> {
  try {
    const result = inspectCliResultSchema.parse(await runCliJson(["inspect"], opts));
    // Read the exact source for new mode-qualified and legacy summaries.
    const retrosDir = result.recentRetros.length ? await resolveRetrosDirectory(opts) : null;
    const recentRetros = result.recentRetros.map((retro) => ({
      ...retro,
      markdown: retroMarkdown(retrosDir, retro),
    }));
    return { ...result, remoteUrl: result.remoteUrl && privateRuleUrl(result.remoteUrl) ? null : result.remoteUrl, recentRetros, error: null };
  } catch (error) {
    return {
      ok: false, version: null, remoteUrl: null, branch: null, packDir: null,
      coreMarkdown: null, manifest: null, skills: [], changelogMarkdown: null,
      pendingReviews: [], hardenSuggestions: [], candidates: [], recentRetros: [], rollbackTags: [], error: msg(error),
    };
  }
}

async function resolveRetrosDirectory(opts: EvolverBridgeOptions): Promise<string | null> {
  try {
    const home = await fs.promises.realpath(resolveDataHome(opts.evolverHome));
    const expected = path.join(home, "private", "retros");
    const directory = await fs.promises.realpath(expected);
    return path.relative(expected, directory) === "" ? directory : null;
  } catch {
    return null;
  }
}

function retroMarkdown(dir: string | null, retro: { date: string; mode?: "daily" | "weekly" }): string | null {
  const name = retro.date + (retro.mode ? "-" + retro.mode : "") + ".md";
  const parsed = parseRetroName(name);
  return dir && parsed?.date === retro.date && parsed.mode === retro.mode ? boundedText(path.join(dir, name)) : null;
}

export async function applyEvolverGlobalReview(
  input: z.infer<typeof evolverReviewApplyRpc.input>, opts: EvolverBridgeOptions = {},
): Promise<z.infer<typeof evolverReviewApplyRpc.output>> {
  try {
    if (input.reviewPath !== undefined && !input.reviewPath.trim()) throw new Error("全局评审路径不能为空");
    const args = ["review", "apply"];
    optionalFlag(args, "--review", input.reviewPath);
    optionalFlag(args, "--digest", input.expectedDigest);
    const { appliedVersion, reviewArtifactPath } = reviewApplyCliResultSchema.parse(await runCliJson(args, opts));
    return { ok: true, appliedVersion, reviewArtifactPath, summary: "已批准并同步全局版本 " + appliedVersion, error: null };
  } catch (error) {
    return { ok: false, summary: "未确认全局版本已发布并同步，请先刷新状态", error: msg(error) };
  }
}

/** Legacy CLI bridge retained for compatibility tests; no Paseo route calls it. */
export async function subscribeEvolverPack(input: { remoteUrl: string; installScheduler?: boolean }, opts: EvolverBridgeOptions = {}) {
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

type EvolutionCommand = z.infer<typeof evolverEvolveInputSchema>;
export async function runEvolverEvolve(input: Omit<EvolutionCommand, "scope"> & { scope?: EvolutionCommand["scope"] },
  opts: EvolverBridgeOptions = {}): Promise<Evolve> {
  try {
    const args = ["evolve", "--mode", input.mode];
    if (input.scope) args.push("--scope", input.scope);
    if (opts.trigger) args.push("--trigger", opts.trigger);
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

export async function runEvolverRollback(input: { toTag?: string; reason: string }, opts: EvolverBridgeOptions = {}): Promise<Rollback> {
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
    const incomplete = Array.isArray(sync?.incompleteTargets)
      ? sync.incompleteTargets.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
    const summary = "已恢复 " + rolledBackTo + (newVersion ? "，新版本 " + newVersion : "") +
      (sync?.skipped === true ? "，同步已跳过" : "") +
      (incomplete.length ? "，部分目标未完全同步：" + incomplete.join(", ") : "");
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
      available: health.available, unavailableReason: health.unavailableReason, platform: health.platform,
      fallbackPlan: evolverSchedulerRpc.output.shape.fallbackPlan.safeParse(raw.fallbackPlan).data,
      schedule: health.schedule, warnings: Array.isArray(raw.warnings) ? raw.warnings.filter((v): v is string => typeof v === "string") : [],
      error: ok ? null : (savedSchedule ? "配置已保存，但定时任务未安装" : "定时任务操作未完成"),
    };
  } catch (error) {
    return { ok: false, schedulerOk: false, backend: "none", details: [], schedule: savedSchedule, warnings: [],
      error: (savedSchedule ? "配置已保存，但定时任务未重载：" : "") + msg(error) };
  }
}

async function fetchLogsBatch(
  input: Omit<z.infer<typeof evolverLogsRpc.input>, "commands">,
  opts: EvolverBridgeOptions,
): Promise<Logs> {
  const args = ["logs"];
  optionalFlag(args, "--limit", input.limit);
  optionalFlag(args, "--command", input.command);
  optionalFlag(args, "--status", input.status);
  optionalFlag(args, "--trigger", input.trigger);
  const result = await cliRecord(args, opts);
  if (!Array.isArray(result.entries)) throw new Error("核心未返回运行日志列表");
  const entries = result.entries.flatMap((value: unknown) => {
    const item = runLogEntrySchema.safeParse(value);
    return item.success ? [item.data] : [];
  });
  const skippedMalformed = result.entries.length - entries.length;
  return evolverLogsRpc.output.parse({ ...result, entries, ...(skippedMalformed ? { skippedMalformed } : {}), error: null });
}

export async function getEvolverLogs(input: z.infer<typeof evolverLogsRpc.input>, opts: EvolverBridgeOptions = {}): Promise<Logs> {
  try {
    if (input.command !== undefined) {
      if (input.commands && !input.commands.includes(input.command)) {
        return { ok: true, logFile: null, total: 0, entries: [], error: null };
      }
      return await fetchLogsBatch(input, opts);
    }
    if (input.commands !== undefined) {
      const list = [...new Set(input.commands)];
      if (!list.length) return { ok: true, logFile: null, total: 0, entries: [], error: null };
      if (list.length === 1) return await fetchLogsBatch({ ...input, command: list[0] }, opts);
      const batches = await Promise.all(list.map((command) => fetchLogsBatch({ ...input, command }, opts)));
      const seen = new Set<string>();
      const merged = batches.flatMap((batch) => batch.entries).filter((entry) => {
        if (seen.has(entry.id)) return false;
        seen.add(entry.id);
        return true;
      });
      merged.sort((a, b) => {
        const diff = Date.parse(b.startedAt) - Date.parse(a.startedAt);
        return Number.isFinite(diff) && diff !== 0
          ? diff
          : b.startedAt.localeCompare(a.startedAt) || b.finishedAt.localeCompare(a.finishedAt) || b.id.localeCompare(a.id);
      });
      const limit = Math.min(200, Math.max(1, input.limit ?? 50));
      const skippedMalformed = batches.reduce((sum, batch) => sum + (batch.skippedMalformed ?? 0), 0);
      return evolverLogsRpc.output.parse({
        ok: true,
        logFile: batches.find((batch) => batch.logFile)?.logFile ?? null,
        total: batches.reduce((sum, batch) => sum + batch.total, 0),
        entries: merged.slice(0, limit),
        ...(skippedMalformed ? { skippedMalformed } : {}),
        error: null,
      });
    }
    return await fetchLogsBatch(input, opts);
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
  const readable: typeof pendingReviews = [];
  const reviewSummaries: NonNullable<typeof parsed.data.reviewSummaries> = [];
  for (const review of pendingReviews) {
    if (typeof review !== "string") {
      readable.push(review);
      reviewSummaries.push({
        path: review.reviewArtifactPath, summary: review.summary ?? null, version: review.version,
        principles: review.principles ?? [], contentSha256: review.contentSha256, baseVersion: review.baseVersion,
        failedSources: review.failedSources,
      });
      continue;
    }
    const file = review;
    let entry: Record<string, unknown> | null = null;
    try {
      if (path.extname(file) === ".json" && path.dirname(path.resolve(file)) === reviewsDir &&
          fs.lstatSync(file).isFile()) entry = record(JSON.parse(boundedText(file) ?? "null"));
    } catch {
      // An unavailable legacy review must not hide other entries.
    }
    const version = str(entry?.newVersion);
    if (entry?.projectId !== project.id || !version) continue;
    const changes = record(entry?.proposal)?.principleChanges;
    const principles = Array.isArray(changes) ? changes.flatMap((value: unknown) => {
      const change = record(value);
      const id = str(change?.id);
      const action = str(change?.action);
      const title = str(change?.title);
      return id && action ? [{ id, action, ...(title === undefined ? {} : { title }) }] : [];
    }) : [];
    readable.push(file);
    reviewSummaries.push({ path: file, summary: str(entry.summary) ?? null, version, principles });
  }
  return { ...data, charter, pendingReviews: readable, pendingReviewsCount: readable.length, reviewSummaries };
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
      if (input.keepDefaultScope) args.push("--keep-default-scope");
    }
    if (input.action === "apply") {
      optionalFlag(args, "--review", input.reviewPath);
      optionalFlag(args, "--digest", input.expectedDigest);
    }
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
