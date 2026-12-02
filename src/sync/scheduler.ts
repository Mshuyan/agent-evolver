import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import { resolvePaths } from "../paths.js";
import type { EvolverConfig, SchedulerBackend } from "../types.js";
import { ensureDir, writeFileAtomic } from "../utils/fs.js";

const CRON_BEGIN = "# AGENT-EVOLVER:BEGIN";
const CRON_END = "# AGENT-EVOLVER:END";
const SCHEDULER_TRIGGER = ["--trigger", "scheduler"] as const;

/** Every external scheduler command must be bounded so a hung daemon cannot freeze the CLI. */
const EXEC_TIMEOUT_MS = 10_000;

const UNIT_NAMES = [
  "agent-evolver-sync",
  "agent-evolver-daily",
  "agent-evolver-weekly",
] as const;

const LAUNCHD_LABELS = [
  "com.agent-evolver.sync",
  "com.agent-evolver.evolve-daily",
  "com.agent-evolver.evolve-weekly",
] as const;

const WINDOWS_TASK_LABELS = ["Sync", "EvolveDaily", "EvolveWeekly"] as const;

const normalizeWindowsPath = (dir: string) => path.win32.resolve(dir).toLowerCase();

function windowsEvolverHome(paths: EvolverPaths): string | null {
  const home = normalizeWindowsPath(paths.evolverHome);
  return home === normalizeWindowsPath(path.join(paths.homeDir, ".agent-evolver")) ? null : home;
}

function windowsTaskNames(paths: EvolverPaths): string[] {
  const custom = windowsEvolverHome(paths);
  const suffix = custom ? "-" + createHash("sha256").update(custom).digest("hex").slice(0, 12) : "";
  return WINDOWS_TASK_LABELS.map((label) => "\\AgentEvolver" + suffix + "\\" + label);
}

export interface SchedulerOptions {
  systemdUserDir?: string;
  cliEntryPath?: string;
  /**
   * Requested backend. "auto" (default) picks the native chain for the
   * platform; "none" is an explicit opt-out. Any explicit backend still
   * falls back to the remaining platform chain on failure instead of
   * reporting a false success.
   */
  backend?: "auto" | SchedulerBackend;
  /** Override the detected OS platform (unit tests / cross-platform generation). */
  platform?: NodeJS.Platform;
  /** Allow default host scheduler executors even when using an isolated home. */
  allowHostSchedulerInSandbox?: boolean;
  systemctlExec?: (args: string[]) => string;
  crontabRead?: () => string;
  crontabWrite?: (content: string) => void;
  /** Override ~/Library/LaunchAgents (unit tests). */
  launchAgentsDir?: string;
  launchctlExec?: (args: string[]) => string;
  schtasksExec?: (args: string[]) => string;
}

export interface SchedulerResult {
  backend: SchedulerBackend;
  filesWritten: string[];
  cronLines: string[];
  /** Non-fatal problems: calendar fallbacks, backend failures, degraded mode. */
  warnings: string[];
  /** Registered Windows task names (windows-task backend only). */
  tasks?: string[];
}

export interface SchedulerUninstallResult {
  removedUnitFiles: string[];
  cronCleaned: boolean;
  removedPlistFiles: string[];
  removedTasks: string[];
}

export interface SchedulerHealthOptions extends SchedulerOptions {
  /** Paths to inspect; defaults to resolvePaths() when omitted. */
  paths?: EvolverPaths;
}

export interface SchedulerHealthReport {
  ok: boolean;
  backend: SchedulerBackend;
  details: string[];
}

export function isSandboxedHome(paths: EvolverPaths): boolean {
  const home = path.resolve(paths.homeDir);
  const hostHome = path.resolve(os.homedir());
  // Scheduled production jobs also set AGENT_EVOLVER_TEST_HOME to their real home.
  return process.platform === "win32" ? home.toLowerCase() !== hostHome.toLowerCase() : home !== hostHome;
}

function allowHostScheduler(paths: EvolverPaths, opts?: SchedulerOptions): boolean {
  return !isSandboxedHome(paths) || Boolean(opts?.allowHostSchedulerInSandbox) ||
    process.env.AGENT_EVOLVER_ALLOW_SANDBOX_HOST_SCHEDULER === "1";
}

function requireExecutor<T>(
  provided: T | undefined,
  fallback: T,
  paths: EvolverPaths,
  opts: SchedulerOptions | undefined,
  toolName: string
): T {
  if (provided !== undefined) return provided;
  if (allowHostScheduler(paths, opts)) return fallback;
  throw new Error(`Refusing to invoke host ${toolName} for sandboxed home ${paths.homeDir}`);
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function defaultSystemctl(args: string[]): string {
  return execFileSync("systemctl", ["--user", ...args], {
    windowsHide: true,
    encoding: "utf8",
    timeout: EXEC_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Read the user crontab. ONLY the explicit "no crontab for <user>" condition
 * means "empty table". Any other failure (Permission denied, missing binary,
 * timeout, ...) must propagate so we never overwrite an unreadable crontab
 * with our block alone.
 */
function defaultCrontabRead(): string {
  try {
    return execFileSync("crontab", ["-l"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: EXEC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
    const text = [
      typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? "",
      typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf8") ?? "",
      e.message ?? "",
    ].join("\n");
    if (text.includes("no crontab for")) return "";
    throw new Error(`Cannot safely read user crontab: ${errMessage(err)}`);
  }
}

function defaultCrontabWrite(content: string): void {
  execFileSync("crontab", ["-"], {
    windowsHide: true,
    input: content,
    encoding: "utf8",
    timeout: EXEC_TIMEOUT_MS,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function defaultLaunchctl(args: string[]): string {
  return execFileSync("launchctl", args, {
    windowsHide: true,
    encoding: "utf8",
    timeout: EXEC_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function defaultSchtasks(args: string[]): string {
  return execFileSync("schtasks", args, {
    windowsHide: true,
    encoding: "utf8",
    timeout: EXEC_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// ---------------------------------------------------------------------------
// cron expression -> systemd calendar conversion
// ---------------------------------------------------------------------------

const DOW_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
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

function isValidIanaTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// systemd --user
// ---------------------------------------------------------------------------

export function buildSchedulerUnits(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  warnings?: string[]
): Array<{ name: string; service: string; timer: string }> {
  const tz = config.schedule.timezone;
  const tzValid = isValidIanaTimeZone(tz);
  if (!tzValid) {
    warnings?.push(
      `Invalid schedule.timezone "${tz}"; OnCalendar timezone suffix omitted (Environment=TZ kept as-is)`
    );
  }
  const tzSuffix = tzValid ? ` ${tz}` : "";

  const envPath = [...new Set([
    path.posix.dirname(process.execPath.replace(/\\/g, "/")),
    path.posix.join(paths.homeDir.replace(/\\/g, "/"), ".local/bin"),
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
    fallbackCalendar: string
  ) => {
    const conv = convertCronToCalendar(cronExpr, fallbackCalendar);
    if (conv.warning) warnings?.push(`${name}: ${conv.warning}`);
    return {
      name,
      service: `[Unit]
Description=${description}

[Service]
Type=oneshot
${envLines}
ExecStart="${process.execPath}" "${cliEntryPath}" ${args} ${SCHEDULER_TRIGGER.join(" ")}
`,
      timer: `[Unit]
Description=Timer for ${description}

[Timer]
OnCalendar=${conv.calendar}${tzSuffix}
Persistent=true

[Install]
WantedBy=timers.target
`,
    };
  };

  return [
    makeUnit(
      "agent-evolver-sync",
      "Agent Evolver periodic methodology sync",
      "sync --quiet",
      config.schedule.syncCron,
      "*-*-* 00/6:00:00"
    ),
    makeUnit(
      "agent-evolver-daily",
      "Agent Evolver daily retrospective and evaluation",
      "evolve --mode daily",
      config.schedule.dailyEvolveCron,
      "*-*-* 03:00:00"
    ),
    makeUnit(
      "agent-evolver-weekly",
      "Agent Evolver weekly holistic methodology refactor",
      "evolve --mode weekly",
      config.schedule.weeklyEvolveCron,
      "Sun *-*-* 04:00:00"
    ),
  ];
}

function systemdUserDir(paths: EvolverPaths, opts?: SchedulerOptions): string {
  return opts?.systemdUserDir ?? path.join(paths.homeDir, ".config", "systemd", "user");
}

function snapshotSchedulerFiles(files: string[]): Map<string, Buffer | undefined> {
  return new Map(files.map((file) => {
    try { return [file, fs.readFileSync(file)]; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [file, undefined];
      throw error;
    }
  }));
}

function restoreSchedulerFile(file: string, contents: Buffer | undefined): void {
  if (contents !== undefined) writeFileAtomic(file, contents);
  else fs.rmSync(file, { force: true });
}

function schedulerRollback(message: string, failure: unknown, restore: (attempt: (action: () => void) => void) => void): never {
  const failures: string[] = [];
  restore((action) => {
    try { action(); } catch (error) { failures.push(errMessage(error)); }
  });
  throw new Error(message + ": " + errMessage(failure) +
    (failures.length ? " (restoration failed: " + failures.join("; ") + ")" : ""));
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
  opts: SchedulerOptions | undefined,
  warnings: string[]
): SchedulerResult {
  const systemctl = requireExecutor(opts?.systemctlExec, defaultSystemctl, paths, opts, "systemctl");
  const dir = systemdUserDir(paths, opts);

  // Probe availability unless the caller explicitly demanded systemd (tests
  // inject a mock executor and skip the probe).
  if (opts?.backend !== "systemd") {
    systemctl(["--version"]);
  }

  ensureDir(dir);
  const unitWarnings: string[] = [];
  const units = buildSchedulerUnits(config, paths, cliEntryPath, unitWarnings);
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
    for (const timer of timers) {
      attempted.push(timer);
      systemctl(["enable", "--now", timer]);
    }
  } catch (err) {
    schedulerRollback("systemctl --user enable failed", err, (attempt) => {
      for (const timer of attempted) {
        const original = states.get(timer)!;
        attempt(() => {
          const active = systemdState(systemctl, "is-active", timer);
          if (!original.active && active === "active") systemctl(["stop", timer]);
        });
        attempt(() => {
          const enabled = systemdState(systemctl, "is-enabled", timer);
          if (enabled === "enabled" && original.enabled !== "enabled") systemctl(["disable", timer]);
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
          if (active !== original.active) systemctl([original.active ? "start" : "stop", timer]);
        });
      }
    });
  }

  warnings.push(...unitWarnings);
  return { backend: "systemd", filesWritten, cronLines: [], warnings };
}

// ---------------------------------------------------------------------------
// cron
// ---------------------------------------------------------------------------

/**
 * Remove our managed cron block. A BEGIN marker without a matching END only
 * loses its own line — user cron entries after an orphan BEGIN are preserved.
 */
function stripCronBlock(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (trimmed === CRON_BEGIN) {
      let end = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const t = lines[j]!.trim();
        if (t === CRON_END) {
          end = j;
          break;
        }
        if (t === CRON_BEGIN) break; // nested/orphan BEGIN: stop searching
      }
      if (end !== -1) {
        i = end + 1; // drop the whole BEGIN..END block
        continue;
      }
      i++; // orphan BEGIN: drop only this line, keep everything after it
      continue;
    }
    if (trimmed === CRON_END) {
      i++; // stray END marker (ours): safe to drop
      continue;
    }
    out.push(lines[i]!);
    i++;
  }
  return out.join("\n").trim();
}

function buildCronLines(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string
): string[] {
  const envPrefix = `AGENT_EVOLVER_HOME='${paths.evolverHome}' AGENT_EVOLVER_TEST_HOME='${paths.homeDir}' TZ='${config.schedule.timezone}'`;
  const trigger = SCHEDULER_TRIGGER.join(" ");
  return [
    `${config.schedule.syncCron} ${envPrefix} '${process.execPath}' '${cliEntryPath}' sync --quiet ${trigger}`,
    `${config.schedule.dailyEvolveCron} ${envPrefix} '${process.execPath}' '${cliEntryPath}' evolve --mode daily ${trigger}`,
    `${config.schedule.weeklyEvolveCron} ${envPrefix} '${process.execPath}' '${cliEntryPath}' evolve --mode weekly ${trigger}`,
  ];
}

function installCron(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  opts: SchedulerOptions | undefined,
  warnings: string[]
): SchedulerResult {
  const readCron = requireExecutor(opts?.crontabRead, defaultCrontabRead, paths, opts, "crontab");
  const writeCron = requireExecutor(opts?.crontabWrite, defaultCrontabWrite, paths, opts, "crontab");

  const cronLines = buildCronLines(config, paths, cliEntryPath);
  // Throws on any read failure other than "no crontab for" — never clobber.
  const existing = readCron();
  const cleaned = stripCronBlock(existing);
  const block = [
    CRON_BEGIN,
    `CRON_TZ=${config.schedule.timezone}`,
    ...cronLines,
    CRON_END,
  ].join("\n");
  const nextCron = cleaned ? `${cleaned}\n${block}\n` : `${block}\n`;
  writeCron(nextCron);

  return { backend: "cron", filesWritten: [], cronLines, warnings };
}

// ---------------------------------------------------------------------------
// macOS launchd
// ---------------------------------------------------------------------------

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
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
  scheduleXml: string
): string {
  const programArgs = [process.execPath, cliEntryPath, ...args, ...SCHEDULER_TRIGGER]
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
  opts: SchedulerOptions | undefined,
  warnings: string[]
): SchedulerResult {
  const launchctl = requireExecutor(opts?.launchctlExec, defaultLaunchctl, paths, opts, "launchctl");
  const dir = launchAgentsDir(paths, opts);
  ensureDir(dir);

  const specs = [
    { label: LAUNCHD_LABELS[0]!, args: ["sync", "--quiet"], cron: config.schedule.syncCron, fallbackInterval: 6 * 3600 },
    { label: LAUNCHD_LABELS[1]!, args: ["evolve", "--mode", "daily"], cron: config.schedule.dailyEvolveCron, fallbackInterval: 24 * 3600 },
    { label: LAUNCHD_LABELS[2]!, args: ["evolve", "--mode", "weekly"], cron: config.schedule.weeklyEvolveCron, fallbackInterval: 7 * 24 * 3600 },
  ];

  const filesWritten = specs.map(({ label }) => path.join(dir, label + ".plist"));
  const before = snapshotSchedulerFiles(filesWritten);
  const domain = "gui/" + (process.getuid?.() ?? 0);
  const overrides = launchctl(["print-disabled", domain]);
  const states = specs.map(({ label }, i) => {
    const disabled = [...overrides.matchAll(/"([^"]+)"\s*=>\s*(true|false|disabled|enabled)\b/g)]
      .some((match) => match[1] === label && /^(true|disabled)$/.test(match[2]!));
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
      if (schedule.warning) localWarnings.push(schedule.warning);
      const original = states[i]!;
      changed.push(i);
      if (original.loaded) launchctl(["unload", file]);
      writeFileAtomic(file, buildLaunchdPlist(spec.label, spec.args, config, paths, cliEntryPath, schedule.xml));
      attemptedLoad.add(i);
      launchctl(["load", ...(original.disabled ? ["-w"] : []), file]);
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

// ---------------------------------------------------------------------------
// Windows Task Scheduler
// ---------------------------------------------------------------------------

interface WindowsSchedule {
  args: string[];
  warning?: string;
}

function windowsScheduleArgs(
  cronExpr: string,
  taskName: string,
  fallbackArgs: string[]
): WindowsSchedule {
  const fallback = (reason: string): WindowsSchedule => ({
    args: fallbackArgs,
    warning: `${taskName}: unrecognized cron expression "${cronExpr}" (${reason}); using fallback schedule ${fallbackArgs.join(" ")}`,
  });
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return fallback("expected 5 fields");
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];

  const hourStep = /^\*\/(\d+)$/.exec(hour);
  if (hourStep && /^\d+$/.test(min) && dom === "*" && mon === "*" && dow === "*") {
    const n = Number(hourStep[1]);
    const m = Number(min);
    if (n >= 1 && m >= 0 && m <= 59) {
      return { args: ["/SC", "HOURLY", "/MO", String(n), "/ST", `00:${pad2(m)}`] };
    }
    return fallback("invalid interval values");
  }

  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*") {
    const m = Number(min);
    const h = Number(hour);
    if (m > 59 || h > 23) return fallback("minute/hour out of range");
    const st = `${pad2(h)}:${pad2(m)}`;
    if (dow === "*") return { args: ["/SC", "DAILY", "/ST", st] };
    if (/^\d+$/.test(dow)) {
      const d = Number(dow);
      if (d <= 7) {
        return { args: ["/SC", "WEEKLY", "/D", DOW_NAMES[d % 7]!.toUpperCase(), "/ST", st] };
      }
    }
    return fallback("unsupported day-of-week syntax");
  }
  return fallback("unsupported field syntax");
}

type SchtasksExec = NonNullable<SchedulerOptions["schtasksExec"]>;

function snapshotWindowsTask(schtasks: SchtasksExec, name: string): string | undefined {
  let raw: string;
  try { raw = schtasks(["/Query", "/TN", name, "/XML"]).trim(); }
  catch (error) {
    // Do not interpret a failed XML export of an existing task as absence.
    try { schtasks(["/Query", "/TN", name]); }
    catch { return undefined; }
    throw new Error("Could not snapshot Windows task " + name + ": " + errMessage(error));
  }
  if (!raw) return undefined;
  if (!/<Task(?:\s|>)/.test(raw)) throw new Error("Invalid XML snapshot for Windows task " + name);
  return raw;
}

function decodeTaskXml(value: string): string {
  const names: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return value.replace(/&(amp|lt|gt|quot|apos|#x[\da-f]+|#\d+);/gi, (full, entity: string) => {
    if (!entity.startsWith("#")) return names[entity] ?? full;
    const code = /^#x/i.test(entity) ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
  });
}

function legacyWindowsTasks(paths: EvolverPaths, schtasks: SchtasksExec): Map<string, string> {
  const home = windowsEvolverHome(paths);
  const matches = new Map<string, string>();
  if (home === null) return matches;
  for (const label of WINDOWS_TASK_LABELS) {
    const name = "\\AgentEvolver\\" + label;
    const xml = snapshotWindowsTask(schtasks, name);
    if (!xml) continue;
    for (const [, exec] of xml.matchAll(/<Exec(?:\s[^>]*)?>([\s\S]*?)<\/Exec>/gi)) {
      const argumentText = /<Arguments>([\s\S]*?)<\/Arguments>/i.exec(exec!)?.[1];
      const commandText = /<Command>([\s\S]*?)<\/Command>/i.exec(exec!)?.[1];
      // Task XML normally separates the executable and arguments. Also
      // recognize an older action that stores the invocation in Command.
      const words = [...decodeTaskXml(argumentText ?? commandText ?? "")
        .matchAll(/(?:[^\s"]+|"[^"]*")+/g)].map(([word]) => word.replaceAll('"', ""));
      let value: string | undefined;
      for (let i = 0; i < words.length; i++) {
        const word = words[i]!;
        if (word === "--evolver-home") value = words[i + 1];
        else if (word.startsWith("--evolver-home=")) value = word.slice("--evolver-home=".length);
      }
      if (value && path.win32.isAbsolute(value) && normalizeWindowsPath(value) === home) {
        matches.set(name, xml);
        break;
      }
    }
  }
  return matches;
}

function restoreWindowsTask(schtasks: SchtasksExec, name: string, xml: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-task-"));
  try {
    const file = path.join(dir, "task.xml");
    // schtasks exports a UTF-16 document. Keep declaration and bytes in agreement.
    const body = xml.replace(/^<\?xml[^?]*\?>\s*/i, "");
    const declaration = '<?xml version="1.0" encoding="UTF-16"?>\r\n';
    fs.writeFileSync(file, Buffer.from("\uFEFF" + declaration + body, "utf16le"));
    schtasks(["/Create", "/TN", name, "/XML", file, "/F"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function installWindowsTask(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  opts: SchedulerOptions | undefined,
  warnings: string[]
): SchedulerResult {
  const schtasks = requireExecutor(opts?.schtasksExec, defaultSchtasks, paths, opts, "schtasks");
  const names = windowsTaskNames(paths);
  const specs = [
    { name: names[0]!, args: "sync --quiet", cron: config.schedule.syncCron, fallback: ["/SC", "HOURLY", "/MO", "6"] },
    { name: names[1]!, args: "evolve --mode daily", cron: config.schedule.dailyEvolveCron, fallback: ["/SC", "DAILY", "/ST", "03:00"] },
    { name: names[2]!, args: "evolve --mode weekly", cron: config.schedule.weeklyEvolveCron, fallback: ["/SC", "WEEKLY", "/D", "SUN", "/ST", "04:00"] },
  ];

  const before = new Map<string, string>();
  for (const { name } of specs) {
    const xml = snapshotWindowsTask(schtasks, name);
    if (xml) before.set(name, xml);
  }
  const legacy = legacyWindowsTasks(paths, schtasks);
  const retiredLegacy: string[] = [];
  const customHome = windowsEvolverHome(paths) !== null;
  const homeArg = customHome ? ' --evolver-home "' + paths.evolverHome + '"' : "";
  const registered: string[] = [];
  const attempted: string[] = [];
  const localWarnings: string[] = [];
  try {
    for (const name of legacy.keys()) {
      retiredLegacy.push(name);
      schtasks(["/Delete", "/TN", name, "/F"]);
    }
    for (const spec of specs) {
      const schedule = windowsScheduleArgs(spec.cron, spec.name, spec.fallback);
      if (schedule.warning) localWarnings.push(schedule.warning);
      const tr = '"' + process.execPath + '" "' + cliEntryPath + '" ' + spec.args + " " + SCHEDULER_TRIGGER.join(" ") + homeArg;
      attempted.push(spec.name);
      schtasks(["/Create", "/TN", spec.name, ...schedule.args, "/TR", tr, "/F"]);
      registered.push(spec.name);
    }
  } catch (err) {
    schedulerRollback("schtasks /Create failed", err, (attempt) => {
      for (const name of attempted) {
        const xml = before.get(name);
        if (xml !== undefined) {
          attempt(() => restoreWindowsTask(schtasks, name, xml));
        } else if (registered.includes(name)) {
          attempt(() => schtasks(["/Delete", "/TN", name, "/F"]));
        }
      }
      for (const name of retiredLegacy) attempt(() => restoreWindowsTask(schtasks, name, legacy.get(name)!));
    });
  }

  warnings.push(...localWarnings);
  return {
    backend: "windows-task",
    filesWritten: [],
    cronLines: [],
    warnings,
    tasks: registered,
  };
}

// ---------------------------------------------------------------------------
// install / uninstall orchestration
// ---------------------------------------------------------------------------

function platformChain(platform: NodeJS.Platform): SchedulerBackend[] {
  switch (platform) {
    case "linux":
      return ["systemd", "cron"];
    case "darwin":
      return ["launchd", "cron"];
    case "win32":
      return ["windows-task"];
    default:
      return ["cron"];
  }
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

  const native = platformChain(platform);
  const chain: SchedulerBackend[] =
    requested === "auto" ? native : [requested, ...native.filter((b) => b !== requested)];

  for (const backend of chain) {
    try {
      switch (backend) {
        case "systemd":
          return installSystemd(config, paths, cliEntryPath, opts, warnings);
        case "cron":
          return installCron(config, paths, cliEntryPath, opts, warnings);
        case "launchd":
          return installLaunchd(config, paths, cliEntryPath, opts, warnings);
        case "windows-task":
          return installWindowsTask(config, paths, cliEntryPath, opts, warnings);
        case "none":
          return { backend: "none", filesWritten: [], cronLines: [], warnings };
      }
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
  const includes = (backend: SchedulerBackend) =>
    requested === backend || (requested === "auto" && native.has(backend));
  const allowHost = allowHostScheduler(paths, opts);
  const systemctl = opts?.systemctlExec ?? (allowHost ? defaultSystemctl : undefined);
  const readCron = opts?.crontabRead ?? (allowHost ? defaultCrontabRead : undefined);
  const writeCron = opts?.crontabWrite ?? (allowHost ? defaultCrontabWrite : undefined);
  const launchctl = opts?.launchctlExec ?? (allowHost ? defaultLaunchctl : undefined);
  const schtasks = opts?.schtasksExec ?? (allowHost ? defaultSchtasks : undefined);
  const dir = systemdUserDir(paths, opts);
  const removedUnitFiles: string[] = [];

  for (const name of includes("systemd") ? UNIT_NAMES : []) {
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

  let cronCleaned = false;
  if (includes("cron") && readCron && writeCron) {
    try {
      const existing = readCron();
      if (existing.includes(CRON_BEGIN)) {
        const cleaned = stripCronBlock(existing);
        writeCron(cleaned ? `${cleaned}\n` : "");
        cronCleaned = true;
      }
    } catch {
      // Ignore if crontab unavailable/unreadable — never overwrite blindly.
    }
  }

  const agentsDir = launchAgentsDir(paths, opts);
  const removedPlistFiles: string[] = [];
  for (const label of includes("launchd") ? LAUNCHD_LABELS : []) {
    const f = path.join(agentsDir, `${label}.plist`);
    if (!fs.existsSync(f)) continue;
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

  const removedTasks: string[] = [];
  if (includes("windows-task") && (platform === "win32" || Boolean(opts?.schtasksExec)) && schtasks) {
    const names = windowsTaskNames(paths);
    try { names.push(...legacyWindowsTasks(paths, schtasks).keys()); }
    catch { /* Unknown legacy ownership: leave those tasks untouched. */ }
    for (const name of names) {
      try {
        schtasks(["/Delete", "/TN", name, "/F"]);
        removedTasks.push(name);
      } catch {
        // task absent or schtasks unavailable
      }
    }
  }

  return { removedUnitFiles, cronCleaned, removedPlistFiles, removedTasks };
}

// ---------------------------------------------------------------------------
// health check (used by doctor)
// ---------------------------------------------------------------------------

function cronBlockJobCount(raw: string): number {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let inside = false;
  let count = 0;
  for (const line of lines) {
    const t = line.trim();
    if (t === CRON_BEGIN) {
      inside = true;
      continue;
    }
    if (t === CRON_END) {
      inside = false;
      continue;
    }
    if (inside && t.length > 0 && !t.startsWith("#") && !t.startsWith("CRON_TZ=")) count++;
  }
  return count;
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

  const inspectCron = (): SchedulerHealthReport | null => {
    const readCron = opts?.crontabRead ?? (allowHost ? defaultCrontabRead : undefined);
    if (!readCron) return null;
    let raw: string;
    try {
      raw = readCron();
    } catch (err) {
      details.push(`crontab unreadable: ${errMessage(err)}`);
      return null;
    }
    if (!raw.includes(CRON_BEGIN)) return null;
    const jobs = cronBlockJobCount(raw);
    const hasTz = raw.includes(`CRON_TZ=${config.schedule.timezone}`);
    const hasEnd = raw.includes(CRON_END);
    const ok = jobs >= 3 && hasTz && hasEnd;
    details.push(
      `managed cron block present: ${jobs} job(s), CRON_TZ=${hasTz ? config.schedule.timezone : "missing"}, END marker=${hasEnd ? "present" : "MISSING"}`
    );
    return { ok, backend: "cron", details };
  };

  const inspectSystemd = (): SchedulerHealthReport | null => {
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
  };

  const inspectLaunchd = (): SchedulerHealthReport | null => {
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
  };

  const inspectWindows = (): SchedulerHealthReport | null => {
    if (platform !== "win32" && !opts?.schtasksExec) return null;
    const schtasks = opts?.schtasksExec ?? (allowHost ? defaultSchtasks : undefined);
    if (!schtasks) return null;
    let found = 0;
    const names = windowsTaskNames(paths);
    for (const name of names) {
      try {
        schtasks(["/Query", "/TN", name]);
        found++;
        details.push(`${name}: registered`);
      } catch {
        details.push(`${name}: not registered (or schtasks unavailable)`);
      }
    }
    const legacy = legacyWindowsTasks(paths, schtasks);
    if (found === 0 && legacy.size === 0) return null;
    for (const name of legacy.keys()) {
      details.push(name + (found > 0 ? ": duplicate legacy task for this evolver home" : ": legacy task requires migration"));
    }
    return { ok: found === names.length && legacy.size === 0, backend: "windows-task", details };
  };

  const inspectors = { systemd: inspectSystemd, cron: inspectCron, launchd: inspectLaunchd, "windows-task": inspectWindows };
  const requested = opts?.backend ?? "auto";
  const backends = requested === "auto" ? platformChain(platform) : [requested];
  for (const backend of backends) {
    if (backend === "none") continue;
    try {
      const report = inspectors[backend]();
      if (report) return report;
    } catch (err) {
      details.push(`scheduler inspection error: ${errMessage(err)}`);
    }
  }

  details.push(
    "No agent-evolver scheduler entries detected; periodic sync relies on session-start hooks or manual runs"
  );
  return { ok: false, backend: "none", details };
}
