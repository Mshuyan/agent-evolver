import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStandaloneNode } from "../../utils/standalone-node.mjs";
import type { EvolverPaths } from "../../paths.js";
import type { EvolverConfig } from "../../types.js";
import { ensureDir, writeFileAtomic } from "../../utils/fs.js";
import { toPosixSlashes } from "../../utils/platform.js";
import { DEFAULT_EXEC_TIMEOUT_MS, DOW_NAMES, SCHEDULER_TRIGGER, allowHostScheduler, errMessage, isValidIanaTimeZone, pad2, requireExecutor, restoreSchedulerFile, schedulerRollback, snapshotSchedulerFiles } from "./shared.js";
import { nativeScheduleExpressions, scheduleTimezone, selectedTask } from "./plan.js";
import { SCHEDULER_TASK_KINDS, type SchedulerAdapter, type SchedulerOptions, type SchedulerResult, type SchedulerTaskKind } from "./types.js";

const UNIT_NAMES = [
  "agent-evolver-sync",
  "agent-evolver-daily",
  "agent-evolver-weekly",
] as const;

interface SystemdRuntimeProbe {
  platform: NodeJS.Platform;
  uid: number | undefined;
  stat(file: string): Pick<fs.Stats, "uid" | "isDirectory" | "isSocket">;
}

/** Paseo daemons may not inherit the user's login-session environment. */
export function systemdUserEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  { platform, uid, stat }: SystemdRuntimeProbe = { platform: process.platform, uid: process.getuid?.(), stat: fs.lstatSync },
): NodeJS.ProcessEnv {
  if (platform !== "linux" || uid === undefined || !Number.isSafeInteger(uid) || uid < 0 || env.XDG_RUNTIME_DIR !== undefined) {
    return env;
  }
  const runtime = "/run/user/" + uid;
  const bus = runtime + "/bus";
  try {
    const dir = stat(runtime);
    if (!dir.isDirectory() || dir.uid !== uid || !stat(bus).isSocket()) return env;
  } catch { return env; }
  return {
    ...env,
    XDG_RUNTIME_DIR: runtime,
    ...(env.DBUS_SESSION_BUS_ADDRESS === undefined ? { DBUS_SESSION_BUS_ADDRESS: "unix:path=" + bus } : {}),
  };
}

function defaultSystemctl(args: string[]): string {
  return execFileSync("systemctl", ["--user", ...args], {
    windowsHide: true,
    encoding: "utf8",
    timeout: DEFAULT_EXEC_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
    env: systemdUserEnvironment(),
  });
}

function defaultLoginctl(args: string[]): string {
  return execFileSync("loginctl", args, {
    encoding: "utf8", timeout: DEFAULT_EXEC_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"], env: systemdUserEnvironment(),
  });
}

function readLinger(paths: EvolverPaths, opts?: SchedulerOptions, enable = false, warnings?: string[]): string | null {
  if ((opts?.platform ?? process.platform) !== "linux") return null;
  const loginctl = opts?.loginctlExec ??
    (process.platform === "linux" && !opts?.systemctlExec && allowHostScheduler(paths, opts) ? defaultLoginctl : undefined);
  if (!loginctl) return null;
  let user = opts?.loginctlUser;
  let state = "无法确认";
  try {
    user ??= os.userInfo().username;
    if (!/^[a-zA-Z0-9_.][a-zA-Z0-9_.$@\\-]*$/.test(user)) throw new Error("无法验证当前用户名");
    const raw = loginctl(["show-user", user, "-p", "Linger"]).trim();
    if (raw === "Linger=yes") return "已开启";
    if (raw === "Linger=no") {
      state = "未开启";
      if (enable) {
        loginctl(["enable-linger", user]);
        return "已开启";
      }
    }
  } catch { /* Installation is already complete. Linger is optional. */ }
  if (enable) {
    const safeUser = user && /^[a-zA-Z0-9_.][a-zA-Z0-9_.-]*$/.test(user) ? user : "<用户名>";
    const effect = state === "未开启" ? "未开启 linger，定时任务只在你登录期间运行" : "未确认已开启 linger，定时任务可能只在你登录期间运行";
    warnings?.push(effect + "；可执行 sudo loginctl enable-linger " + safeUser + " 开启。");
  }
  return state;
}

/** Convert a minute/hour cron field to its systemd calendar component. */
function convertClockField(field: string, max: number): string | null {
  if (field === "*") return "*";
  const step = /^\*\/(\d+)$/.exec(field);
  if (step) {
    const n = Number(step[1]);
    return n >= 1 && n <= max ? `00/${n}` : null;
  }
  const out: string[] = [];
  for (const part of field.split(",")) {
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a > b || a < 0 || b > max) return null;
      out.push(`${pad2(a)}..${pad2(b)}`);
    } else if (/^\d+$/.test(part)) {
      const v = Number(part);
      if (v < 0 || v > max) return null;
      out.push(pad2(v));
    } else {
      return null;
    }
  }
  return out.join(",");
}

/** Convert a day-of-month / month field (1-based) to systemd syntax. */
function convertDateField(field: string, min: number, max: number): string | null {
  if (field === "*") return "*";
  const step = /^\*\/(\d+)$/.exec(field);
  if (step) {
    const n = Number(step[1]);
    return n >= 1 && n <= max ? `${pad2(min)}/${n}` : null;
  }
  const out: string[] = [];
  for (const part of field.split(",")) {
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a > b || a < min || b > max) return null;
      out.push(`${pad2(a)}..${pad2(b)}`);
    } else if (/^\d+$/.test(part)) {
      const v = Number(part);
      if (v < min || v > max) return null;
      out.push(pad2(v));
    } else {
      return null;
    }
  }
  return out.join(",");
}

/** Convert a day-of-week field: 0/7 -> Sun .. 6 -> Sat, plus names/lists/ranges. */
function convertDowField(field: string): string | null {
  if (field === "*") return "*";
  const token = (t: string): string | null => {
    if (/^\d+$/.test(t)) {
      const v = Number(t);
      return v >= 0 && v <= 7 ? DOW_NAMES[v % 7]! : null;
    }
    const idx = DOW_NAMES.findIndex((n) => n.toLowerCase() === t.toLowerCase());
    return idx === -1 ? null : DOW_NAMES[idx]!;
  };
  const out: string[] = [];
  for (const part of field.split(",")) {
    const range = /^([^-]+)-([^-]+)$/.exec(part);
    if (range) {
      const a = token(range[1]!);
      const b = token(range[2]!);
      if (!a || !b) return null;
      out.push(`${a}..${b}`);
    } else {
      const single = token(part);
      if (!single) return null;
      out.push(single);
    }
  }
  return out.join(",");
}

interface CalendarConversion {
  calendar: string;
  warning?: string;
}

function convertCronToCalendar(cronExpr: string, fallback: string): CalendarConversion {
  const unrecognized = (reason: string): CalendarConversion => ({
    calendar: fallback,
    warning: `Unrecognized cron expression "${cronExpr}" (${reason}); using fallback calendar "${fallback}"`,
  });
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return unrecognized("expected 5 fields");
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];

  const minC = convertClockField(min, 59);
  const hourC = convertClockField(hour, 23);
  const domC = convertDateField(dom, 1, 31);
  const monC = convertDateField(mon, 1, 12);
  const dowC = convertDowField(dow);
  if (!minC || !hourC || !domC || !monC || !dowC) {
    return unrecognized("unsupported field syntax");
  }
  if (dom !== "*" && dow !== "*") {
    // cron ORs day-of-month with day-of-week; systemd ANDs them. Refuse to
    // silently change the schedule semantics.
    return unrecognized("day-of-month AND day-of-week both restricted (cron OR semantics not representable)");
  }
  const dowPrefix = dowC === "*" ? "" : `${dowC} `;
  return { calendar: `${dowPrefix}*-${monC}-${domC} ${hourC}:${minC}:00` };
}

// Convert a 5-field cron expression to a systemd OnCalendar value.
// Preserves minute offsets ("15 */6 * * *" -> "*-*-* 00/6:15:00") and weekday
// fields ("0 4 * * 0" -> "Sun *-*-* 04:00:00"). Unrecognized expressions fall
// back to `fallback`; use cronToSystemdCalendarWithWarning to surface an
// explicit warning instead of silently ignoring the problem.
export function cronToSystemdCalendar(cronExpr: string, fallback: string): string {
  return convertCronToCalendar(cronExpr, fallback).calendar;
}

export function cronToSystemdCalendarWithWarning(
  cronExpr: string,
  fallback: string
): CalendarConversion {
  return convertCronToCalendar(cronExpr, fallback);
}

export function buildSchedulerUnits(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  warnings?: string[],
  nodeExecPath = resolveStandaloneNode(paths.evolverHome),
  opts?: SchedulerOptions,
): Array<{ name: string; service: string; timer: string }> {
  const tz = config.syncModel ? scheduleTimezone(config) : config.schedule.timezone;
  const tzValid = isValidIanaTimeZone(tz);
  if (!tzValid) {
    warnings?.push(
      `Invalid schedule.timezone "${tz}"; OnCalendar timezone suffix omitted (Environment=TZ kept as-is)`
    );
  }
  const tzSuffix = tzValid ? ` ${tz}` : "";

  const envPath = [...new Set([
    path.posix.dirname(toPosixSlashes(nodeExecPath)),
    path.posix.join(toPosixSlashes(paths.homeDir), ".local/bin"),
    "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin",
  ])].join(":");
  const envLines = [
    `Environment="PATH=${envPath}"`,
    `Environment="TZ=${tz}"`,
    `Environment="AGENT_EVOLVER_HOME=${paths.evolverHome}"`,
    `Environment="AGENT_EVOLVER_TEST_HOME=${paths.homeDir}"`,
  ].join("\n");

  const makeUnit = (
    name: string,
    description: string,
    args: string,
    cronExpr: string,
    fallbackCalendar: string,
    kind: SchedulerTaskKind
  ) => {
    const conv = config.syncModel ? { calendar: systemdCalendar(config, kind, opts) } : convertCronToCalendar(cronExpr, fallbackCalendar);
    if (conv.warning) warnings?.push(`${name}: ${conv.warning}`);
    return {
      name,
      service: `[Unit]
Description=${description}

[Service]
Type=oneshot
${envLines}
ExecStart="${nodeExecPath}" "${cliEntryPath}" ${args} ${SCHEDULER_TRIGGER.join(" ")}
`,
      timer: `[Unit]
Description=Timer for ${description}

[Timer]
${config.syncModel ? conv.calendar.split("\n").map((line) => `OnCalendar=${line}`).join("\n") : `OnCalendar=${conv.calendar}${tzSuffix}`}
Persistent=true

[Install]
WantedBy=timers.target
`,
    };
  };

  return [
    () => makeUnit(
      "agent-evolver-sync",
      "Agent Evolver periodic methodology sync",
      "sync --quiet",
      config.schedule.syncCron,
      "*-*-* 00/6:00:00", "sync"
    ),
    () => makeUnit(
      "agent-evolver-daily",
      "Agent Evolver daily retrospective and evaluation",
      "evolve --mode daily",
      config.schedule.dailyEvolveCron,
      "*-*-* 03:00:00", "daily"
    ),
    () => makeUnit(
      "agent-evolver-weekly",
      "Agent Evolver weekly holistic methodology refactor",
      "evolve --mode weekly",
      config.schedule.weeklyEvolveCron,
      "Sun *-*-* 04:00:00", "weekly"
    ),
  ].flatMap((build, i) => !opts?.taskKinds || opts.taskKinds.includes(SCHEDULER_TASK_KINDS[i]!) ? [build()] : []);
}

function systemdCalendar(config: EvolverConfig, kind: SchedulerTaskKind, opts?: SchedulerOptions): string {
  const zone = scheduleTimezone(config);
  return nativeScheduleExpressions(config, kind, opts).map((expr) => {
    const result = convertCronToCalendar(expr, "");
    if (result.warning) throw new Error(`systemd 无法无损转换 ${kind} 排程：${expr}`);
    return `${result.calendar} ${zone}`;
  }).sort().join("\n");
}

function systemdUserDir(paths: EvolverPaths, opts?: SchedulerOptions): string {
  return opts?.systemdUserDir ?? path.join(paths.homeDir, ".config", "systemd", "user");
}

function systemdState(execute: (args: string[]) => string, verb: string, name: string): string {
  try {
    return execute([verb, name]).trim();
  } catch (error) {
    const { stdout, stderr, status } = error as { stdout?: Buffer | string; stderr?: Buffer | string; status?: number };
    const state = stdout?.toString().trim();
    if (state && status !== undefined) return state;
    if (status !== undefined && /no such file|unit .* not found/i.test(stderr?.toString() ?? "")) return "not-found";
    throw error;
  }
}

function installSystemd(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  nodeExecPath: string,
  opts: SchedulerOptions | undefined,
  warnings: string[]
): SchedulerResult {
  const systemctl = requireExecutor(opts?.systemctlExec, defaultSystemctl, paths, opts, "systemctl");
  const dir = systemdUserDir(paths, opts);
  const refresh = opts?.refreshExisting === true;
  const unitWarnings: string[] = [];
  const kinds = SCHEDULER_TASK_KINDS.filter((kind, i) => selectedTask(config, kind, fs.existsSync(path.join(dir, UNIT_NAMES[i] + ".timer")), opts));
  if (!kinds.length) return { backend: "systemd", filesWritten: [], cronLines: [], warnings };
  const units = buildSchedulerUnits(config, paths, cliEntryPath, unitWarnings, nodeExecPath, { ...opts, taskKinds: kinds });
  if (!units.length) return { backend: "systemd", filesWritten: [], cronLines: [], warnings };
  const applicableWarnings = refresh ? unitWarnings.filter((warning) => units.some(({ name }) => warning.includes(name))) : [];
  if (applicableWarnings.length) throw new Error(applicableWarnings.join("；"));

  // Probe availability unless the caller explicitly demanded systemd (tests
  // inject a mock executor and skip the probe).
  if (opts?.backend !== "systemd") {
    systemctl(["--version"]);
    systemctl(["list-timers", "--all", "--no-pager", "--no-legend"]);
  }

  ensureDir(dir);
  const definitions = units.flatMap((unit) => [
    { file: path.join(dir, unit.name + ".service"), contents: unit.service },
    { file: path.join(dir, unit.name + ".timer"), contents: unit.timer },
  ]);
  const filesWritten = definitions.map(({ file }) => file);
  const before = snapshotSchedulerFiles(filesWritten);
  const timers = units.map(({ name }) => name + ".timer");
  const states = new Map(timers.map((timer) => {
    const enabled = systemdState(systemctl, "is-enabled", timer);
    const active = systemdState(systemctl, "is-active", timer);
    if (!["", "not-found", "enabled", "enabled-runtime", "disabled"].includes(enabled) ||
        !["", "not-found", "active", "inactive", "failed"].includes(active)) {
      throw new Error("Cannot safely reinstall systemd timer " + timer + " (" + enabled + ", " + active + ")");
    }
    return [timer, { enabled, active: active === "active" }];
  }));
  const changed: string[] = [];
  const attempted: string[] = [];
  try {
    for (const { file, contents } of definitions) {
      writeFileAtomic(file, contents);
      changed.push(file);
    }
    systemctl(["daemon-reload"]);
    for (const [i, timer] of timers.entries()) {
      attempted.push(timer);
      if (!refresh) systemctl(["enable", "--now", timer]);
      else {
        const original = states.get(timer)!;
        const desired = opts?.taskChanges?.[kinds[i]!];
        if (desired === true) systemctl(["enable", "--now", timer]);
        else if (desired === false) {
          if (original.enabled === "enabled-runtime") systemctl(["disable", "--runtime", timer]);
          systemctl(["disable", "--now", timer]);
        } else if (original.active) systemctl(["restart", timer]);
        const enabled = systemdState(systemctl, "is-enabled", timer);
        const active = systemdState(systemctl, "is-active", timer) === "active";
        if ((desired === undefined ? enabled !== original.enabled : (enabled === "enabled" || enabled === "enabled-runtime") !== desired) ||
          active !== (desired ?? original.active)) {
          throw new Error("未能保留 systemd 任务的启停状态：" + timer);
        }
      }
    }
  } catch (err) {
    schedulerRollback(refresh ? "systemd 定时任务刷新失败" : "systemctl --user enable failed", err, (attempt) => {
      for (const timer of attempted) {
        const original = states.get(timer)!;
        attempt(() => {
          const active = systemdState(systemctl, "is-active", timer);
          if (!original.active && active === "active") systemctl(["stop", timer]);
        });
        attempt(() => {
          const enabled = systemdState(systemctl, "is-enabled", timer);
          if (enabled === "enabled" && original.enabled !== "enabled") systemctl(["disable", timer]);
          if (refresh && enabled === "enabled-runtime" && original.enabled !== "enabled-runtime") {
            systemctl(["disable", "--runtime", timer]);
          }
        });
      }
      for (const file of changed) attempt(() => restoreSchedulerFile(file, before.get(file)));
      attempt(() => systemctl(["daemon-reload"]));
      for (const timer of attempted) {
        const original = states.get(timer)!;
        if (original.enabled === "enabled" || original.enabled === "enabled-runtime") {
          attempt(() => {
            if (systemdState(systemctl, "is-enabled", timer) !== original.enabled) {
              systemctl(["enable", ...(original.enabled === "enabled-runtime" ? ["--runtime"] : []), timer]);
            }
          });
        }
        attempt(() => {
          const active = systemdState(systemctl, "is-active", timer) === "active";
          if (refresh && original.active && active) systemctl(["restart", timer]);
          else if (active !== original.active) systemctl([original.active ? "start" : "stop", timer]);
        });
      }
    });
  }

  warnings.push(...unitWarnings);
  if (!refresh) readLinger(paths, opts, true, warnings);
  return { backend: "systemd", filesWritten, cronLines: [], warnings };
}

export const systemdAdapter = {
  backend: "systemd",
  install: installSystemd,
  expectedSchedule(config, kind, { opts }) { return systemdCalendar(config, kind, opts); },
  inspectTasks({ paths, opts }) {
    const execute = requireExecutor(opts?.systemctlExec, defaultSystemctl, paths, opts, "systemctl");
    const dir = systemdUserDir(paths, opts);
    return SCHEDULER_TASK_KINDS.flatMap((kind, i) => {
      const name = UNIT_NAMES[i]! + ".timer";
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) return [];
      const contents = fs.readFileSync(file, "utf8");
      const lines = [...contents.matchAll(/^OnCalendar=(.+)$/gm)].map((match) => match[1]!.trim()).sort();
      const enabled = systemdState(execute, "is-enabled", name);
      const active = systemdState(execute, "is-active", name);
      return [{ kind, name, enabled: enabled === "enabled" || enabled === "enabled-runtime", active: active === "active", schedule: lines.join("\n") || null }];
    });
  },
  probe({ paths, opts }) {
    requireExecutor(opts?.systemctlExec, defaultSystemctl, paths, opts, "systemctl")(["list-timers", "--all", "--no-pager", "--no-legend"]);
  },
  uninstall({ paths, opts, allowHost }, { removedUnitFiles }) {
    const systemctl = opts?.systemctlExec ?? (allowHost ? defaultSystemctl : undefined);
    const dir = systemdUserDir(paths, opts);
    for (const name of UNIT_NAMES) {
      try {
        systemctl?.(["disable", "--now", `${name}.timer`]);
      } catch {
        // Ignore if systemctl --user is inactive
      }
      for (const ext of [".service", ".timer"]) {
        const f = path.join(dir, `${name}${ext}`);
        if (fs.existsSync(f)) {
          fs.rmSync(f, { force: true });
          removedUnitFiles.push(f);
        }
      }
    }
    try {
      if (removedUnitFiles.length > 0) systemctl?.(["daemon-reload"]);
    } catch {
      // Ignore
    }
  },
  inspect(_config, { paths, opts, allowHost }, details) {
    const linger = readLinger(paths, opts);
    if (linger) details.push("systemd linger：" + linger);
    const dir = systemdUserDir(paths, opts);
    const expected = UNIT_NAMES.flatMap((n) => [
      path.join(dir, `${n}.service`),
      path.join(dir, `${n}.timer`),
    ]);
    const present = expected.filter((f) => fs.existsSync(f));
    if (present.length === 0) return null;
    details.push(`systemd user units: ${present.length}/${expected.length} files in ${dir}`);
    if (present.length < expected.length) {
      details.push("missing unit files: " + expected.filter((f) => !fs.existsSync(f)).map((f) => path.basename(f)).join(", "));
      return { ok: false, backend: "systemd", details };
    }
    const systemctl = opts?.systemctlExec ?? (allowHost ? defaultSystemctl : undefined);
    if (!systemctl) {
      details.push("systemctl probe skipped in sandboxed home");
      return { ok: false, backend: "systemd", details };
    }
    let enabledCount = 0;
    for (const name of UNIT_NAMES) {
      try {
        const state = systemctl(["is-enabled", `${name}.timer`]).trim();
        details.push(`${name}.timer: ${state}`);
        if (state === "enabled" || state === "enabled-runtime") enabledCount++;
      } catch (err) {
        details.push(`${name}.timer: status unknown (${errMessage(err)})`);
      }
    }
    return { ok: enabledCount === UNIT_NAMES.length, backend: "systemd", details };
  },
} satisfies SchedulerAdapter;
