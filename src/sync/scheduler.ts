import path from "node:path";
import { resolvePaths, type EvolverPaths } from "../paths.js";
import { resolveStandaloneNode } from "../utils/standalone-node.mjs";
import type { EvolverConfig, SchedulerBackend } from "../types.js";
import { cronAdapter } from "./scheduler/cron.js";
import { launchdAdapter } from "./scheduler/launchd.js";
import { expectedTaskEnabled, hostTimezone, scheduleExpression } from "./scheduler/plan.js";
import { allowHostScheduler, errMessage, pad2, platformChain } from "./scheduler/shared.js";
import { systemdAdapter } from "./scheduler/systemd.js";
import { windowsAdapter } from "./scheduler/windows.js";
import {
  SCHEDULER_TASK_KINDS,
  type ActiveSchedulerBackend,
  type SchedulerAdapter,
  type SchedulerConfigResult,
  type SchedulerDriftReport,
  type SchedulerHealthOptions,
  type SchedulerHealthReport,
  type SchedulerHostContext,
  type SchedulerOptions,
  type SchedulerResult,
  type SchedulerTaskKind,
  type SchedulerTaskState,
  type SchedulerUninstallResult,
} from "./scheduler/types.js";

export type {
  SchedulerConfigResult,
  SchedulerDriftReport,
  SchedulerHealthOptions,
  SchedulerHealthReport,
  SchedulerOptions,
  SchedulerResult,
  SchedulerUninstallResult,
} from "./scheduler/types.js";
export { isSandboxedHome } from "./scheduler/shared.js";
export { schedulerHostOffsetMinutes } from "./scheduler/plan.js";
export { buildSchedulerUnits, cronToSystemdCalendar, cronToSystemdCalendarWithWarning } from "./scheduler/systemd.js";

const adapters = {
  [systemdAdapter.backend]: systemdAdapter,
  [cronAdapter.backend]: cronAdapter,
  [launchdAdapter.backend]: launchdAdapter,
  [windowsAdapter.backend]: windowsAdapter,
} satisfies Record<ActiveSchedulerBackend, SchedulerAdapter>;

const uninstallOrder: ActiveSchedulerBackend[] = ["systemd", "cron", "launchd", "windows-task"];

function getAdapter(backend: SchedulerBackend): SchedulerAdapter | undefined {
  return backend !== "none" && Object.hasOwn(adapters, backend) ? adapters[backend] : undefined;
}

function schedulerCandidates(context: SchedulerHostContext): SchedulerAdapter[] {
  const { opts, platform, allowHost } = context;
  const requested = opts?.backend ?? "auto";
  const candidates = requested === "auto" ? platformChain(platform) : requested === "none" ? [] : [requested];
  const injected = { systemd: opts?.systemctlExec, cron: opts?.crontabRead, launchd: opts?.launchctlExec, "windows-task": opts?.schtasksExec };
  return candidates.filter((backend) => allowHost || injected[backend]).map((backend) => adapters[backend]);
}

function schedulerContext(paths: EvolverPaths, opts?: SchedulerOptions): SchedulerHostContext {
  return { paths, opts: { ...opts, now: opts?.now ?? new Date(), nodeResolutionHome: paths.evolverHome }, platform: opts?.platform ?? process.platform, allowHost: allowHostScheduler(paths, opts) };
}

function readModelTasks(context: SchedulerHostContext) {
  const providers: Array<{ adapter: SchedulerAdapter; actual: SchedulerTaskState[] }> = [];
  const failures: string[] = [];
  for (const adapter of schedulerCandidates(context)) {
    try {
      adapter.probe(context);
      providers.push({ adapter, actual: adapter.inspectTasks(context) });
    } catch (error) {
      failures.push(`${adapter.backend}：${errMessage(error)}`);
    }
  }
  return { providers, failures };
}

function displaySchedule(backend: ActiveSchedulerBackend, value: string): string {
  if (backend !== "windows-task" && backend !== "launchd") return value.replaceAll("\n", ", ");
  return value.split("\n").map((slot) => {
    const [day, hour, minute] = slot.split(":");
    if (hour === undefined || minute === undefined) return slot;
    return `${day === "*" ? "每天" : "周" + "日一二三四五六"[Number(day)]} ${pad2(Number(hour))}:${pad2(Number(minute))}`;
  }).join("，");
}

function inspectModelScheduler(config: EvolverConfig, context: SchedulerHostContext): SchedulerDriftReport {
  const { providers, failures } = readModelTasks(context);
  const details: string[] = [];
  const warnings: string[] = [];
  const tasks: SchedulerDriftReport["tasks"] = [];
  const installed = providers.filter(({ actual }) => actual.length);
  // An installed backend is the authority for its own tasks. Do not report
  // missing duplicates on a second merely available backend.
  for (const { adapter, actual } of installed.length ? installed : providers.slice(0, 1)) {
    if (adapter.backend === "windows-task" || adapter.backend === "launchd") {
      let zone: string;
      try { zone = hostTimezone(context.opts); }
      catch (error) { zone = "未知"; warnings.push(`${adapter.backend}：${errMessage(error)}`); }
      details.push(`${adapter.backend} 按当前日期将 ${config.schedule.timezone} 换算为宿主时区 ${zone}。` +
        "常见的一小时夏令时切换当天，任务可能暂时偏差一小时。主机可用且默认每 6 小时的同步任务正常启用时，通常最多约 6 小时后校正。停机、停用、周期更长或刷新失败时不保证该时限。");
    }
    for (const kind of SCHEDULER_TASK_KINDS) {
      const enabled = expectedTaskEnabled(config, kind);
      const current = actual.filter((task) => task.kind === kind);
      let schedule: string | undefined;
      try { schedule = adapter.expectedSchedule(config, kind, context); }
      catch (error) {
        if (enabled || current.length) warnings.push(`${adapter.backend} ${kind}：${errMessage(error)}`);
      }
      for (const task of current.length ? current : [null]) {
        const scheduleDrift = Boolean(task && schedule !== undefined && task.schedule !== schedule);
        const actualEnabled = Boolean(task?.enabled && task.active !== false);
        const stateDrift = enabled !== actualEnabled || (task !== null && !enabled && (task.enabled || task.active === true));
        const drift = stateDrift || scheduleDrift || Boolean(task?.actionError) || current.length > 1 || (schedule === undefined && (enabled || current.length > 0));
        tasks.push({ kind, backend: adapter.backend, expected: { enabled, schedule: schedule ?? "无法确定" }, actual: task, drift, scheduleDrift });
        const expectedState = enabled ? "启用" : "停用";
        const actualState = task ? `${task.enabled ? "已启用" : "已停用"}${task.active === undefined ? "" : task.active ? "、活动" : "、非活动"}` : "未登记";
        const display = (value: string | null | undefined) => value ? displaySchedule(adapter.backend, value) : "触发时间未知";
        details.push(`${adapter.backend} ${task?.name ?? kind} 期望${expectedState} (${display(schedule)})，实际${actualState}${task ? ` (${display(task.schedule)})` : ""}${drift ? "，有漂移" : ""}`);
        if (task?.actionError) details.push(task.actionError);
      }
    }
  }
  if (!providers.length) details.push("没有可确认的系统调度后端", ...failures);
  else if (failures.length) details.push(...failures);
  return { available: providers.length > 0, refreshAttempted: false, refreshed: false, details, warnings, tasks };
}

export function refreshSchedulerOnDrift(config: EvolverConfig, paths: EvolverPaths, opts?: SchedulerHealthOptions): SchedulerDriftReport {
  if (!config.syncModel) return { available: false, refreshAttempted: false, refreshed: false, details: [], warnings: [], tasks: [] };
  const context = schedulerContext(paths, opts);
  const before = inspectModelScheduler(config, context);
  const drift = before.tasks.filter((task) => task.scheduleDrift);
  if (!drift.length) return before;
  const warnings: string[] = [];
  for (const backend of new Set(drift.map((task) => task.backend))) {
    const kinds = [...new Set(drift.filter((task) => task.backend === backend).map((task) => task.kind))];
    warnings.push(...installScheduler(config, paths, {
      ...context.opts, backend, refreshExisting: true, taskKinds: kinds, taskChanges: undefined, createEnabledTasks: false,
    }).warnings);
  }
  const after = inspectModelScheduler(config, context);
  const verified = drift.every((item) => after.tasks.some((task) => task.backend === item.backend && task.actual?.name === item.actual?.name && !task.scheduleDrift && !task.actual?.actionError && task.actual?.enabled === item.actual?.enabled && task.actual?.active === item.actual?.active));
  if (!verified && !warnings.length) warnings.push("刷新后未能确认已登记的触发计划和启停状态，仍可能存在调度漂移");
  return { ...after, refreshAttempted: true, refreshed: verified && !warnings.length,
    warnings: [...new Set([...before.warnings, ...warnings, ...after.warnings])],
    details: [verified && !warnings.length ? "已刷新并核对已有定时任务，未新增任务或更改启停状态" : "已有定时任务刷新未确认成功",
      ...drift.map(({ backend, actual, expected }) => `${backend} ${actual!.name} 原触发时间 ${displaySchedule(backend, actual!.schedule ?? "未知")}，当前应为 ${displaySchedule(backend, expected.schedule)}`), ...after.details] };
}

export function applySchedulerConfig(previous: EvolverConfig, next: EvolverConfig, paths: EvolverPaths, opts?: SchedulerOptions): SchedulerConfigResult {
  if (!next.syncModel) return { ok: true, skipped: true, warnings: [] };
  const taskChanges = Object.fromEntries(SCHEDULER_TASK_KINDS.flatMap((kind) => {
    const expected = expectedTaskEnabled(next, kind);
    return expectedTaskEnabled(previous, kind) === expected ? [] : [[kind, expected]];
  })) as Partial<Record<SchedulerTaskKind, boolean>>;
  const relevant = SCHEDULER_TASK_KINDS.filter((kind) => taskChanges[kind] !== undefined ||
    scheduleExpression(previous, kind) !== scheduleExpression(next, kind) || previous.schedule.timezone !== next.schedule.timezone ||
    (kind !== "sync" && Boolean(previous.syncModel?.push.enabled) !== next.syncModel!.push.enabled));
  if (!relevant.length) return { ok: true, warnings: [] };
  const context = schedulerContext(paths, opts);
  if (opts?.backend === "none" || (!context.allowHost && schedulerCandidates(context).length === 0)) {
    return { ok: true, skipped: true, warnings: [] };
  }
  const { providers, failures } = readModelTasks(context);
  if (!providers.length) return { ok: false, warnings: failures.length ? failures : ["没有可用的系统调度后端"] };
  const warnings: string[] = [];
  const enabling = relevant.filter((kind) => taskChanges[kind] === true);
  const installed = providers.filter(({ actual }) => actual.length);
  const target = installed[0] ?? providers.find(({ adapter }) => {
    try { for (const kind of enabling) adapter.expectedSchedule(next, kind, context); return true; }
    catch (error) { warnings.push(`${adapter.backend}：${errMessage(error)}`); return false; }
  });
  if (!target) return { ok: false, warnings };
  if (installed.length > 1 && Object.keys(taskChanges).length) {
    return { ok: false, warnings: ["发现多个调度后端已登记任务，无法安全切换任务组。请先核对 doctor 的调度报告。"] };
  }
  try {
    const selected = installed.length ? installed : [target];
    for (const { adapter, actual } of selected) {
      const kinds = relevant.filter((kind) => actual.some((task) => task.kind === kind) || (adapter === target.adapter && enabling.includes(kind)));
      if (!kinds.length) continue;
      const cliEntryPath = opts?.cliEntryPath ?? path.resolve(import.meta.dirname, "..", "cli.js");
      adapter.install(next, paths, cliEntryPath, resolveStandaloneNode(paths.evolverHome), { ...context.opts, backend: adapter.backend, refreshExisting: true,
        taskKinds: kinds, taskChanges, createEnabledTasks: adapter === target.adapter }, warnings);
    }
  } catch (error) {
    return { ok: false, warnings: [...warnings, `未能应用调度配置：${errMessage(error)}`] };
  }
  return { ok: true, warnings };
}

export function installScheduler(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: SchedulerOptions
): SchedulerResult {
  if (config.syncModel) opts = { ...opts, now: opts?.now ?? new Date(), nodeResolutionHome: paths.evolverHome };
  const platform = opts?.platform ?? process.platform;
  const cliEntryPath =
    opts?.cliEntryPath ?? path.resolve(import.meta.dirname, "..", "cli.js");
  const warnings: string[] = [];
  const requested = opts?.backend ?? "auto";

  if (requested === "none") {
    return { backend: "none", filesWritten: [], cronLines: [], warnings };
  }

  // Resolve before backend fallback so a missing Node fails without writing any schedule.
  const nodeExecPath = resolveStandaloneNode(paths.evolverHome);
  const native = platformChain(platform);
  const chain: SchedulerBackend[] =
    requested === "auto" ? native : [requested, ...native.filter((b) => b !== requested)];

  if (opts?.refreshExisting) {
    const result: SchedulerResult = { backend: "none", filesWritten: [], cronLines: [], warnings };
    const injected = { systemd: opts.systemctlExec, cron: opts.crontabRead && opts.crontabWrite,
      launchd: opts.launchctlExec, "windows-task": opts.schtasksExec };
    const hostAllowed = allowHostScheduler(paths, opts);
    for (const backend of requested === "auto" ? native : [requested]) {
      if (!hostAllowed && !injected[backend]) continue;
      try {
        const updated = adapters[backend].install(config, paths, cliEntryPath, nodeExecPath, opts, warnings);
        if (updated.filesWritten.length || updated.cronLines.length || updated.tasks?.length) {
          if (result.backend === "none") result.backend = backend;
          result.filesWritten.push(...updated.filesWritten);
          result.cronLines.push(...updated.cronLines);
          if (updated.tasks) (result.tasks ??= []).push(...updated.tasks);
        }
      } catch (error) {
        warnings.push(`未能刷新已有的 ${backend} 定时任务，已保留原条目或尝试回滚。详情：${errMessage(error)}`);
      }
    }
    return result;
  }

  for (const backend of chain) {
    try {
      if (backend === "none") return { backend: "none", filesWritten: [], cronLines: [], warnings };
      const adapter = getAdapter(backend);
      if (adapter) return adapter.install(config, paths, cliEntryPath, nodeExecPath, opts, warnings);
    } catch (err) {
      warnings.push(`${backend} scheduler install failed: ${errMessage(err)}`);
      // fall through to the next backend in the chain
    }
  }

  warnings.push(
    "No OS scheduler backend available; periodic sync is disabled. " +
      "Session-start hooks and manual 'agent-evolver sync' still work."
  );
  return { backend: "none", filesWritten: [], cronLines: [], warnings };
}

export function uninstallScheduler(
  paths: EvolverPaths,
  opts?: SchedulerOptions
): SchedulerUninstallResult {
  const platform = opts?.platform ?? process.platform;
  const requested = opts?.backend ?? "auto";
  const native = new Set(platformChain(platform));
  const includes = (backend: ActiveSchedulerBackend) =>
    requested === backend || (requested === "auto" && native.has(backend));
  const allowHost = allowHostScheduler(paths, opts);
  const result: SchedulerUninstallResult = {
    removedUnitFiles: [],
    cronCleaned: false,
    removedPlistFiles: [],
    removedTasks: [],
  };
  const context = { paths, opts, platform, allowHost };
  for (const backend of uninstallOrder) {
    if (includes(backend)) adapters[backend].uninstall(context, result);
  }
  return result;
}

/**
 * Inspect the scheduler artifacts/entries for the current platform and report
 * whether periodic automation is actually in place. Never throws: missing
 * tools or unreadable state degrade into `details` entries.
 */
export function checkSchedulerHealth(
  config: EvolverConfig,
  opts?: SchedulerHealthOptions
): SchedulerHealthReport {
  const paths = opts?.paths ?? resolvePaths();
  if (config.syncModel) {
    const report = inspectModelScheduler(config, schedulerContext(paths, opts));
    return { ok: report.available && report.tasks.length > 0 && !report.tasks.some((task) => task.drift),
      backend: report.tasks.find((task) => task.actual)?.backend ?? "none", details: [...report.details, ...report.warnings],
      invalidAction: report.tasks.some(({ actual }) => Boolean(actual?.actionError)),
      available: report.available, platform: opts?.platform ?? process.platform,
      ...(!report.available ? { unavailableReason: report.details.join("；") } : {}) };
  }
  const platform = opts?.platform ?? process.platform;
  const allowHost = allowHostScheduler(paths, opts);
  const details: string[] = [];
  const context = { paths, opts, platform, allowHost };
  const requested = opts?.backend ?? "auto";
  const backends = requested === "auto" ? platformChain(platform) : [requested];
  let installed: SchedulerHealthReport | undefined;
  let installedAvailable = false;
  let available = false;
  const failures: string[] = [];
  for (const backend of backends) {
    if (backend === "none") continue;
    const adapter = getAdapter(backend);
    if (!adapter) continue;
    let report: SchedulerHealthReport | null = null;
    try {
      report = adapter.inspect(config, context, details);
    } catch (err) {
      details.push(`scheduler inspection error: ${errMessage(err)}`);
    }
    let usable = false;
    try {
      // For systemd is-enabled can work from disk even without a reachable user bus.
      if (!report?.ok || backend === "systemd") adapter.probe(context);
      usable = true;
      available = true;
    } catch (err) {
      failures.push(backend + "：" + errMessage(err).split(/\r?\n/).slice(-2).join(" ").slice(0, 280));
    }
    if (report && (!installed || (!installedAvailable && usable))) {
      installed = report;
      installedAvailable = usable;
    }
    if (installedAvailable) break;
  }

  if (!installed) details.push(available ? "定时后端可用，但没有安装 Agent Evolver 定时任务" : "本机没有可用的定时后端");
  if (!available) details.push(...failures);
  return {
    ok: Boolean(installed?.ok && installedAvailable), backend: installed?.backend ?? "none", details, available, platform,
    invalidAction: installed?.invalidAction,
    ...(!available ? { unavailableReason: failures.join("；") || "没有可用的系统定时后端" } : {}),
  };
}
