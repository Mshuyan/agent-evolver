import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createDefaultConfig } from "../dist/config.js";
import { resolvePaths } from "../dist/paths.js";
import { checkSchedulerHealth, installScheduler, uninstallScheduler } from "../dist/sync/scheduler.js";
import { systemdUserEnvironment } from "../dist/sync/scheduler/systemd.js";

function fixture(t: TestContext) {
  const temp = fs.realpathSync(os.tmpdir());
  const homeDir = fs.mkdtempSync(path.join(temp, "evolver-refresh-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(homeDir)), temp);
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  const paths = resolvePaths({ homeDir });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.schedule.dailyEvolveCron = "17 4 * * *";
  const cliEntryPath = path.join(homeDir, "current core", "cli.js");
  return { paths, config, cliEntryPath };
}

test("systemd recovers a trusted Linux user bus without changing existing variables", () => {
  const stat = (file: string) => ({
    uid: 1000, isDirectory: () => file === "/run/user/1000", isSocket: () => file === "/run/user/1000/bus",
  });
  const probe = { platform: "linux" as const, uid: 1000, stat };
  const env = { PATH: "/usr/bin" };
  assert.deepEqual(systemdUserEnvironment(env, probe),
    { ...env, XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" });
  assert.deepEqual(env, { PATH: "/usr/bin" });
  const customBus = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/custom/bus" };
  assert.deepEqual(systemdUserEnvironment(customBus, probe), { ...customBus, XDG_RUNTIME_DIR: "/run/user/1000" });
  const preset = { XDG_RUNTIME_DIR: "/custom", DBUS_SESSION_BUS_ADDRESS: "unix:path=/existing/bus" };
  assert.equal(systemdUserEnvironment(preset, { ...probe, stat: () => { throw new Error("must not probe"); } }), preset);
  assert.equal(systemdUserEnvironment({ XDG_RUNTIME_DIR: "" }, probe).XDG_RUNTIME_DIR, "");
  assert.equal(systemdUserEnvironment(env, { ...probe, platform: "win32" }), env);
  assert.equal(systemdUserEnvironment(env, { ...probe, uid: undefined }), env);
  for (const badStat of [
    (file: string) => ({ ...stat(file), uid: 0 }),
    (file: string) => ({ ...stat(file), isDirectory: () => false }),
    (file: string) => ({ ...stat(file), isSocket: () => false }),
    () => { throw new Error("missing path"); },
  ]) assert.equal(systemdUserEnvironment(env, { ...probe, stat: badStat }), env);
});

test("auto selects systemd with a recovered user bus and still reports unavailable for an invalid socket", (t) => {
  const { paths, config, cliEntryPath } = fixture(t);
  const dir = path.join(paths.homeDir, "bus-probe-units");
  let usableBus = false;
  const opts = { backend: "auto" as const, platform: "linux" as const, paths, systemdUserDir: dir, cliEntryPath,
    crontabRead: () => { throw new Error("no cron"); },
    crontabWrite: () => { throw new Error("must not write"); },
    systemctlExec(args: string[]) {
      const env = systemdUserEnvironment({}, {
        platform: "linux", uid: 1000,
        stat: (file) => ({ uid: 1000, isDirectory: () => !file.endsWith("/bus"), isSocket: () => usableBus }),
      });
      if (!env.XDG_RUNTIME_DIR || !env.DBUS_SESSION_BUS_ADDRESS) throw new Error("user bus unavailable");
      return args[0] === "is-enabled" ? "enabled" : args[0] === "is-active" ? "active" : "";
    } };
  const bad = installScheduler(config, paths, opts);
  assert.equal(bad.backend, "none");
  assert.match(bad.warnings.join("\n"), /user bus unavailable/);
  assert.equal(checkSchedulerHealth(config, opts).backend, "none");
  usableBus = true;
  assert.equal(installScheduler(config, paths, opts).backend, "systemd");
  assert.equal(checkSchedulerHealth(config, opts).ok, true);
  const refreshed = installScheduler(config, paths, { ...opts, refreshExisting: true,
    crontabRead: () => { throw Object.assign(new Error("crontab unavailable"), { code: "ENOENT" }); },
  });
  assert.equal(refreshed.backend, "systemd");
  assert.deepEqual(refreshed.warnings, []);
  usableBus = false;
  assert.equal(checkSchedulerHealth(config, opts).ok, false);
});

test("systemd installation enables linger only when needed and reports failures without blocking", (t) => {
  const { paths, config, cliEntryPath } = fixture(t);
  for (const scenario of ["enable", "denied", "already"] as const) {
    let enabled = scenario === "already";
    const calls: string[][] = [];
    const opts = {
      platform: "linux" as const, backend: "systemd" as const, paths, cliEntryPath,
      systemdUserDir: path.join(paths.homeDir, scenario),
      systemctlExec: (args: string[]) => args[0] === "is-enabled" ? "enabled" : "",
      loginctlUser: "fixture-user",
      loginctlExec(args: string[]) {
        calls.push(args);
        if (args[0] === "show-user") return enabled ? "Linger=yes\n" : "Linger=no\n";
        if (scenario === "denied") throw new Error("polkit denied");
        enabled = true;
        return "";
      },
    };
    const result = installScheduler(config, paths, opts);
    assert.equal(result.backend, "systemd");
    assert.deepEqual(calls, [
      ["show-user", "fixture-user", "-p", "Linger"],
      ...(scenario === "already" ? [] : [["enable-linger", "fixture-user"]]),
    ]);
    if (scenario === "denied") assert.match(result.warnings.join("\n"), /未开启 linger.*sudo loginctl enable-linger fixture-user/);
    else assert.deepEqual(result.warnings, []);
    calls.length = 0;
    assert.ok(checkSchedulerHealth(config, opts).details.includes("systemd linger：" + (enabled ? "已开启" : "未开启")));
    assert.deepEqual(calls, [["show-user", "fixture-user", "-p", "Linger"]]);
  }
});

test("scheduler health distinguishes an available but empty backend from all backends unavailable", (t) => {
  const { paths, config } = fixture(t);
  let bus = true;
  const opts = {
    paths, platform: "linux" as const,
    systemctlExec(args: string[]) {
      assert.equal(args[0], "list-timers");
      if (!bus) throw new Error("user bus unavailable");
      return "";
    },
    crontabRead() { throw new Error("crontab missing"); },
  };
  const paused = checkSchedulerHealth(config, opts);
  assert.equal(paused.backend, "none");
  assert.equal(paused.available, true);
  assert.equal(paused.ok, false);
  assert.equal(paused.unavailableReason, undefined);
  bus = false;
  const missing = checkSchedulerHealth(config, opts);
  assert.equal(missing.backend, "none");
  assert.equal(missing.platform, "linux");
  assert.equal(missing.available, false);
  assert.match(missing.unavailableReason ?? "", /systemd.*user bus unavailable.*cron.*crontab missing/);
});

const sync = "\\AgentEvolver\\Sync";
const daily = "\\AgentEvolver\\EvolveDaily";
const weekly = "\\AgentEvolver\\EvolveWeekly";
const xml = (enabled: boolean, command: string) =>
  `<Task><Settings><Enabled>${enabled}</Enabled></Settings><Actions><Exec><Arguments>${command}</Arguments></Exec></Actions></Task>`;

test("Windows upgrade refreshes only existing tasks and preserves each Enabled state; uninstall removes both", (t) => {
  const { paths, config, cliEntryPath } = fixture(t);
  const tasks = new Map([[sync, xml(true, "old sync")], [daily, xml(false, "old daily")]]);
  const calls: string[][] = [];
  const opts = { refreshExisting: true, platform: "win32" as const, cliEntryPath,
    schtasksExec(args: string[]) {
      calls.push(args);
      const name = args[args.indexOf("/TN") + 1]!;
      if (args[0] === "/Query") {
        const task = tasks.get(name);
        if (!task) throw new Error("missing task");
        return task;
      }
      if (args[0] === "/Create") {
        assert.notEqual(name, weekly);
        tasks.set(name, xml(true, args[args.indexOf("/TR") + 1]!));
      } else if (args[0] === "/Change") {
        assert.deepEqual(args, ["/Change", "/TN", daily, "/DISABLE"]);
        tasks.set(name, tasks.get(name)!.replace("<Enabled>true", "<Enabled>false"));
      } else if (args[0] === "/Delete") {
        if (!tasks.delete(name)) throw new Error("missing task");
      }
      return "";
    } };
  const result = installScheduler(config, paths, opts);
  assert.deepEqual(result.tasks, [sync, daily]);
  assert.deepEqual(result.warnings, []);
  assert.ok(tasks.get(sync)!.includes("<Enabled>true</Enabled>") && tasks.get(sync)!.includes(cliEntryPath));
  assert.ok(tasks.get(daily)!.includes("<Enabled>false</Enabled>") && tasks.get(daily)!.includes(cliEntryPath));
  assert.ok(calls.some((args) => args[0] === "/Create" && args.includes("04:17")));
  assert.deepEqual(uninstallScheduler(paths, opts).removedTasks, [sync, daily]);
  assert.equal(tasks.size, 0);
  const before = calls.length;
  assert.equal(installScheduler(config, paths, opts).backend, "none");
  assert.ok(calls.slice(before).every((args) => args[0] === "/Query"));
});

test("Windows restores original XML and warns when restoring a paused task fails", (t) => {
  const { paths, config, cliEntryPath } = fixture(t);
  const before = new Map([[sync, xml(true, "original sync")], [daily, xml(false, "original daily")]]);
  const tasks = new Map(before);
  const restored: string[] = [];
  const result = installScheduler(config, paths, { refreshExisting: true, platform: "win32", cliEntryPath,
    schtasksExec(args) {
      const name = args[args.indexOf("/TN") + 1]!;
      if (args[0] === "/Query") {
        if (!tasks.has(name)) throw new Error("not found");
        return tasks.get(name)!;
      }
      if (args[0] === "/Change") throw new Error("paused restore failed");
      if (args.includes("/XML")) {
        const body = fs.readFileSync(args[args.indexOf("/XML") + 1]!, "utf16le");
        tasks.set(name, body.slice(body.indexOf("<Task>")));
        restored.push(name);
      } else {
        assert.equal(args[0], "/Create");
        tasks.set(name, xml(true, "changed"));
      }
      return "";
    },
  });
  assert.equal(result.backend, "none");
  assert.deepEqual(tasks, before);
  assert.deepEqual(restored, [sync, daily]);
  assert.match(result.warnings.join("\n"), /未能刷新.*已保留原条目或尝试回滚.*paused restore failed/);
});

test("cron refresh preserves paused lines and unrelated entries, does not add jobs, and restores the old table on failure", (t) => {
  const { paths, config, cliEntryPath } = fixture(t);
  const old = "0 8 * * * echo user\n# AGENT-EVOLVER:BEGIN\nCRON_TZ=UTC\n" +
    "0 */6 * * * '/old/core/cli.js' sync --quiet --trigger scheduler\n" +
    "# Notes about how to run evolve --mode daily\n" +
    "# 0 3 * * * '/old/core/cli.js' evolve --mode daily --trigger scheduler\n# AGENT-EVOLVER:END\n";
  let table = old;
  let fail = true;
  const opts = { refreshExisting: true, platform: "linux" as const, backend: "cron" as const, cliEntryPath,
    crontabRead: () => table,
    crontabWrite(next: string) { table = next; if (fail) { fail = false; throw new Error("write failed"); } },
  };
  assert.match(installScheduler(config, paths, opts).warnings.join("\n"), /定时任务.*回滚.*write failed/);
  assert.equal(table, old);
  const result = installScheduler(config, paths, opts);
  assert.equal(result.cronLines.length, 2);
  assert.match(table, /^0 8 \* \* \* echo user/m);
  assert.match(table, /^# 17 4 \* \* \*/m);
  assert.match(table, /^# Notes about how to run evolve --mode daily$/m);
  assert.equal((table.match(/current core/g) ?? []).length, 2);
  assert.doesNotMatch(table, /weekly|\/old\/core/);
  assert.equal(uninstallScheduler(paths, opts).cronCleaned, true);
  assert.equal(table, "0 8 * * * echo user\n");
  assert.equal(installScheduler(config, paths, opts).backend, "none");
  assert.equal(table, "0 8 * * * echo user\n");
});

test("systemd refresh keeps enabled and active states separate and rolls back failed restart", (t) => {
  const { paths, config, cliEntryPath } = fixture(t);
  const dir = path.join(paths.homeDir, "systemd");
  fs.mkdirSync(dir);
  const syncName = "agent-evolver-sync", dailyName = "agent-evolver-daily";
  for (const name of [syncName, dailyName]) {
    for (const ext of ["service", "timer"]) fs.writeFileSync(path.join(dir, name + "." + ext), "previous " + name + ext);
  }
  const calls: string[][] = [];
  let fail = true;
  const opts = { refreshExisting: true, platform: "linux" as const, backend: "systemd" as const,
    systemdUserDir: dir, cliEntryPath, systemctlExec(args: string[]) {
      calls.push(args);
      const enabled = args[1] === syncName + ".timer";
      if (args[0] === "is-enabled") return enabled ? "enabled" : "disabled";
      if (args[0] === "is-active") return enabled ? "active" : "inactive";
      if (args[0] === "restart" && fail) { fail = false; throw new Error("restart failed"); }
      return "";
    },
  };
  assert.match(installScheduler(config, paths, opts).warnings.join("\n"), /定时任务.*回滚.*restart failed/);
  assert.equal(fs.readFileSync(path.join(dir, syncName + ".service"), "utf8"), "previous " + syncName + "service");
  calls.splice(0);
  assert.equal(installScheduler(config, paths, opts).filesWritten.length, 4);
  assert.ok(path.isAbsolute(process.execPath) && path.isAbsolute(cliEntryPath));
  assert.ok(fs.readFileSync(path.join(dir, syncName + ".service"), "utf8")
    .includes('ExecStart="' + process.execPath + '" "' + cliEntryPath + '" sync --quiet --trigger scheduler'));
  assert.match(fs.readFileSync(path.join(dir, dailyName + ".timer"), "utf8"), /04:17/);
  assert.deepEqual(calls.filter((args) => ["restart", "enable", "start"].includes(args[0]!)), [["restart", syncName + ".timer"]]);
  assert.equal(fs.existsSync(path.join(dir, "agent-evolver-weekly.timer")), false);
});

test("launchd refresh preserves the disabled override and unloaded state, and uninstall removes an orphaned job", (t) => {
  const { paths, config, cliEntryPath } = fixture(t);
  const dir = path.join(paths.homeDir, "LaunchAgents");
  fs.mkdirSync(dir);
  const syncLabel = "com.agent-evolver.sync", dailyLabel = "com.agent-evolver.evolve-daily";
  for (const label of [syncLabel, dailyLabel]) fs.writeFileSync(path.join(dir, label + ".plist"), "old plist");
  const loaded = new Set([syncLabel]);
  const disabled = new Set([dailyLabel]);
  const calls: string[][] = [];
  const opts = { refreshExisting: true, platform: "darwin" as const, backend: "launchd" as const,
    launchAgentsDir: dir, cliEntryPath, launchctlExec(args: string[]) {
      calls.push(args);
      if (args[0] === "print-disabled") return [...disabled].map((name) => `"${name}" => disabled`).join("\n");
      if (args[0] === "list") {
        if (!loaded.has(args[1]!)) throw Object.assign(new Error("Could not find service"), { status: 113 });
        return "loaded";
      }
      if (args[0] === "bootout") loaded.delete(args[1]!.split("/").at(-1)!);
      const label = path.basename(args.at(-1)!, ".plist");
      if (args[0] === "unload") loaded.delete(label);
      if (args[0] === "load") loaded.add(label);
      return "";
    },
  };
  const result = installScheduler(config, paths, opts);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.filesWritten.length, 2);
  assert.deepEqual(loaded, new Set([syncLabel]));
  assert.deepEqual(disabled, new Set([dailyLabel]));
  assert.ok(fs.readFileSync(path.join(dir, dailyLabel + ".plist"), "utf8").includes(cliEntryPath));
  assert.deepEqual(calls.filter((args) => args[0] === "load").map((args) => path.basename(args.at(-1)!)), [syncLabel + ".plist"]);
  fs.unlinkSync(path.join(dir, syncLabel + ".plist"));
  assert.deepEqual(uninstallScheduler(paths, opts).removedPlistFiles, [path.join(dir, dailyLabel + ".plist")]);
  assert.equal(loaded.size, 0);
  assert.ok(calls.some((args) => args[0] === "bootout" && args[1]!.endsWith("/" + syncLabel)));
});
