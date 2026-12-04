import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { EvolverPaths } from "../../paths.js";
import type { EvolverConfig } from "../../types.js";
import { ensureDir, writeFileAtomic } from "../../utils/fs.js";
import { DEFAULT_EXEC_TIMEOUT_MS, SCHEDULER_TRIGGER, errMessage, requireExecutor, restoreSchedulerFile, schedulerRollback, snapshotSchedulerFiles, xmlEscape } from "./shared.js";
import { calendarSlotKeys, hostSchedulePlans, selectedTask } from "./plan.js";
import { SCHEDULER_TASK_KINDS, type SchedulerAdapter, type SchedulerOptions, type SchedulerResult } from "./types.js";

const LAUNCHD_LABELS = [
  "com.agent-evolver.sync",
  "com.agent-evolver.evolve-daily",
  "com.agent-evolver.evolve-weekly",
] as const;

function defaultLaunchctl(args: string[]): string {
  return execFileSync("launchctl", args, {
    windowsHide: true,
    encoding: "utf8",
    timeout: DEFAULT_EXEC_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function launchAgentsDir(paths: EvolverPaths, opts?: SchedulerOptions): string {
  return opts?.launchAgentsDir ?? path.join(paths.homeDir, "Library", "LaunchAgents");
}

interface LaunchdSchedule {
  xml: string;
  warning?: string;
}

function launchdModelXml(slots: string[]): string {
  const getDict = (slot: string) => {
    const [day, hour, minute] = slot.split(":");
    return `<dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer>${day === "*" ? "" : `<key>Weekday</key><integer>${day}</integer>`}</dict>`;
  };
  return `  <key>StartCalendarInterval</key>\n  ${slots.length === 1 ? getDict(slots[0]!) : `<array>${slots.map(getDict).join("\n")}</array>`}`;
}

function readLaunchdCalendar(plist: string): string | null {
  if (/<key>\s*StartInterval\s*<\/key>/.test(plist)) return null;
  const list = /<key>\s*StartCalendarInterval\s*<\/key>\s*(?:<array>([\s\S]*?)<\/array>|(<dict>[\s\S]*?<\/dict>))/i.exec(plist);
  if (!list) return null;
  const slots: string[] = [];
  for (const [dict] of (list[1] ?? list[2] ?? "").matchAll(/<dict>[\s\S]*?<\/dict>/gi)) {
    const entries = [...dict.matchAll(/<key>\s*(\w+)\s*<\/key>\s*<integer>\s*(\d+)\s*<\/integer>/gi)];
    if (entries.length !== [...dict.matchAll(/<key>/gi)].length || entries.some((entry) => !["Hour", "Minute", "Weekday"].includes(entry[1]!))) return null;
    const values = new Map(entries.map((entry) => [entry[1]!, Number(entry[2])]));
    if (entries.length !== values.size || !values.has("Hour") || !values.has("Minute")) return null;
    slots.push(`${values.has("Weekday") ? values.get("Weekday")! % 7 : "*"}:${values.get("Hour")}:${values.get("Minute")}`);
  }
  return slots.sort().join("\n") || null;
}

const isDisabled = (overrides: string, label: string) =>
  [...overrides.matchAll(/"([^"]+)"\s*=>\s*(true|false|disabled|enabled)\b/g)]
    .some((match) => match[1] === label && /^(true|disabled)$/.test(match[2]!));
const launchdDomain = () => "gui/" + (process.getuid?.() ?? 0);

/** Map a cron expression onto StartInterval / StartCalendarInterval XML. */
function launchdScheduleXml(
  cronExpr: string,
  fallbackIntervalSeconds: number,
  label: string
): LaunchdSchedule {
  const fallback = (reason: string): LaunchdSchedule => ({
    xml: `  <key>StartInterval</key>\n  <integer>${fallbackIntervalSeconds}</integer>`,
    warning: `${label}: unrecognized cron expression "${cronExpr}" (${reason}); using StartInterval=${fallbackIntervalSeconds}s`,
  });
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return fallback("expected 5 fields");
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];

  const hourStep = /^\*\/(\d+)$/.exec(hour);
  if (hourStep && /^\d+$/.test(min) && dom === "*" && mon === "*" && dow === "*") {
    const n = Number(hourStep[1]);
    const m = Number(min);
    if (n >= 1 && m >= 0 && m <= 59) {
      return { xml: `  <key>StartInterval</key>\n  <integer>${n * 3600}</integer>` };
    }
    return fallback("invalid interval values");
  }

  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*") {
    const m = Number(min);
    const h = Number(hour);
    if (m > 59 || h > 23) return fallback("minute/hour out of range");
    const entries = [
      `    <key>Hour</key>\n    <integer>${h}</integer>`,
      `    <key>Minute</key>\n    <integer>${m}</integer>`,
    ];
    if (dow !== "*") {
      if (!/^\d+$/.test(dow)) return fallback("unsupported day-of-week syntax");
      const d = Number(dow);
      if (d > 7) return fallback("day-of-week out of range");
      entries.push(`    <key>Weekday</key>\n    <integer>${d % 7}</integer>`);
    }
    return {
      xml: `  <key>StartCalendarInterval</key>\n  <dict>\n${entries.join("\n")}\n  </dict>`,
    };
  }
  return fallback("unsupported field syntax");
}

function buildLaunchdPlist(
  label: string,
  args: string[],
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  nodeExecPath: string,
  scheduleXml: string
): string {
  const launcher = config.syncModel && args[0] === "sync" ? [path.join(import.meta.dirname, "launchd-sync-entry.js"), nodeExecPath] : [];
  const programArgs = [nodeExecPath, ...launcher, cliEntryPath, ...args, ...SCHEDULER_TRIGGER]
    .map((a) => `    <string>${xmlEscape(a)}</string>`)
    .join("\n");
  const envEntries = [
    ["TZ", config.schedule.timezone],
    ["AGENT_EVOLVER_HOME", paths.evolverHome],
    ["AGENT_EVOLVER_TEST_HOME", paths.homeDir],
  ]
    .map(([k, v]) => `    <key>${xmlEscape(k!)}</key>\n    <string>${xmlEscape(v!)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries}
  </dict>
  <key>RunAtLoad</key>
  <false/>
${scheduleXml}
</dict>
</plist>
`;
}

function launchJobLoaded(execute: (args: string[]) => string, label: string): boolean {
  try { return execute(["list", label]).trim().length > 0; }
  catch (error) {
    const { stderr, status } = error as { stderr?: Buffer | string; status?: number };
    if (status === 113 || /could not find service|no such process|not loaded/i.test(stderr?.toString() ?? errMessage(error))) {
      return false;
    }
    throw error;
  }
}

function installLaunchd(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  nodeExecPath: string,  opts: SchedulerOptions | undefined,
  warnings: string[]
): SchedulerResult {
  const launchctl = requireExecutor(opts?.launchctlExec, defaultLaunchctl, paths, opts, "launchctl");
  const dir = launchAgentsDir(paths, opts);
  const refresh = opts?.refreshExisting === true;

  const all = [
    { label: LAUNCHD_LABELS[0]!, args: ["sync", "--quiet"], cron: config.schedule.syncCron, fallbackInterval: 6 * 3600 },
    { label: LAUNCHD_LABELS[1]!, args: ["evolve", "--mode", "daily"], cron: config.schedule.dailyEvolveCron, fallbackInterval: 24 * 3600 },
    { label: LAUNCHD_LABELS[2]!, args: ["evolve", "--mode", "weekly"], cron: config.schedule.weeklyEvolveCron, fallbackInterval: 7 * 24 * 3600 },
  ];
  const specs = all.map((spec, i) => ({ ...spec, kind: SCHEDULER_TASK_KINDS[i]! }))
    .filter(({ label, kind }) => selectedTask(config, kind, fs.existsSync(path.join(dir, label + ".plist")), opts));
  if (!specs.length) {
    if (refresh && all.some(({ label }) => !fs.existsSync(path.join(dir, label + ".plist")) && launchJobLoaded(launchctl, label))) {
      throw new Error("找不到已加载的 launchd 定时任务 plist，未更新");
    }
    return { backend: "launchd", filesWritten: [], cronLines: [], warnings };
  }
  if (refresh && all.some(({ label }) => !fs.existsSync(path.join(dir, label + ".plist")) && launchJobLoaded(launchctl, label))) {
    throw new Error("找不到已加载的 launchd 定时任务 plist，未更新");
  }
  ensureDir(dir);

  const filesWritten = specs.map(({ label }) => path.join(dir, label + ".plist"));
  const before = snapshotSchedulerFiles(filesWritten);
  const domain = launchdDomain();
  const overrides = launchctl(["print-disabled", domain]);
  const states = specs.map(({ label }, i) => {
    const disabled = isDisabled(overrides, label);
    const loaded = launchJobLoaded(launchctl, label);
    if (loaded && before.get(filesWritten[i]!) === undefined) {
      throw new Error("Cannot restore loaded launchd job without its plist: " + label);
    }
    return { disabled, loaded };
  });
  const changed: number[] = [];
  const attemptedLoad = new Set<number>();
  const localWarnings: string[] = [];
  try {
    for (const [i, spec] of specs.entries()) {
      const file = filesWritten[i]!;
      const schedule: LaunchdSchedule = config.syncModel
        ? { xml: launchdModelXml(calendarSlotKeys(hostSchedulePlans(config, spec.kind, opts))) }
        : launchdScheduleXml(spec.cron, spec.fallbackInterval, spec.label);
      if (refresh && schedule.warning) throw new Error(schedule.warning);
      if (schedule.warning) localWarnings.push(schedule.warning);
      const original = states[i]!;
      const desired = opts?.taskChanges?.[spec.kind];
      if (config.syncModel && refresh && spec.kind === "sync" && original.loaded && !opts?.launchctlExec &&
          process.platform === "darwin" && process.argv.includes("sync") && process.argv.includes("scheduler") &&
          process.env.AGENT_EVOLVER_LAUNCHD_SYNC_ISOLATED !== "1") {
        throw new Error("当前旧版 launchd 同步进程不能安全重载自身，已保留现有任务。请由安装器或 doctor 刷新已有任务。");
      }
      if (config.syncModel && refresh && desired === undefined && original.loaded && original.disabled) {
        throw new Error("无法在不临时启用任务的情况下刷新已加载但停用的 launchd 任务：" + spec.label);
      }
      changed.push(i);
      if (original.loaded) launchctl(["unload", file]);
      writeFileAtomic(file, buildLaunchdPlist(spec.label, spec.args, config, paths, cliEntryPath, nodeExecPath, schedule.xml));
      if (desired !== undefined && desired === original.disabled) {
        launchctl([desired ? "enable" : "disable", domain + "/" + spec.label]);
      }
      if (!refresh || (desired ?? original.loaded)) {
        attemptedLoad.add(i);
        launchctl(["load", ...(desired === undefined && original.disabled ? ["-w"] : []), file]);
        if (refresh && desired === undefined && original.disabled) launchctl(["disable", domain + "/" + spec.label]);
      }
      if (refresh && (launchJobLoaded(launchctl, spec.label) !== (desired ?? original.loaded) ||
        isDisabled(launchctl(["print-disabled", domain]), spec.label) !== (desired === undefined ? original.disabled : !desired))) {
        throw new Error("未能保留 launchd 定时任务的启停状态：" + spec.label);
      }
    }
  } catch (err) {
    schedulerRollback("launchctl load failed", err, (attempt) => {
      for (const i of changed.reverse()) {
        const file = filesWritten[i]!;
        const { label } = specs[i]!;
        const original = states[i]!;
        if (attemptedLoad.has(i)) attempt(() => {
          if (launchJobLoaded(launchctl, label)) launchctl(["unload", file]);
        });
        attempt(() => restoreSchedulerFile(file, before.get(file)));
        if (opts?.taskChanges?.[specs[i]!.kind] !== undefined) attempt(() => {
          if (isDisabled(launchctl(["print-disabled", domain]), label) && !original.disabled) launchctl(["enable", domain + "/" + label]);
        });
        if (original.loaded) attempt(() => {
          if (!launchJobLoaded(launchctl, label)) launchctl(["load", ...(original.disabled ? ["-w"] : []), file]);
        });
        if (original.disabled && (attemptedLoad.has(i) || opts?.taskChanges?.[specs[i]!.kind] !== undefined)) attempt(() => launchctl(["disable", domain + "/" + label]));
      }
    });
  }

  warnings.push(...localWarnings);
  return { backend: "launchd", filesWritten, cronLines: [], warnings };
}

export const launchdAdapter = {
  backend: "launchd",
  install: installLaunchd,
  expectedSchedule(config, kind, { opts }) { return calendarSlotKeys(hostSchedulePlans(config, kind, opts)).join("\n"); },
  inspectTasks({ paths, opts }) {
    const launchctl = requireExecutor(opts?.launchctlExec, defaultLaunchctl, paths, opts, "launchctl");
    const dir = launchAgentsDir(paths, opts);
    const overrides = launchctl(["print-disabled", launchdDomain()]);
    return SCHEDULER_TASK_KINDS.flatMap((kind, i) => {
      const name = LAUNCHD_LABELS[i]!;
      const file = path.join(dir, name + ".plist");
      const active = launchJobLoaded(launchctl, name);
      if (!fs.existsSync(file) && !active) return [];
      return [{ kind, name, active, enabled: !isDisabled(overrides, name), schedule: fs.existsSync(file) ? readLaunchdCalendar(fs.readFileSync(file, "utf8")) : null }];
    });
  },
  probe({ paths, opts }) {
    requireExecutor(opts?.launchctlExec, defaultLaunchctl, paths, opts, "launchctl")(["list"]);
  },
  uninstall({ paths, opts, allowHost }, { removedPlistFiles }) {
    const launchctl = opts?.launchctlExec ?? (allowHost ? defaultLaunchctl : undefined);
    const agentsDir = launchAgentsDir(paths, opts);
    for (const label of LAUNCHD_LABELS) {
      const f = path.join(agentsDir, `${label}.plist`);
      if (!fs.existsSync(f)) {
        try {
          if (launchctl && launchJobLoaded(launchctl, label)) {
            launchctl(["bootout", "gui/" + (process.getuid?.() ?? 0) + "/" + label]);
          }
        } catch { /* The job is absent or its state could not be confirmed. */ }
        continue;
      }
      try {
        launchctl?.(["unload", "-w", f]);
      } catch {
        // best-effort: still remove the file
      }
      try {
        fs.rmSync(f, { force: true });
        removedPlistFiles.push(f);
      } catch {
        // best-effort
      }
    }
  },
  inspect(_config, { paths, opts, allowHost }, details) {
    const dir = launchAgentsDir(paths, opts);
    const expected = LAUNCHD_LABELS.map((l) => path.join(dir, `${l}.plist`));
    const present = expected.filter((f) => fs.existsSync(f));
    if (present.length === 0) return null;
    details.push(`launchd plists: ${present.length}/${expected.length} files in ${dir}`);
    const launchctl = opts?.launchctlExec ?? (allowHost ? defaultLaunchctl : undefined);
    if (!launchctl) {
      details.push("launchctl probe skipped in sandboxed home");
      return { ok: false, backend: "launchd", details };
    }
    let loadedCount = 0;
    for (const label of LAUNCHD_LABELS) {
      try {
        launchctl(["list", label]);
        loadedCount++;
        details.push(`${label}: loaded`);
      } catch {
        details.push(`${label}: not loaded (or launchctl unavailable)`);
      }
    }
    return {
      ok: present.length === expected.length && loadedCount === LAUNCHD_LABELS.length,
      backend: "launchd",
      details,
    };
  },
} satisfies SchedulerAdapter;
