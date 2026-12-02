import assert from "node:assert/strict";
import child from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createDefaultConfig } from "../dist/config.js";
import { resolvePaths } from "../dist/paths.js";
import {
  checkSchedulerHealth, installScheduler, isSandboxedHome, uninstallScheduler,
} from "../dist/sync/scheduler.js";
import type { LintResult, VersionScorecard } from "../src/types.js";

const CLI = path.resolve(import.meta.dirname, "../dist/cli.js");
const DATE = "2026-03-08";
const ALLOW_HOST = "AGENT_EVOLVER_ALLOW_SANDBOX_HOST_SCHEDULER";
const NO_REMOVALS = { removedUnitFiles: [], cronCleaned: false, removedPlistFiles: [], removedTasks: [] };
const SCHEDULER_CALL = "Unexpected host scheduler call";
const CLI_PRELOAD = "data:text/javascript," + encodeURIComponent(`
  import child from "node:child_process";
  import { syncBuiltinESMExports } from "node:module";
  const original = child.execFileSync;
  child.execFileSync = (file, ...args) => {
    if (!["systemctl", "crontab", "launchctl", "schtasks"].includes(file)) return original(file, ...args);
    process.stderr.write(${JSON.stringify(SCHEDULER_CALL)} + ": " + file + "\\n");
    throw new Error(${JSON.stringify(SCHEDULER_CALL)});
  };
  syncBuiltinESMExports();
`);

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-safety-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: root, evolverHome: path.join(root, ".agent-evolver") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  return { root, paths, config };
}

type Tree = { [name: string]: Buffer | Tree };

function snapshotTree(dir: string): Tree {
  return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return [entry.name, snapshotTree(file)];
    assert.ok(entry.isFile(), `Unexpected entry type: ${entry.name}`);
    return [entry.name, fs.readFileSync(file)];
  }));
}

function interceptHostExecutors(t: TestContext) {
  const allow = process.env[ALLOW_HOST];
  delete process.env[ALLOW_HOST];
  // Intercept below SchedulerOptions so a regression cannot reach the actual scheduler.
  const exec = t.mock.method(child, "execFileSync", () => { throw new Error(SCHEDULER_CALL); });
  syncBuiltinESMExports();
  t.after(() => {
    exec.mock.restore();
    syncBuiltinESMExports();
    if (allow !== undefined) process.env[ALLOW_HOST] = allow;
  });
  return exec.mock;
}

function cliFixture(t: TestContext) {
  const { root, paths } = fixture(t);
  fs.mkdirSync(paths.evolverHome);
  fs.writeFileSync(paths.configFile, '{"schedule":{"timezone":"UTC"}}\n');
  const env = {
    ...process.env,
    AGENT_EVOLVER_TEST_HOME: root,
    AGENT_EVOLVER_HOME: paths.evolverHome,
    [ALLOW_HOST]: "0",
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const run = (...args: string[]) => {
    const result = child.spawnSync(process.execPath, ["--import", CLI_PRELOAD, CLI, ...args], {
      cwd: root, env, encoding: "utf8", timeout: 30_000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stderr, new RegExp(SCHEDULER_CALL));
    return result;
  };
  return { root, paths, run };
}

test("sandbox detection compares normalized home paths even when scheduled jobs set TEST_HOME", (t) => {
  const { paths } = fixture(t);
  assert.equal(isSandboxedHome(paths), true);

  const previous = process.env.AGENT_EVOLVER_TEST_HOME;
  const home = os.homedir();
  process.env.AGENT_EVOLVER_TEST_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_EVOLVER_TEST_HOME;
    else process.env.AGENT_EVOLVER_TEST_HOME = previous;
  });
  const hostPaths = resolvePaths({ evolverHome: paths.evolverHome });
  assert.equal(isSandboxedHome(hostPaths), false);
  assert.equal(isSandboxedHome({ ...hostPaths, homeDir: `${home}${path.sep}.${path.sep}` }), false);
  if (process.platform === "win32") {
    const changedCase = home === home.toUpperCase() ? home.toLowerCase() : home.toUpperCase();
    assert.notEqual(changedCase, home);
    assert.equal(isSandboxedHome({ ...hostPaths, homeDir: changedCase }), false);
  }
});

test("sandbox scheduler defaults are never executed and empty homes stay empty on every platform", (t) => {
  const exec = interceptHostExecutors(t);
  for (const platform of ["win32", "linux", "darwin"] as const) {
    const { root, paths, config } = fixture(t);
    const installed = installScheduler(config, paths, { platform });
    assert.equal(installed.backend, "none", platform);
    assert.deepEqual(installed.filesWritten, []);
    assert.deepEqual(installed.cronLines, []);
    assert.ok(installed.warnings.some((warning) => warning.includes("for sandboxed home")), platform);
    assert.deepEqual(uninstallScheduler(paths, { platform }), NO_REMOVALS);
    const health = checkSchedulerHealth(config, { platform, paths });
    assert.equal(health.backend, "none", platform);
    assert.equal(health.ok, false, platform);
    assert.deepEqual(snapshotTree(root), {});
    assert.equal(exec.callCount(), 0, platform);
  }
});

test("scheduler auto-uninstall on Linux ignores an injected Windows executor", (t) => {
  const { paths } = fixture(t);
  const exec = interceptHostExecutors(t);
  const forbidden = t.mock.fn(() => { throw new Error(SCHEDULER_CALL); });
  assert.deepEqual(uninstallScheduler(paths, { platform: "linux", schtasksExec: forbidden }), NO_REMOVALS);
  assert.equal(forbidden.mock.callCount(), 0);
  assert.equal(exec.callCount(), 0);
});

test("sandbox scheduler health skips host probes but uninstall still removes local units and plists", (t) => {
  const exec = interceptHostExecutors(t);
  const { root, paths, config } = fixture(t);
  const systemd = installScheduler(config, paths, { platform: "linux", systemctlExec: () => "" });
  const launchd = installScheduler(config, paths, { platform: "darwin", launchctlExec: () => "" });
  assert.equal(systemd.filesWritten.length, 6);
  assert.equal(launchd.filesWritten.length, 3);
  const before = snapshotTree(root);
  for (const [platform, backend, tool] of [["linux", "systemd", "systemctl"], ["darwin", "launchd", "launchctl"]] as const) {
    const health = checkSchedulerHealth(config, { platform, paths });
    assert.equal(health.backend, backend);
    assert.equal(health.ok, false);
    assert.ok(health.details.includes(`${tool} probe skipped in sandboxed home`));
  }
  assert.deepEqual(snapshotTree(root), before);
  assert.deepEqual(uninstallScheduler(paths, { platform: "linux" }), { ...NO_REMOVALS, removedUnitFiles: systemd.filesWritten });
  assert.ok(launchd.filesWritten.every((file) => fs.existsSync(file)));
  assert.deepEqual(uninstallScheduler(paths, { platform: "darwin" }), { ...NO_REMOVALS, removedPlistFiles: launchd.filesWritten });
  assert.ok([...systemd.filesWritten, ...launchd.filesWritten].every((file) => !fs.existsSync(file)));
  assert.equal(exec.callCount(), 0);
});

test("CLI eval dry-run returns a scorecard without writing metrics, logs, runtime, or other files", (t) => {
  const { root, paths, run } = cliFixture(t);
  const before = snapshotTree(root);
  for (const flag of [["--dry-run"], ["--dry-run=true"], ["--dry-run=1"], ["--dry-run", "true"], ["--dry-run", "1"]]) {
    const result = run("eval", ...flag, "--date", DATE);
    assert.equal(result.status, 0, result.stderr);
    const scorecard = JSON.parse(result.stdout) as VersionScorecard;
    assert.equal(scorecard.date, DATE);
    assert.equal(scorecard.totalSessionsScanned, 0);
    assert.equal(scorecard.rollbackDecision.shouldRollback, false);
    for (const file of [paths.evalsDir, paths.runsLogFile, paths.runtimeFile]) assert.equal(fs.existsSync(file), false);
    assert.deepEqual(snapshotTree(root), before);
  }
});

test("CLI global dry-run leaves directory positionals intact and accepts explicit false forms", (t) => {
  const { root, paths, run } = cliFixture(t);
  const pack = path.join(root, "fixture-pack");
  fs.mkdirSync(pack);
  fs.writeFileSync(path.join(pack, "CORE.md"), "# Fixture\n");
  const before = snapshotTree(root);
  const lint = run("lint", "--dry-run", pack);
  assert.equal(lint.status, 1, lint.stderr);
  const missing = (JSON.parse(lint.stdout) as LintResult).issues.filter((issue) => issue.code === "MISSING_REQUIRED_FILE");
  assert.deepEqual(missing.map((issue) => issue.file), ["manifest.json", "CHANGELOG.md"]);
  assert.deepEqual(snapshotTree(root), before);

  const falseFlags = [["--dry-run=false"], ["--dry-run=0"], ["--no-dry-run"], ["--dry-run", "false"], ["--dry-run", "0"]];
  for (const flag of falseFlags) {
    const result = run("eval", ...flag, "--date", DATE);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.ok(fs.existsSync(path.join(paths.evalsDir, DATE + ".json")));
  assert.equal(fs.readFileSync(paths.runsLogFile, "utf8").trim().split("\n").length, falseFlags.length);
});

test("CLI rejects dry-run for every unsupported mutation before any write", async (t) => {
  const { root, run } = cliFixture(t);
  const project = path.join(root, "fixture-project");
  fs.mkdirSync(project);
  const cases: Array<[string, string[]]> = [
    ["init", ["--force"]],
    ["config", ["--set", "schedule.timezone=Etc/UTC"]],
    ["config", ["save"]],
    ["config", ["--reload-scheduler"]],
    ["subscribe", [path.join(root, "fixture-pack")]],
    ["scheduler install", []],
    ["scheduler uninstall", []],
    ["review apply", []],
    ["uninstall", []],
    ...["enable", "disable", "apply", "rollback", "uninstall"].map((sub): [string, string[]] => ["project " + sub, [project]]),
    ["rollback", ["--reason", "Fixture rollback"]],
    ["record-mistake", ["--summary", "Fixture incident"]],
  ];
  const before = snapshotTree(root);
  for (const [label, args] of cases) {
    await t.test([label, ...args.filter((arg) => arg.startsWith("--"))].join(" "), () => {
      const result = run(...label.split(" "), "--dry-run", ...args);
      assert.equal(result.status, 1, result.stdout || result.stderr);
      assert.equal(result.stderr.trim(), `Error: ${label} does not support --dry-run`);
      assert.deepEqual(snapshotTree(root), before);
    });
  }
});
