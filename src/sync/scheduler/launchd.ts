import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { EvolverPaths } from "../../paths.js";
import type { EvolverConfig } from "../../types.js";
import { ensureDir, writeFileAtomic } from "../../utils/fs.js";
import { DEFAULT_EXEC_TIMEOUT_MS, SCHEDULER_TRIGGER, errMessage, requireExecutor, restoreSchedulerFile, schedulerRollback, snapshotSchedulerFiles, xmlEscape } from "./shared.js";
import type { SchedulerAdapter, SchedulerOptions, SchedulerResult } from "./types.js";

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
  nodeExecPath: string,  scheduleXml: string
): string {
  const programArgs = [nodeExecPath, cliEntryPath, ...args, ...SCHEDULER_TRIGGER]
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
  const specs = refresh ? all.filter(({ label }) => fs.existsSync(path.join(dir, label + ".plist"))) : all;
  if (!specs.length) {
    if (refresh && all.some(({ label }) => launchJobLoaded(launchctl, label))) {
      throw new Error("找不到已加载的 launchd 定时任务 plist，未更新");
    }
    return { backend: "launchd", filesWritten: [], cronLines: [], warnings };
  }
  if (refresh && all.some(({ label }) => !specs.some((spec) => spec.label === label) && launchJobLoaded(launchctl, label))) {
    throw new Error("找不到已加载的 launchd 定时任务 plist，未更新");
  }
  ensureDir(dir);

  const filesWritten = specs.map(({ label }) => path.join(dir, label + ".plist"));
  const before = snapshotSchedulerFiles(filesWritten);
  const domain = "gui/" + (process.getuid?.() ?? 0);
  const isDisabled = (overrides: string, label: string) =>
    [...overrides.matchAll(/"([^"]+)"\s*=>\s*(true|false|disabled|enabled)\b/g)]
      .some((match) => match[1] === label && /^(true|disabled)$/.test(match[2]!));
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
      const schedule = launchdScheduleXml(spec.cron, spec.fallbackInterval, spec.label);
      if (refresh && schedule.warning) throw new Error(schedule.warning);
      if (schedule.warning) localWarnings.push(schedule.warning);
      const original = states[i]!;
      changed.push(i);
      if (original.loaded) launchctl(["unload", file]);
      writeFileAtomic(file, buildLaunchdPlist(spec.label, spec.args, config, paths, cliEntryPath, nodeExecPath, schedule.xml));
      if (!refresh || original.loaded) {
        attemptedLoad.add(i);
        launchctl(["load", ...(original.disabled ? ["-w"] : []), file]);
        if (refresh && original.disabled) launchctl(["disable", domain + "/" + spec.label]);
      }
      if (refresh && (launchJobLoaded(launchctl, spec.label) !== original.loaded ||
        isDisabled(launchctl(["print-disabled", domain]), spec.label) !== original.disabled)) {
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
        if (original.loaded) attempt(() => {
          if (!launchJobLoaded(launchctl, label)) launchctl(["load", ...(original.disabled ? ["-w"] : []), file]);
        });
        if (original.disabled && attemptedLoad.has(i)) attempt(() => launchctl(["disable", domain + "/" + label]));
      }
    });
  }

  warnings.push(...localWarnings);
  return { backend: "launchd", filesWritten, cronLines: [], warnings };
}

export const launchdAdapter = {
  backend: "launchd",
  install: installLaunchd,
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
