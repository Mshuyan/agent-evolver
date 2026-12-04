import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createDefaultConfig } from "../dist/config.js";
import { runDoctor } from "../dist/commands/doctor.js";
import { recordRuntimeMetadata } from "../dist/utils/run-log.js";
import { resolvePaths } from "../dist/paths.js";
import * as scheduler from "../dist/sync/scheduler.js";
import { hostTimezone } from "../dist/sync/scheduler/plan.js";

function fixture(t: TestContext) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-model-scheduler-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.syncModel = { evolve: { enabled: true }, pull: { enabled: true, checkOnOpen: true }, push: { enabled: true } };
  config.schedule = { timezone: "Asia/Shanghai", syncCron: "0 */6 * * *", dailyEvolveCron: "50 23 * * *", weeklyEvolveCron: "50 23 * * 6" };
  return { paths, config };
}

test("v2 systemd keeps the configured timezone and applies one stable hostname offset across midnight", (t) => {
  const { paths, config } = fixture(t);
  assert.equal(typeof scheduler.schedulerHostOffsetMinutes, "function");
  const hostname = Array.from({ length: 500 }, (_, i) => `节点-${i}`).find((host) => scheduler.schedulerHostOffsetMinutes(host) === 45)!;
  assert.ok(hostname);
  assert.equal(scheduler.schedulerHostOffsetMinutes(`  ${hostname.toUpperCase()}  `), 45);
  const values = new Set(Array.from({ length: 500 }, (_, i) => scheduler.schedulerHostOffsetMinutes(`host-${i}`)));
  assert.deepEqual([...values].sort((a, b) => a - b), Array.from({ length: 46 }, (_, i) => i));
  const dir = path.join(paths.homeDir, "systemd");
  const opts = { platform: "linux" as const, backend: "systemd" as const, hostname, systemdUserDir: dir, systemctlExec: () => "" };
  assert.equal(scheduler.installScheduler(config, paths, opts).backend, "systemd");
  assert.match(fs.readFileSync(path.join(dir, "agent-evolver-daily.timer"), "utf8"), /OnCalendar=\*-\*-\* 00:35:00 Asia\/Shanghai/);
  assert.match(fs.readFileSync(path.join(dir, "agent-evolver-weekly.timer"), "utf8"), /OnCalendar=Sun \*-\*-\* 00:35:00 Asia\/Shanghai/);
  assert.match(fs.readFileSync(path.join(dir, "agent-evolver-sync.timer"), "utf8"), /OnCalendar=\*-\*-\* 00\/6:00:00 Asia\/Shanghai/);
});

test("v2 cron never writes an explicit zone without confirmed CRON_TZ support", (t) => {
  const { paths, config } = fixture(t);
  let table = "0 8 * * * echo existing\n";
  const opts = { platform: "freebsd" as const, crontabRead: () => table, crontabWrite: (text: string) => { table = text; } };
  const rejected = scheduler.installScheduler(config, paths, { ...opts, cronTimeZoneSupported: false });
  assert.equal(rejected.backend, "none");
  assert.equal(table, "0 8 * * * echo existing\n");
  assert.match(rejected.warnings.join("\n"), /CRON_TZ/);
  const accepted = scheduler.installScheduler(config, paths, { ...opts, cronTimeZoneSupported: true });
  assert.equal(accepted.backend, "cron");
  assert.match(table, /^CRON_TZ=Asia\/Shanghai$/m);
  assert.match(table, /^0 8 \* \* \* echo existing$/m);
});

test("applySchedulerConfig skips an isolated home without an executor and never reports a real failure as a skip", (t) => {
  const { paths, config } = fixture(t);
  const before = structuredClone(config);
  before.syncModel!.evolve.enabled = false;
  assert.equal(typeof scheduler.applySchedulerConfig, "function");
  const skipped = scheduler.applySchedulerConfig(before, config, paths, { platform: "linux" });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  const failed = scheduler.applySchedulerConfig(before, config, paths, {
    platform: "win32", schtasksExec() { throw new Error("permission denied"); },
  });
  assert.equal(failed.ok, false);
  assert.notEqual(failed.skipped, true);
  assert.match(failed.warnings.join("\n"), /permission denied/);
});

const winSync = "\\AgentEvolver\\Sync";
const winDaily = "\\AgentEvolver\\EvolveDaily";
const winWeekly = "\\AgentEvolver\\EvolveWeekly";
const winTask = (trigger: string, enabled: boolean, tr: string) => {
  const [, command, args] = /^"([^"]+)"\s+(.+)$/.exec(tr)!;
  return `<Task><Triggers>${trigger}</Triggers><Settings><Enabled>${enabled}</Enabled></Settings><Actions><Exec><Command>${command}</Command><Arguments>${args}</Arguments></Exec></Actions></Task>`;
};

function windowsFixture() {
  const tasks = new Map<string, string>();
  const calls: string[][] = [];
  function schtasksExec(args: string[]): string {
    calls.push(args);
    if (args[0] === "/Query" && !args.includes("/TN")) return [...tasks.keys()].map((name) => `"${name}","N/A","Ready"`).join("\n");
    const field = (name: string) => args[args.indexOf(name) + 1]!;
    const name = field("/TN");
    if (args[0] === "/Query") {
      if (!tasks.has(name)) throw new Error("missing task");
      return tasks.get(name)!;
    }
    if (args[0] === "/Delete") { tasks.delete(name); return ""; }
    assert.equal(args[0], "/Create");
    if (args.includes("/XML")) {
      const xml = fs.readFileSync(field("/XML"), "utf16le");
      tasks.set(name, xml.slice(xml.indexOf("<Task>")));
      return "";
    }
    const boundary = `<StartBoundary>2026-01-03T${field("/ST")}:00</StartBoundary>`;
    const trigger = field("/SC") === "HOURLY" ? `<TimeTrigger><Repetition><Interval>PT${field("/MO")}H</Interval></Repetition>${boundary}</TimeTrigger>`
      : `<CalendarTrigger>${boundary}${field("/SC") === "DAILY" ? "<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>"
        : `<ScheduleByWeek><WeeksInterval>1</WeeksInterval><DaysOfWeek><${{ SAT: "Saturday", SUN: "Sunday" }[field("/D")]}/></DaysOfWeek></ScheduleByWeek>`}</CalendarTrigger>`;
    tasks.set(name, winTask(trigger, true, field("/TR")));
    return "";
  }
  return { tasks, calls, schtasksExec };
}

test("Windows registers host wall times, then fixes seasonal drift without momentarily enabling a paused task", (t) => {
  const { paths, config } = fixture(t);
  config.syncModel!.push.enabled = false;
  config.schedule.dailyEvolveCron = "10 1 * * *";
  config.schedule.weeklyEvolveCron = "10 1 * * 0";
  const { tasks, calls, schtasksExec } = windowsFixture();
  const opts = { platform: "win32" as const, hostTimezone: "America/Los_Angeles", schtasksExec };
  const winter = { ...opts, now: new Date("2026-01-03T17:00:00Z") };
  assert.deepEqual(scheduler.installScheduler(config, paths, winter).tasks, [winSync, winDaily, winWeekly]);
  assert.match(tasks.get(winSync)!, /T02:00:00/);
  assert.match(tasks.get(winWeekly)!, /T09:10:00.*<Saturday\/>/);
  const matched = scheduler.refreshSchedulerOnDrift(config, paths, winter);
  assert.equal(matched.refreshAttempted, false);
  assert.equal(matched.tasks.some((task) => task.drift), false);
  tasks.set(winDaily, tasks.get(winDaily)!.replace("<Enabled>true", "<Enabled>false"));
  tasks.delete(winWeekly);
  calls.length = 0;
  const summer = { ...opts, now: new Date("2026-07-03T17:00:00Z") };
  const fixed = scheduler.refreshSchedulerOnDrift(config, paths, summer);
  assert.equal(fixed.available, true);
  assert.equal(fixed.refreshAttempted, true);
  assert.equal(fixed.refreshed, true);
  assert.deepEqual(fixed.warnings, []);
  assert.match(fixed.details.join("\n"), /最多约 6 小时/);
  assert.match(tasks.get(winSync)!, /T03:00:00/);
  assert.match(tasks.get(winDaily)!, /T10:10:00.*<Enabled>false/);
  assert.equal(tasks.has(winWeekly), false);
  assert.equal(fixed.tasks.find((task) => task.kind === "daily")?.drift, true);
  assert.ok(calls.filter((args) => args[0] === "/Create" && args.includes(winDaily)).every((args) => args.includes("/XML")));
  assert.equal(scheduler.refreshSchedulerOnDrift(config, paths, summer).refreshAttempted, false);
});

test("host wall time ignores the schedule TZ injected into the launched CLI process", () => {
  const env = { ...process.env };
  delete env.TZ;
  const hostZone = execFileSync(process.execPath, ["-p", "Intl.DateTimeFormat().resolvedOptions().timeZone"], { env, encoding: "utf8" }).trim();
  const scopedZone = hostZone === "Asia/Shanghai" ? "America/New_York" : "Asia/Shanghai";
  const script = `import { hostTimezone } from ${JSON.stringify(new URL("../dist/sync/scheduler/plan.js", import.meta.url).href)}; console.log(JSON.stringify([hostTimezone(), process.env.TZ]));`;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...env, TZ: scopedZone }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), [hostZone, scopedZone]);
  assert.equal(hostTimezone({ hostTimezone: "Pacific/Chatham" }), "Pacific/Chatham");
});

test("a Windows refresh failure is reported separately from backend availability", (t) => {
  const { paths, config } = fixture(t);
  config.syncModel!.push.enabled = false;
  const { tasks, schtasksExec } = windowsFixture();
  const base = { platform: "win32" as const, hostTimezone: "America/Los_Angeles" };
  assert.equal(scheduler.installScheduler(config, paths, { ...base, now: new Date("2026-01-03T17:00:00Z"), schtasksExec }).backend, "windows-task");
  const previous = [...tasks];
  const report = scheduler.refreshSchedulerOnDrift(config, paths, { ...base, now: new Date("2026-07-03T17:00:00Z"),
    schtasksExec(args) {
      if (args[0] === "/Create" && args.includes("/XML") && fs.readFileSync(args[args.indexOf("/XML") + 1]!, "utf16le").includes("T03:00:00")) throw new Error("registration failed");
      return schtasksExec(args);
    },
  });
  assert.equal(report.available, true);
  assert.equal(report.refreshAttempted, true);
  assert.equal(report.refreshed, false);
  assert.match(report.warnings.join("\n"), /registration failed/);
  assert.ok(report.tasks.some((task) => task.scheduleDrift));
  assert.deepEqual([...tasks], previous);
});

test("v2 Electron drift refresh refuses missing Node, repairs task actions, and doctor flags a remaining Paseo action", async (t) => {
  const { paths, config } = fixture(t);
  config.schemaVersion = 2;
  config.syncModel!.push.enabled = false;
  const { tasks, calls, schtasksExec } = windowsFixture();
  const node = process.execPath;
  const host = path.join(paths.homeDir, "Paseo.exe");
  const cliEntryPath = path.join(paths.homeDir, "core", "dist", "cli.js");
  const installed = path.join(paths.evolverHome, "core", "install-meta.json");
  const opts = { platform: "win32" as const, hostTimezone: "America/Los_Angeles", schtasksExec, cliEntryPath };
  const winter = { ...opts, now: new Date("2026-01-03T17:00:00Z") };
  const summer = { ...opts, now: new Date("2026-07-03T17:00:00Z") };
  assert.equal(scheduler.installScheduler(config, paths, winter).tasks!.length, 3);
  for (const [name, xml] of tasks) tasks.set(name, xml.replace(node, host));
  const original = new Map(tasks);
  const envKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const oldPath = process.env[envKey];
  const oldExec = Object.getOwnPropertyDescriptor(process, "execPath")!;
  const oldElectron = Object.getOwnPropertyDescriptor(process.versions, "electron");
  try {
    Object.defineProperty(process, "execPath", { value: host });
    Object.defineProperty(process.versions, "electron", { configurable: true, value: "42.0.0" });
    process.env[envKey] = paths.homeDir;
    calls.length = 0;
    assert.throws(() => scheduler.refreshSchedulerOnDrift(config, paths, summer), /No standalone Node/);
    assert.deepEqual(tasks, original);
    assert.ok(calls.every(([operation]) => operation === "/Query"));
    assert.equal(fs.existsSync(installed), false);
    assert.equal(fs.existsSync(paths.runtimeFile), false);

    fs.mkdirSync(path.dirname(installed), { recursive: true });
    const meta = JSON.stringify({ schemaVersion: 1, nodeExecPath: node });
    fs.writeFileSync(installed, meta);
    const unhealthy = await runDoctor(config, paths, { pathEnv: "", skipPushCheck: true, scheduler: winter });
    assert.equal(unhealthy.checks.find((entry) => entry.name === "scheduler")?.status, "fail");
    assert.match(unhealthy.checks.find((entry) => entry.name === "scheduler")?.detail ?? "", /Paseo\.exe.*expected standalone Node/);
    const refreshed = scheduler.refreshSchedulerOnDrift(config, paths, summer);
    assert.equal(refreshed.refreshed, true, refreshed.warnings.join("\n"));
    assert.equal(recordRuntimeMetadata(paths, { cliEntryPath, packageVersion: "fixture" }).nodeExecPath, node);
    for (const xml of tasks.values()) {
      assert.ok(xml.includes("<Command>" + node + "</Command>"));
      assert.doesNotMatch(xml, /Paseo\.exe/i);
    }
    assert.equal(JSON.parse(fs.readFileSync(paths.runtimeFile, "utf8")).nodeExecPath, node);
    assert.equal(fs.readFileSync(installed, "utf8"), meta);
  } finally {
    Object.defineProperty(process, "execPath", oldExec);
    if (oldElectron) Object.defineProperty(process.versions, "electron", oldElectron);
    else Reflect.deleteProperty(process.versions, "electron");
    if (oldPath === undefined) delete process.env[envKey];
    else process.env[envKey] = oldPath;
  }
});

test("launchd converts the schedule into host calendar slots and preserves unloaded jobs when refreshing", (t) => {
  const { paths, config } = fixture(t);
  config.syncModel!.push.enabled = false;
  config.schedule.weeklyEvolveCron = "10 1 * * 0";
  const labels = ["com.agent-evolver.sync", "com.agent-evolver.evolve-daily", "com.agent-evolver.evolve-weekly"];
  const loaded = new Set<string>();
  const disabled = new Set<string>();
  const calls: string[][] = [];
  const launchAgentsDir = path.join(paths.homeDir, "agents");
  const opts = { platform: "darwin" as const, hostTimezone: "America/Los_Angeles", launchAgentsDir,
    launchctlExec(args: string[]) {
      calls.push(args);
      const [action, argument] = args;
      if (action === "print-disabled") return [...disabled].map((label) => `"${label}" => disabled`).join("\n");
      if (action === "list") {
        if (argument === undefined) return "";
        if (!loaded.has(argument)) throw new Error("not loaded");
        return argument;
      }
      if (action === "enable" || action === "disable") {
        const label = argument!.split("/").at(-1)!;
        if (action === "enable") disabled.delete(label);
        else disabled.add(label);
        return "";
      }
      const label = path.basename(args.at(-1)!, ".plist");
      if (action === "load") loaded.add(label);
      else if (action === "unload") loaded.delete(label);
      else assert.fail(`Unexpected launchctl action ${action}`);
      return "";
    },
  };
  const winter = { ...opts, now: new Date("2026-01-03T17:00:00Z") };
  assert.equal(scheduler.installScheduler(config, paths, winter).filesWritten.length, 3);
  const weekly = path.join(launchAgentsDir, labels[2]! + ".plist");
  const sync = path.join(launchAgentsDir, labels[0]! + ".plist");
  assert.match(fs.readFileSync(weekly, "utf8"), /<key>Hour<\/key><integer>9<\/integer>.*<key>Weekday<\/key><integer>6<\/integer>/);
  assert.match(fs.readFileSync(sync, "utf8"), /<key>StartCalendarInterval<\/key>/);
  assert.doesNotMatch(fs.readFileSync(sync, "utf8"), /<key>StartInterval<\/key>/);
  assert.match(fs.readFileSync(sync, "utf8"), /launchd-sync-entry\.js<\/string>\s*<string>[^<]+<\/string>\s*<string>[^<]*cli\.js<\/string>/);
  assert.equal(scheduler.refreshSchedulerOnDrift(config, paths, winter).refreshAttempted, false);
  loaded.delete(labels[2]!);
  disabled.add(labels[2]!);
  calls.length = 0;
  const summer = { ...opts, now: new Date("2026-07-03T17:00:00Z") };
  assert.equal(scheduler.refreshSchedulerOnDrift(config, paths, summer).refreshed, true);
  assert.match(fs.readFileSync(weekly, "utf8"), /<key>Hour<\/key><integer>10<\/integer>.*<key>Weekday<\/key><integer>6<\/integer>/);
  assert.equal(loaded.has(labels[2]!), false);
  assert.equal(disabled.has(labels[2]!), true);
  assert.ok(!calls.some((args) => args[0] === "load" && args.at(-1) === weekly));
});

test("launchd sync launcher passes the original arguments and returns the CLI exit status", (t) => {
  const { paths } = fixture(t);
  const entry = new URL("../dist/sync/scheduler/launchd-sync-entry.js", import.meta.url);
  const fixtureCli = path.join(paths.homeDir, "fixture cli.mjs");
  fs.writeFileSync(fixtureCli, "console.log(JSON.stringify([process.env.AGENT_EVOLVER_LAUNCHD_SYNC_ISOLATED, ...process.argv.slice(2)])); process.exitCode = 23;");
  const run = () => execFileSync(process.execPath, [fileURLToPath(entry), process.execPath, fixtureCli, "sync", "--trigger", "scheduler"], { encoding: "utf8" });
  assert.throws(run, (error: unknown) => {
    const exec = error as { status?: number; stdout?: string };
    assert.equal(exec.status, 23);
    assert.deepEqual(JSON.parse(exec.stdout ?? "null"), ["1", "sync", "--trigger", "scheduler"]);
    return true;
  });
});

test("explicit cron changes affect only their task group, while frequency changes preserve pause", (t) => {
  const { paths, config } = fixture(t);
  config.syncModel!.push.enabled = false;
  config.syncModel!.evolve.enabled = false;
  let table = "";
  const opts = { platform: "freebsd" as const, cronTimeZoneSupported: true,
    crontabRead: () => table, crontabWrite: (text: string) => { table = text; } };
  assert.equal(scheduler.installScheduler(config, paths, opts).cronLines.length, 1);
  assert.doesNotMatch(table, /evolve --mode/);
  const enabled = structuredClone(config);
  enabled.syncModel!.evolve.enabled = true;
  assert.equal(scheduler.applySchedulerConfig(config, enabled, paths, opts).ok, true);
  assert.match(table, /^50 23 \* \* \* .*evolve --mode daily/m);
  assert.match(table, /^50 23 \* \* 6 .*evolve --mode weekly/m);
  const stopped = structuredClone(enabled);
  stopped.syncModel!.pull.enabled = false;
  const evolution = table.split("\n").filter((line) => line.includes("evolve --mode"));
  assert.equal(scheduler.applySchedulerConfig(enabled, stopped, paths, opts).ok, true);
  assert.match(table, /^# 0 \*\/6 \* \* \* .*sync --quiet/m);
  const slower = structuredClone(stopped);
  slower.schedule.syncCron = "17 */12 * * *";
  assert.equal(scheduler.applySchedulerConfig(stopped, slower, paths, opts).ok, true);
  assert.match(table, /^# 17 \*\/12 \* \* \* .*sync --quiet/m);
  assert.deepEqual(table.split("\n").filter((line) => line.includes("evolve --mode")), evolution);
});

test("cron does not acknowledge a configuration change when the table fails read-back", (t) => {
  const { paths, config } = fixture(t);
  config.syncModel!.evolve.enabled = false;
  let table = "";
  const opts = { platform: "freebsd" as const, cronTimeZoneSupported: true,
    crontabRead: () => table, crontabWrite: (text: string) => { table = text; } };
  assert.equal(scheduler.installScheduler(config, paths, opts).backend, "cron");
  const before = table;
  const next = structuredClone(config);
  next.syncModel!.evolve.enabled = true;
  const report = scheduler.applySchedulerConfig(config, next, paths, { ...opts, crontabWrite() {} });
  assert.equal(report.ok, false);
  assert.match(report.warnings.join("\n"), /回读的 crontab 与计划不一致/);
  assert.equal(table, before);
});
