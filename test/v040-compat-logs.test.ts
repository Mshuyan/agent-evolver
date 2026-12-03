import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { EvolverConfig, RunLogEntry, RunnerSpec, RuntimeMetadata } from "../src/types.ts";
import { applyConfigPatch, createDefaultConfig, detectDefaultRunner } from "../dist/config.js";
import { invokeRunner } from "../dist/evolve/runners.js";
import { resolvePaths } from "../dist/paths.js";
import { commandExists, execCliSync, findExecutable, unwrapWindowsCmdShim } from "../dist/utils/proc.js";
import { appendRunLog, readRunLogs, resolveRunTrigger } from "../dist/utils/run-log.js";

const CLI = path.resolve(import.meta.dirname, "../dist/cli.js");
const PKG_VERSION = (JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")) as { version: string }).version;

function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-v040-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, paths: resolvePaths({ homeDir: home, evolverHome: path.join(home, "evolver") }) };
}

function write(file: string, contents: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, "utf8");
  return file;
}

function stubEnv(t: TestContext, name: string, value?: string): void {
  const previous = process.env[name];
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("PATH lookup respects PATHEXT, file type and POSIX mode without running which", (t) => {
  const { home } = fixture(t);
  const bin = path.join(home, "bin space");
  const mockCmd = write(path.join(bin, "opencode.cmd"), "@echo off\r\n");
  const upper = write(path.join(bin, "runner.XYZ"), "fixture");
  fs.mkdirSync(path.join(bin, "folder.CMD"));
  const windows = { platform: "win32" as const, pathEnv: path.join(home, "absent") + ";" + bin, pathExt: ".XYZ;.CMD" };
  assert.equal(findExecutable("opencode", windows)?.toLowerCase(), mockCmd.toLowerCase());
  assert.equal(findExecutable(path.join(bin, "runner"), windows), upper);
  assert.equal(findExecutable("folder", windows), null);
  assert.equal(findExecutable("missing", windows), null);

  const nativePosix = write(path.join(bin, "opencode"), "#!/bin/sh\nexit 0\n");
  const posix = { platform: "linux" as const, pathEnv: bin };
  if (process.platform !== "win32") {
    fs.chmodSync(nativePosix, 0o644);
    assert.equal(findExecutable("opencode", posix), null);
    fs.chmodSync(nativePosix, 0o755);
    assert.equal(findExecutable("opencode", posix), nativePosix);
  }
  const marker = path.join(home, "which-was-run");
  const trap = write(path.join(bin, "which"), "#!/bin/sh\n: > \"$FIXTURE_WHICH_MARKER\"\nexit 1\n");
  if (process.platform !== "win32") fs.chmodSync(trap, 0o755);
  stubEnv(t, "FIXTURE_WHICH_MARKER", marker);
  stubEnv(t, "PATH", bin);
  assert.equal(commandExists("opencode"), true);
  assert.equal(detectDefaultRunner().adapter, "opencode-cli");
  assert.equal(fs.existsSync(marker), false);
});

test("npm JS shims and a native Windows batch fallback transport arguments", (t) => {
  const { home } = fixture(t);
  const bin = path.join(home, "bin space & fixture");
  const argvScript = "console.log(JSON.stringify(process.argv.slice(2)));";
  const js = write(path.join(bin, "node_modules", "cli-fixture", "bin", "cli.cjs"), argvScript);
  const old = write(path.join(bin, "old.cmd"),
    '@"%~dp0\\node.exe" "%~dp0\\node_modules\\cli-fixture\\bin\\cli.cjs" %*\r\n');
  const modern = write(path.join(bin, "modern.cmd"),
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\cli-fixture\\bin\\cli.cjs" %*\r\n');
  const normal = write(path.join(bin, "plain wrapper.bat"),
    '@echo off\r\n"' + process.execPath + '" "%~dp0node_modules\\cli-fixture\\bin\\cli.cjs" %*\r\n');
  const missing = write(path.join(bin, "missing.cmd"),
    '@node "%dp0%\\node_modules\\missing-fixture\\cli.js" %*\r\n');
  for (const shim of [old, modern, js]) {
    assert.deepEqual(unwrapWindowsCmdShim(shim), { command: process.execPath, prefixArgs: [js], viaShell: false });
  }
  assert.deepEqual(unwrapWindowsCmdShim(normal), {
    command: process.env.ComSpec || "cmd.exe", prefixArgs: ["/d", "/s", "/c", normal], viaShell: true,
  });
  assert.equal(unwrapWindowsCmdShim(missing).viaShell, true);
  assert.deepEqual(unwrapWindowsCmdShim(process.execPath), { command: process.execPath, prefixArgs: [], viaShell: false });
  const argv = ["plain", "two words", "", 'literal "quote"', "%PATH% ! ^ & | < >", "trailing \\", "示例"];
  assert.deepEqual(JSON.parse(execCliSync(modern, argv)), argv);
  assert.deepEqual(JSON.parse(execCliSync(js, argv)), argv);
  if (process.platform === "win32") {
    assert.deepEqual(JSON.parse(execCliSync(normal, argv)), argv);
    assert.throws(() => execCliSync(normal, ["x".repeat(8100)]), /batch command-line limit/);
  }
});

test("all five runner adapters isolate a non-Git caller and preserve short and long prompt transports", async (t) => {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const { home, paths } = fixture(t);
  const caller = path.join(home, "System32");
  fs.mkdirSync(caller);
  process.chdir(caller);
  assert.equal(fs.existsSync(path.join(caller, ".git")), false);
  const bin = path.join(home, "bin");
  const js = write(path.join(bin, "node_modules", "cli-fixture", "cli.cjs"), [
    'const args = process.argv.slice(2);',
    'const useStdin = args.includes("-") || (args[0] === "-p" && args[1] === "--output-format") ||',
    '  (args[0] === "run" && args.length === 5);',
    'console.log(JSON.stringify({ cwd: process.cwd(), args, input: useStdin ? require("node:fs").readFileSync(0, "utf8") : null }));',
  ].join("\n"));
  for (const cmd of ["claude", "agy", "opencode", "dsh", "codex"]) {
    if (process.platform === "win32") {
      write(path.join(bin, cmd + ".cmd"), '@node "%~dp0node_modules\\cli-fixture\\cli.cjs" %*\r\n');
    } else {
      const exe = write(path.join(bin, cmd), "#!" + process.execPath + "\nrequire(" + JSON.stringify(js) + ");\n");
      fs.chmodSync(exe, 0o755);
    }
  }
  stubEnv(t, "PATH", bin);
  const short = 'fixture "prompt" & words';
  const long = "示例 \"text\" & data\r\n".repeat(750); // Longer than cmd.exe permits.
  const adapters = [
    ["claude-cli", ["-p", short, "--output-format", "text", "--no-session-persistence", "--tools", "", "--disable-slash-commands", "--model", "fixture", "--effort", "high"], ["-p", "--output-format", "text", "--no-session-persistence", "--tools", "", "--disable-slash-commands", "--model", "fixture", "--effort", "high"]],
    ["antigravity-cli", ["-p", short, "--output-format", "text", "--disable-slash-commands", "--model", "fixture", "--effort", "high"], null],
    ["opencode-cli", ["run", "--model", "fixture", "--variant", "high", short], ["run", "--model", "fixture", "--variant", "high"]],
    ["dsh-cli", ["headless", short], ["headless", "-"]],
    ["codex-cli", ["exec", "-m", "fixture", "-c", 'model_reasoning_effort="high"', short], ["exec", "-m", "fixture", "-c", 'model_reasoning_effort="high"', "-"]],
  ] as const;
  for (const [adapter, shortArgs, stdinArgs] of adapters) {
    const spec: RunnerSpec = { adapter, model: "fixture", timeoutSeconds: 10, effort: "high" };
    const codexArgs = (cwd: string, args: readonly string[]) => adapter === "codex-cli"
      ? ["exec", "--cd", cwd, "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", ...args.slice(1)] : args;
    const a = JSON.parse(await invokeRunner(spec, short, { paths }));
    const b = JSON.parse(await invokeRunner(spec, long, { paths }));
    assert.deepEqual(a, { cwd: a.cwd, args: codexArgs(a.cwd, shortArgs), input: null });
    const useStdin = stdinArgs !== null;
    assert.deepEqual(b, {
      cwd: b.cwd,
      args: codexArgs(b.cwd, useStdin ? stdinArgs : shortArgs.map((arg) => arg === short ? long : arg)),
      input: useStdin ? long : null,
    });
    for (const cwd of [a.cwd, b.cwd]) {
      assert.equal(path.dirname(cwd), fs.realpathSync(path.join(paths.privateDir, "runner-work")));
      assert.notEqual(cwd, caller);
      assert.equal(fs.existsSync(cwd), false);
    }
    assert.notEqual(a.cwd, b.cwd);
  }
});

test("Windows OpenCode discovery prefers the POSIX path and isolates opted-in test homes", (t) => {
  const { home } = fixture(t);
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", descriptor));
  t.mock.method(os, "homedir", () => home);
  const localAppData = path.join(home, "local-data");
  stubEnv(t, "LOCALAPPDATA", localAppData);
  stubEnv(t, "AGENT_EVOLVER_TEST_HOME");
  const fallback = write(path.join(localAppData, "opencode", "opencode.db"), "");
  const standard = path.join(home, ".local", "share", "opencode", "opencode.db");
  assert.equal(resolvePaths().opencodeDb, fallback);
  assert.equal(resolvePaths({ homeDir: home }).opencodeDb, standard);
  process.env.AGENT_EVOLVER_TEST_HOME = home;
  assert.equal(resolvePaths().opencodeDb, standard);
  delete process.env.AGENT_EVOLVER_TEST_HOME;
  const appData = write(path.join(home, "AppData", "Local", "opencode", "opencode.db"), "");
  delete process.env.LOCALAPPDATA;
  assert.equal(resolvePaths().opencodeDb, appData);
  write(standard, "");
  process.env.LOCALAPPDATA = localAppData;
  assert.equal(resolvePaths().opencodeDb, standard);
});

test("run logs redact sensitive text, retain the newest 500 on overflow, and filter past corrupt lines", (t) => {
  const { paths } = fixture(t);
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.redaction.denylistPatterns = ["acme-corp"];
  const timestamp = "2026-01-01T00:00:00.000Z";
  const input = {
    startedAt: timestamp, finishedAt: timestamp, durationMs: 0,
    command: "sync", status: "ok", trigger: "cli", summary: "initial",
  } satisfies Omit<RunLogEntry, "id">;
  assert.deepEqual(readRunLogs(paths), { total: 0, entries: [] });
  const secret = "sk-fixtureonly00000000000";
  const sensitive = secret + " " + path.join(paths.homeDir, "private.txt") + " acme-corp";
  const redacted = appendRunLog(paths, config, { ...input, summary: sensitive, error: sensitive });
  assert.match(redacted.id, /^[0-9a-f]{12}$/);
  for (const value of [redacted.summary, redacted.error!]) {
    assert.doesNotMatch(value, /acme-corp|sk-fixture/);
    assert.ok(!value.includes(paths.homeDir));
    assert.match(value, /<REDACTED:SECRET_1>.*<HOME>.*<REDACTED:CUSTOM>/);
  }
  const first = fs.readFileSync(paths.runsLogFile, "utf8");
  assert.ok(!first.includes(secret) && !first.includes(paths.homeDir) && !first.includes("acme-corp"));
  fs.writeFileSync(paths.runsLogFile, first.repeat(600));
  appendRunLog(paths, config, { ...input, summary: "one", trigger: "paseo", status: "warn" });
  assert.equal(readRunLogs(paths).total, 500);
  appendRunLog(paths, config, { ...input, command: "evolve", summary: "unrelated" });
  fs.appendFileSync(paths.runsLogFile, "{ corrupt\nnull\n{}\npartial-without-newline");
  appendRunLog(paths, config, { ...input, summary: "two", trigger: "paseo", status: "warn" });
  const result = readRunLogs(paths, { limit: 1, command: "sync", trigger: "paseo", status: "warn" });
  assert.equal(result.total, 2);
  assert.deepEqual(result.entries.map((entry) => entry.summary), ["two"]);
  assert.equal(readRunLogs(paths, { limit: 1000 }).entries.length, 200);
  assert.equal(readRunLogs(paths, { limit: 0 }).entries.length, 1);
  assert.equal(readRunLogs(paths).entries.length, 50);
});

test("trigger resolution distinguishes explicit invalid values from an invalid environment default", (t) => {
  stubEnv(t, "AGENT_EVOLVER_TRIGGER", "hook");
  assert.equal(resolveRunTrigger(), "hook");
  assert.equal(resolveRunTrigger("paseo"), "paseo");
  assert.throws(() => resolveRunTrigger("bad"), /Invalid --trigger/);
  assert.throws(() => resolveRunTrigger(true), /Invalid --trigger/);
  process.env.AGENT_EVOLVER_TRIGGER = "bad";
  assert.equal(resolveRunTrigger(), "cli");
});

test("config patch validates every section, preserves unmodified nested fields, and refuses unknown keys", (t) => {
  const { paths } = fixture(t);
  const config = createDefaultConfig(paths, { detectRunner: false });
  const patch = {
    pack: { remoteUrl: null, branch: "stable", syncTtlHours: 2 },
    sources: { enabled: ["codex"], autoDetect: false, arcStitching: { maxGapMinutes: 45 } },
    targets: { enabled: ["shared-agents"], claudeMode: "claude-md", syncHooks: false },
    runner: { primary: { adapter: "mock", timeoutSeconds: 90 }, reviewer: { adapter: "mock", model: "fixture", timeoutSeconds: 15 } },
    schedule: { timezone: "UTC", syncCron: "0 */3 * * *" },
    publish: { mode: "review", autoGitCommitTag: false, autoGitPush: false },
    rollback: { immediateMinSessions: 0, windowMinDays: 3, windowMinSessions: 7 },
    redaction: { denylistPatterns: ["acme-corp"] },
    paseo: { enabled: "off", hostUrl: "https://example.invalid", pushOnlineHosts: false },
    projects: { defaultScope: "all", crossProjectPromoteMinProjects: 3 },
  };
  const changed = applyConfigPatch(config, JSON.stringify(patch));
  assert.deepEqual(changed.sources, { enabled: ["codex"], autoDetect: false, arcStitching: { enabled: true, maxGapMinutes: 45 } });
  assert.equal(changed.pack.localRepo, config.pack.localRepo);
  assert.equal(changed.pack.branch, "stable");
  assert.equal(changed.runner.primary.model, config.runner.primary.model);
  assert.deepEqual(changed.runner.reviewer, patch.runner.reviewer);
  assert.equal(changed.schedule.dailyEvolveCron, config.schedule.dailyEvolveCron);
  assert.deepEqual(changed.projects?.registered, config.projects?.registered);
  assert.equal(config.sources.arcStitching.maxGapMinutes, 30);
  assert.equal(applyConfigPatch(changed, '{"runner":{"reviewer":null}}').runner.reviewer, null);
  assert.equal(applyConfigPatch(changed, '{"pack":{"localRepo":"fixture-pack"}}').pack.localRepo, "fixture-pack");
  for (const [invalid, error] of [
    ["{", /Invalid --patch/],
    ["[]", /config patch/],
    ['{"schemaVersion":2}', /schemaVersion/],
    ['{"pack":{"localRepo":42}}', /pack.localRepo/],
    ['{"pack":{"syncTtlHours":0}}', /pack.syncTtlHours/],
    ['{"sources":{"enabled":["missing"]}}', /sources.enabled/],
    ['{"sources":{"arcStitching":{"enabled":0}}}', /sources.arcStitching.enabled/],
    ['{"targets":{"claudeMode":"missing"}}', /targets.claudeMode/],
    ['{"runner":{"primary":null}}', /runner.primary/],
    ['{"runner":{"primary":{"adapter":"missing"}}}', /runner.primary.adapter/],
    ['{"runner":{"primary":{"timeoutSeconds":0}}}', /runner.primary.timeoutSeconds/],
    ['{"runner":{"primary":{"credential":"example"}}}', /runner.primary.credential/],
    ['{"runner":{"fallback":{"adapter":"mock"}}}', /runner.fallback.model/],
    ['{"schedule":{"syncCron":5}}', /schedule.syncCron/],
    ['{"publish":{"autoGitPush":"false"}}', /publish.autoGitPush/],
    ['{"rollback":{"windowMinSessions":1.5}}', /rollback.windowMinSessions/],
    ['{"redaction":{"denylistPatterns":[42]}}', /redaction.denylistPatterns/],
    ['{"paseo":{"enabled":true}}', /paseo.enabled/],
    ['{"projects":{"crossProjectPromoteMinProjects":0}}', /projects.crossProjectPromoteMinProjects/],
    ['{"projects":{"registered":[]}}', /use the project commands/],
    ['{"projects":{"__proto__":{"registered":[]}}}', /projects.__proto__/],
  ] as const) assert.throws(() => applyConfigPatch(changed, invalid), error);
});

function runCli(paths: ReturnType<typeof resolvePaths>, args: string[], extraEnv?: NodeJS.ProcessEnv, preload?: string) {
  const env = {
    ...process.env, AGENT_EVOLVER_TRIGGER: "cli",
    AGENT_EVOLVER_TEST_HOME: paths.homeDir, AGENT_EVOLVER_HOME: paths.evolverHome, ...extraEnv,
  };
  return spawnSync(process.execPath, [...(preload ? ["--import", pathToFileURL(preload).href] : []), CLI, ...args], {
    env, timeout: 30_000, encoding: "utf8", windowsHide: true,
  });
}

function json<T>(result: ReturnType<typeof runCli>): T {
  assert.equal(result.status, 0, result.stderr || String(result.error ?? ""));
  return JSON.parse(result.stdout) as T;
}

function checkRuntime(paths: ReturnType<typeof resolvePaths>) {
  const metadata = JSON.parse(fs.readFileSync(paths.runtimeFile, "utf8")) as RuntimeMetadata;
  assert.deepEqual({ ...metadata, updatedAt: null }, {
    schemaVersion: 1, cliEntryPath: CLI, nodeExecPath: process.execPath,
    platform: process.platform, packageVersion: PKG_VERSION, updatedAt: null,
  });
  assert.ok(Number.isFinite(Date.parse(metadata.updatedAt)));
}

test("CLI keeps inspection and dry runs read-only, records runtime discovery on init/sync, and logs failures", (t) => {
  const { paths } = fixture(t);
  const run = (args: string[], env?: NodeJS.ProcessEnv) => runCli(paths, args, env);
  assert.equal(run(["--version"]).stdout, `${PKG_VERSION}\n`);
  assert.deepEqual(json(run(["logs"])), { ok: true, logFile: paths.runsLogFile, total: 0, entries: [] });
  assert.equal(json<{ dryRun: boolean }>(run(["collect", "--dry-run"])).dryRun, true);
  assert.equal(json<{ scope: string }>(run(["evolve", "--scope", "project", "--dry-run"])).scope, "project");
  assert.equal(json<{ reason: string }>(run(["sync", "--dry-run"])).reason, "dry-run");
  assert.equal(fs.existsSync(paths.runtimeFile), false);
  assert.equal(fs.existsSync(paths.runsLogFile), false);
  assert.equal(run(["init", "--dry-run"]).status, 1);
  json(run(["init", "--no-scheduler"]));
  checkRuntime(paths);
  fs.unlinkSync(paths.runtimeFile);
  write(paths.syncStateFile, JSON.stringify({ lastCheckedAt: new Date().toISOString(), currentVersion: "1.2.3" }));
  const sync = run(["sync", "--if-stale", "--quiet", "--trigger", "paseo"], { AGENT_EVOLVER_TRIGGER: "hook" });
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(sync.stdout, "");
  checkRuntime(paths);
  json(run(["collect"], { AGENT_EVOLVER_TRIGGER: "hook" }));
  const invalid = run(["sync", "--trigger", "invalid"]);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid --trigger/);
  const evolve = run(["evolve", "--mode", "weekly"]);
  assert.equal(evolve.status, 1);
  assert.match(evolve.stderr, /Methodology pack repo not found/);
  const failedSubscribe = run(["subscribe", ".." + path.sep + "nonexistent-fixture", "--no-scheduler"]);
  assert.equal(failedSubscribe.status, 1);
  const filtered = json<{ total: number; entries: RunLogEntry[] }>(run([
    "logs", "--limit=1", "--command", "sync", "--status", "skipped", "--trigger", "paseo",
  ]));
  assert.equal(filtered.total, 1);
  assert.equal(filtered.entries[0]?.versionAfter, "1.2.3");
  assert.equal(filtered.entries[0]?.trigger, "paseo");
  const all = readRunLogs(paths).entries;
  assert.deepEqual(all.map(({ command, status, trigger }) => [command, status, trigger]), [
    ["subscribe", "error", "cli"], ["evolve", "error", "cli"], ["collect", "ok", "hook"], ["sync", "skipped", "paseo"],
  ]);
  assert.deepEqual([all[1]?.action, all[1]?.scope, all[1]?.versionBefore, all[1]?.versionAfter], ["weekly", "global", null, null]);
  assert.match(all[1]?.error ?? "", /<HOME>/);
  assert.match(all[1]?.id ?? "", /^[0-9a-f]{12}$/);
  const logBefore = fs.readFileSync(paths.runsLogFile);
  const runtimeBefore = fs.readFileSync(paths.runtimeFile);
  json(run(["collect", "--dry-run"]));
  json(run(["evolve", "--scope", "project", "--dry-run"]));
  assert.deepEqual(fs.readFileSync(paths.runsLogFile), logBefore);
  assert.deepEqual(fs.readFileSync(paths.runtimeFile), runtimeBefore);
});

test("CLI configuration patch and scheduler lifecycle preserve JSON and never contact the real scheduler", (t) => {
  const { paths, home } = fixture(t);
  const cronFile = path.join(home, "crontab-fixture");
  const preload = write(path.join(home, "scheduler-fixture.mjs"), [
    'import assert from "node:assert/strict";',
    'import child from "node:child_process";',
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const original = child.execFileSync;',
    'const cron = ' + JSON.stringify(cronFile) + ';',
    'child.execFileSync = (file, args, opts) => {',
    '  if (!["systemctl", "launchctl", "schtasks", "crontab"].includes(file)) return original(file, args, opts);',
    '  assert.equal(opts.windowsHide, true);',
    '  if (process.env.FIXTURE_SCHEDULER_FAIL) throw new Error("fixture scheduler offline");',
    '  if (file !== "crontab") throw new Error("fixture scheduler unavailable");',
    '  if (args[0] === "-l") return fs.existsSync(cron) ? fs.readFileSync(cron, "utf8") : "";',
    '  assert.deepEqual(args, ["-"]);',
    '  fs.writeFileSync(cron, opts.input, "utf8");',
    '  return "";',
    '};',
    'process.env.AGENT_EVOLVER_ALLOW_SANDBOX_HOST_SCHEDULER = "1";',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const run = (args: string[], env?: NodeJS.ProcessEnv) => runCli(paths, args, env, preload);
  const cfg = json<EvolverConfig>(run(["config", "--patch", '{"schedule":{"timezone":"UTC"},"sources":{"enabled":[]}}']));
  assert.equal(cfg.schedule.timezone, "UTC");
  assert.deepEqual(cfg.sources.enabled, []);
  const saved = fs.readFileSync(paths.configFile, "utf8");
  const rejected = run(["config", "--patch", '{"projects":{"registered":[]}}']);
  assert.equal(rejected.status, 1);
  assert.equal(fs.readFileSync(paths.configFile, "utf8"), saved);
  const status = () => json<{ backend: string; ok: boolean; schedule: EvolverConfig["schedule"] }>(run([
    "scheduler", "status", "--backend", "cron",
  ]));
  assert.equal(status().backend, "none");
  assert.equal(fs.existsSync(paths.runtimeFile), false);
  assert.equal(fs.existsSync(paths.runsLogFile), false);
  const installed = json<{
    backend: string; ok: boolean; health: { ok: boolean }; cronLines: string[]; schedule: EvolverConfig["schedule"];
  }>(run(["scheduler", "install", "--backend", "cron", "--trigger=paseo"]));
  assert.deepEqual([installed.ok, installed.backend, installed.health.ok], [true, "cron", true]);
  assert.equal(installed.cronLines.length, 3);
  assert.ok(installed.cronLines.every((line) => line.endsWith(" --trigger scheduler")));
  assert.equal(status().backend, "cron");
  checkRuntime(paths);
  assert.equal(readRunLogs(paths).entries[0]?.action, "install");
  const uninstalled = json<{ ok: boolean; cronCleaned: boolean; health: { backend: string } }>(run([
    "scheduler", "uninstall", "--backend", "cron",
  ]));
  assert.deepEqual([uninstalled.ok, uninstalled.cronCleaned, uninstalled.health.backend], [true, true, "none"]);
  assert.equal(readRunLogs(paths).entries[0]?.action, "uninstall");
  fs.unlinkSync(paths.runtimeFile);
  const reload = run(["config", "--patch", '{"schedule":{"syncCron":"0 */4 * * *"}}', "--reload-scheduler"],
    { FIXTURE_SCHEDULER_FAIL: "1" });
  assert.match(reload.stderr, /Warning: .*fixture scheduler offline/);
  assert.equal(json<EvolverConfig>(reload).schedule.syncCron, "0 */4 * * *");
  checkRuntime(paths);
  assert.equal(readRunLogs(paths).total, 2, "status and config do not append runs");
});
