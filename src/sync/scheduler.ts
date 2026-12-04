import path from "node:path";
import { resolvePaths, type EvolverPaths } from "../paths.js";
import { resolveStandaloneNode } from "../utils/standalone-node.mjs";
import type { EvolverConfig, SchedulerBackend } from "../types.js";
import { cronAdapter } from "./scheduler/cron.js";
import { launchdAdapter } from "./scheduler/launchd.js";
import { allowHostScheduler, errMessage, platformChain } from "./scheduler/shared.js";
import { systemdAdapter } from "./scheduler/systemd.js";
import { windowsAdapter } from "./scheduler/windows.js";
import type {
  ActiveSchedulerBackend,
  SchedulerAdapter,
  SchedulerHealthOptions,
  SchedulerHealthReport,
  SchedulerOptions,
  SchedulerResult,
  SchedulerUninstallResult,
} from "./scheduler/types.js";

export type {
  SchedulerHealthOptions,
  SchedulerHealthReport,
  SchedulerOptions,
  SchedulerResult,
  SchedulerUninstallResult,
} from "./scheduler/types.js";
export { isSandboxedHome } from "./scheduler/shared.js";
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

export function installScheduler(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: SchedulerOptions
): SchedulerResult {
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
    ...(!available ? { unavailableReason: failures.join("；") || "没有可用的系统定时后端" } : {}),
  };
}
