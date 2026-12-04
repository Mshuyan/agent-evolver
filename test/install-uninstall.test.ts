import assert from "node:assert/strict";
import { execFile, spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { lintPack } from "../dist/pack/lint.js";
import { resolvePaths } from "../dist/paths.js";
import { resolveStarterPackDir, seedStarterPackIfMissing } from "../dist/pack/starter-pack.js";

const repo = path.resolve(import.meta.dirname, "..");
const cli = path.join(repo, "dist", "cli.js");
const scripts = path.join(repo, "scripts");
const bundled = path.join(repo, "assets", "starter-pack");
const windows = process.platform === "win32";
const shimName = windows ? "agent-evolver.cmd" : "agent-evolver";
const execFileAsync = promisify(execFile);

function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-install-test-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, "isolated home");
  const evolverHome = path.join(home, ".agent-evolver");
  const configFile = path.join(evolverHome, "config.json");
  const pack = path.join(evolverHome, "pack");
  const privateDir = path.join(evolverHome, "private");
  const localAppData = path.join(home, "AppData", "Local");
  const bin = windows ? path.join(localAppData, "agent-evolver", "bin") : path.join(home, ".local", "bin");
  const global = path.join(root, "empty-gitconfig");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(global, "");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    AGENT_EVOLVER_TEST_HOME: home, AGENT_EVOLVER_HOME: evolverHome,
    GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1", GIT_TEMPLATE_DIR: "", LOCALAPPDATA: localAppData,
    npm_config_offline: "true",
  };
  const execAt = (targetHome: string, entry: string, ...args: string[]) => spawnSync(process.execPath,
    [entry, ...args, "--evolver-home", targetHome],
    { env: { ...env, AGENT_EVOLVER_HOME: targetHome }, cwd: root, encoding: "utf8", windowsHide: true, timeout: 30_000 });
  const exec = (entry: string, ...args: string[]) => execAt(evolverHome, entry, ...args);
  const run = (...args: string[]) => exec(cli, ...args);
  const scriptAt = (targetHome: string, action: "install" | "uninstall", ...args: string[]) =>
    execAt(targetHome, path.join(scripts, action + ".mjs"), "--json", ...args);
  const script = (action: "install" | "uninstall", ...args: string[]) => scriptAt(evolverHome, action, ...args);
  const scriptAsync = (action: "install" | "uninstall", ...args: string[]) => execFileAsync(process.execPath,
    [path.join(scripts, action + ".mjs"), "--json", "--evolver-home", evolverHome, ...args],
    { env, cwd: root, windowsHide: true, timeout: 30_000 });
  function git(...args: string[]) {
    return spawnSync("git", args, { cwd: pack, env, encoding: "utf8", windowsHide: true, timeout: 10_000 });
  }
  const init = () => json(run("init", "--seed-pack", "--verify", "--no-scheduler"));
  return { root, home, evolverHome, configFile, pack, privateDir, global, bin, env, run, script, scriptAt, scriptAsync, git, init };
}

function json(result: SpawnSyncReturns<string>, status = 0) {
  assert.equal(result.status, status, [result.error?.message, result.stdout, result.stderr].filter(Boolean).join("\n"));
  return JSON.parse(result.stdout);
}

function assertDeployed(home: string, privateDir: string) {
  assert.match(fs.readFileSync(path.join(home, ".claude", "rules", "agent-methodology.md"), "utf8"), /Managed by agent-evolver \(v1\.0\.0\)/);
  assert.ok(fs.existsSync(path.join(home, ".claude", "skills", "methodology-architecture", "SKILL.md")));
  assert.ok(readJson(path.join(home, ".claude", "settings.json")).hooks.SessionStart.length > 0);
  assert.equal(readJson(path.join(privateDir, "sync-state.json")).currentVersion, "1.0.0");
}

function sourceOnly(root: string) {
  const source = path.join(root, "read only source");
  fs.mkdirSync(source);
  for (const file of ["src", "assets", "package.json", "package-lock.json", "tsconfig.json"]) {
    fs.cpSync(path.join(repo, file), path.join(source, file), { recursive: true });
  }
  return source;
}

function prebuiltFixture(root: string, sourceName: string, program: string, version = "0.9.0") {
  const source = path.join(root, sourceName);
  fs.mkdirSync(path.join(source, "dist"), { recursive: true });
  fs.cpSync(bundled, path.join(source, "assets", "starter-pack"), { recursive: true });
  fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ name: "agent-evolver", type: "module", version }) + "\n");
  fs.writeFileSync(path.join(source, "dist", "cli.js"), program + "\n");
  return source;
}

function nextPatchVersion(version: string): string {
  const match = /^(\d+\.\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  assert.ok(match, "Expected a SemVer release for the installed core");
  return match[1] + "." + (Number(match[2]) + 1);
}

test("the bundled starter pack is complete, reachable from the CLI, and lint-clean", () => {
  assert.equal(resolveStarterPackDir(), bundled);
  assert.equal(resolveStarterPackDir(cli), bundled);
  const result = lintPack(bundled);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.deepEqual(result.issues, []);
  assert.equal(result.stats.principleCount, 12);
  assert.equal(result.stats.skillCount, 4);
  assert.equal(readJson(path.join(bundled, "manifest.json")).packVersion, "1.0.0");
  for (const excluded of [".git", "README.md"]) assert.ok(!fs.existsSync(path.join(bundled, excluded)));
});

test("seeded init needs no global Git identity and immediately supports first-run commands", (t) => {
  const f = fixture(t);
  const result = f.init();
  assert.equal(result.ok, true);
  assert.equal(result.doctor.ok, true);
  assert.deepEqual(result.starterPack, { seeded: true, localRepo: f.pack, version: "1.0.0" });
  assert.equal(f.git("cat-file", "-t", "v1.0.0").stdout.trim(), "tag");
  assert.equal(f.git("log", "-1", "--format=%s").stdout.trim(), "Initial starter methodology pack v1.0.0");
  assert.equal(f.git("config", "--local", "user.name").stdout.trim(), "agent-evolver");
  assert.equal(f.git("config", "--local", "user.email").stdout.trim(), "agent-evolver@local");
  assert.equal(fs.statSync(f.global).size, 0);
  assertDeployed(f.home, f.privateDir);
  assert.equal(readJson(path.join(f.privateDir, "runtime.json")).cliEntryPath, cli);
  for (const args of [["sync"], ["collect", "--dry-run"], ["eval", "--dry-run"], ["evolve", "--dry-run"]]) {
    const command = f.run(...args);
    assert.equal(command.status, 0, command.error?.message ?? command.stderr);
  }
});

test("seeded init preserves existing config bytes and the user's initialized pack", (t) => {
  const f = fixture(t);
  f.init();
  const sentinel = path.join(f.pack, "keep.txt");
  fs.writeFileSync(sentinel, "user data\n");
  const before = f.git("rev-parse", "HEAD").stdout.trim();
  const cfg = readJson(f.configFile);
  cfg.pack.syncTtlHours = 7;
  const original = JSON.stringify(cfg) + "\n";
  fs.writeFileSync(f.configFile, original);
  const second = f.init();
  assert.equal(second.starterPack.reason, "already-exists");
  assert.equal(second.starterPack.version, "1.0.0");
  assert.equal(fs.readFileSync(f.configFile, "utf8"), original);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "user data\n");
  assert.equal(f.git("rev-parse", "HEAD").stdout.trim(), before);
});

test("seeded init refuses a non-pack user directory or a linked pack, and leaves both alone", (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.pack, { recursive: true });
  const userFile = path.join(f.pack, "keep.txt");
  fs.writeFileSync(userFile, "untouched");
  const run = () => f.run("init", "--seed-pack", "--no-scheduler");
  assert.match(run().stderr, /Refusing to overwrite a path not owned/);
  assert.deepEqual(fs.readdirSync(f.pack), ["keep.txt"]);
  const external = path.join(f.root, "external");
  fs.renameSync(f.pack, external);
  fs.symlinkSync(external, f.pack, windows ? "junction" : "dir");
  assert.match(run().stderr, /Refusing to overwrite a path not owned/);
  assert.equal(fs.readFileSync(path.join(external, "keep.txt"), "utf8"), "untouched");
  assert.deepEqual(fs.readdirSync(f.evolverHome).sort(), ["config.json", "pack"]);
});

test("init rejects conflicting pack choices before writing and handles --no-sync", (t) => {
  const f = fixture(t);
  const conflict = f.run("init", "--seed-pack", "--pack", bundled, "--no-scheduler");
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /--seed-pack cannot be combined with --pack/);
  assert.ok(!fs.existsSync(f.evolverHome));
  const seeded = json(f.run("init", "--seed-pack", "--no-sync", "--no-scheduler", "--verify"));
  assert.equal(seeded.starterPack.seeded, true);
  assert.equal(seeded.doctor.ok, true);
  assert.equal(seeded.sync, undefined);
  assert.ok(!fs.existsSync(path.join(f.privateDir, "sync-state.json")));
  assert.ok(fs.existsSync(path.join(f.privateDir, "runtime.json")));
});

test("init --pack subscribes and syncs the given local pack; --verify failures retain JSON and nonzero status", (t) => {
  const f = fixture(t);
  const first = json(f.run("init", "--pack", bundled, "--verify", "--no-scheduler"));
  assert.equal(first.doctor.ok, true);
  assert.equal(first.sync.version, "1.0.0");
  assert.equal(readJson(f.configFile).pack.remoteUrl, bundled);
  assertDeployed(f.home, f.privateDir);
  fs.unlinkSync(path.join(f.pack, "CORE.md"));
  const failed = json(f.run("init", "--verify", "--no-scheduler"), 1);
  assert.equal(failed.ok, false);
  assert.equal(failed.doctor.ok, false);
  assert.ok(failed.doctor.checks.some((check: { name: string; status: string }) =>
    check.name === "pack-lint" && check.status === "fail"));
});

for (const mode of [
  { label: "keep-both", args: [], configRemoved: false, dataRemoved: false },
  { label: "delete-config", args: ["--delete-config"], configRemoved: true, dataRemoved: false },
  { label: "delete-data", args: ["--delete-data"], configRemoved: false, dataRemoved: true },
  { label: "purge", args: ["--purge"], configRemoved: true, dataRemoved: true },
]) {
  test("CLI uninstall " + mode.label + " removes deployed targets and respects retention", (t) => {
    const f = fixture(t);
    f.init();
    const userRules = path.join(f.home, ".claude", "CLAUDE.md");
    fs.writeFileSync(userRules, "My rules\n");
    const result = json(f.run("uninstall", ...mode.args));
    assert.equal(result.ok, true);
    assert.equal(result.configRemoved, mode.configRemoved);
    assert.equal(result.dataRemoved, mode.dataRemoved);
    assert.deepEqual(result.removedDataPaths, mode.dataRemoved ? [f.privateDir, f.pack] : []);
    assert.deepEqual(result.preservedPaths, [
      ...(mode.configRemoved ? [] : [f.configFile]),
      ...(mode.dataRemoved ? [] : [f.privateDir, f.pack]),
    ]);
    assert.equal(fs.existsSync(f.configFile), !mode.configRemoved);
    assert.equal(fs.existsSync(f.privateDir), !mode.dataRemoved);
    assert.equal(fs.existsSync(f.pack), !mode.dataRemoved);
    assert.equal(fs.existsSync(f.evolverHome), mode.label !== "purge");
    assert.ok(!fs.existsSync(path.join(f.evolverHome, "hooks", "agent-evolver-session-sync.mjs")));
    assert.ok(!fs.existsSync(path.join(f.home, ".claude", "rules", "agent-methodology.md")));
    assert.ok(!fs.existsSync(path.join(f.home, ".claude", "skills", "methodology-architecture")));
    assert.equal(fs.readFileSync(userRules, "utf8"), "My rules\n");
  });
}

test("uninstall conflicts and dry-run change neither deployed targets nor private state", (t) => {
  const f = fixture(t);
  f.init();
  const original = fs.readFileSync(f.configFile);
  for (const args of [
    ["--keep-config", "--delete-config"], ["--keep-data", "--delete-data"],
    ["--purge", "--keep-config"], ["--purge", "--keep-data"],
    ["--dry-run", "--purge"],
  ]) {
    const bad = f.run("uninstall", ...args);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /cannot be combined|uninstall does not support --dry-run/);
  }
  assert.deepEqual(fs.readFileSync(f.configFile), original);
  assertDeployed(f.home, f.privateDir);
});

test("purge cannot follow the default pack junction or delete a custom external pack", (t) => {
  const f = fixture(t);
  f.init();
  const external = path.join(f.root, "my methodology");
  fs.renameSync(f.pack, external);
  const cfg = readJson(f.configFile);
  cfg.pack.localRepo = external;
  fs.writeFileSync(f.configFile, JSON.stringify(cfg));
  fs.symlinkSync(external, f.pack, windows ? "junction" : "dir");
  const result = json(f.run("uninstall", "--purge"));
  assert.deepEqual(result.removedDataPaths, [f.privateDir]);
  assert.deepEqual(result.preservedPaths, [f.pack, external]);
  assert.ok(fs.lstatSync(f.pack).isSymbolicLink());
  assert.ok(fs.existsSync(path.join(external, "CORE.md")));
});

test("source-only installer builds offline, records its managed shim, and keep then purge are safe", (t) => {
  const f = fixture(t);
  const source = sourceOnly(f.root);
  const install = json(f.script("install", "--source", source, "--no-scheduler"));
  assert.equal(install.ok, true);
  assert.equal(install.doctor.ok, true);
  assert.equal(install.init.starterPack.seeded, true);
  assert.equal(install.installMethod, "stripTypeScriptTypes");
  assert.equal(install.packageVersion, readJson(path.join(source, "package.json")).version);
  assert.equal(install.source, source);
  assert.ok(!fs.existsSync(path.join(source, "dist")));
  assert.ok(!fs.existsSync(path.join(source, "node_modules")));
  const core = path.join(f.evolverHome, "core");
  const shim = path.join(f.bin, shimName);
  const meta = readJson(path.join(core, "install-meta.json"));
  assert.equal(meta.schemaVersion, 1);
  assert.equal(meta.nodeExecPath, process.execPath);
  assert.equal(meta.cliEntryPath, path.join(core, "dist", "cli.js"));
  assert.deepEqual(meta.managedShims, [shim]);
  assert.match(fs.readFileSync(shim, "utf8"), /agent-evolver-managed-shim/);
  const shimResult = windows
    ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", '""' + shim + '" --version"'],
      { windowsVerbatimArguments: true, env: f.env, encoding: "utf8" })
    : spawnSync(shim, ["--version"], { env: f.env, encoding: "utf8" });
  assert.equal(shimResult.status, 0, shimResult.stderr);
  assert.equal(shimResult.stdout.trim(), readJson(path.join(source, "package.json")).version);
  assertDeployed(f.home, f.privateDir);

  const userBin = path.join(f.root, "user bin");
  fs.mkdirSync(userBin);
  const unowned = path.join(userBin, shimName);
  fs.writeFileSync(unowned, "user tool\n");
  const uninstalled = json(f.script("uninstall", "--bin-dir", userBin));
  assert.equal(uninstalled.fallback, false);
  assert.equal(uninstalled.coreRemoved, true);
  assert.deepEqual(uninstalled.removedShims, [shim]);
  assert.ok(!fs.existsSync(f.bin));
  assert.ok(fs.existsSync(f.configFile));
  assert.ok(fs.existsSync(f.privateDir));
  assert.ok(fs.existsSync(f.pack));
  assert.equal(fs.readFileSync(unowned, "utf8"), "user tool\n");
  assert.ok(!fs.existsSync(path.join(f.home, ".claude", "rules", "agent-methodology.md")));

  const external = path.join(f.root, "saved methodology");
  fs.renameSync(f.pack, external);
  const cfg = readJson(f.configFile);
  cfg.pack.localRepo = external;
  fs.writeFileSync(f.configFile, JSON.stringify(cfg));
  const purged = json(f.script("uninstall", "--bin-dir", userBin, "--purge"));
  assert.equal(purged.fallback, true);
  assert.equal(purged.configRemoved, true);
  assert.deepEqual(purged.removedDataPaths, [f.privateDir]);
  assert.deepEqual(new Set(purged.preservedPaths), new Set([external, unowned]));
  assert.ok(!fs.existsSync(f.evolverHome));
  assert.ok(fs.existsSync(path.join(external, "CORE.md")));
  assert.equal(fs.readFileSync(unowned, "utf8"), "user tool\n");
});

test("installer preserves unmanaged shims and a failed stage never replaces the existing core", (t) => {
  const f = fixture(t);
  const source = sourceOnly(f.root);
  fs.mkdirSync(f.bin, { recursive: true });
  const shim = path.join(f.bin, shimName);
  fs.writeFileSync(shim, "user tool\n");
  fs.rmdirSync(path.join(f.home, ".claude"));
  const installed = json(f.script("install", "--source", source, "--no-scheduler", "--no-seed-pack"));
  assert.deepEqual(installed.init.targets, ["shared-agents"]);
  assert.equal(installed.shimPath, null);
  assert.match(installed.warnings.join("\n"), /Existing unmanaged shim left untouched/);
  assert.ok(!fs.existsSync(f.pack));
  const metaPath = path.join(f.evolverHome, "core", "install-meta.json");
  const meta = fs.readFileSync(metaPath);
  fs.unlinkSync(path.join(source, "assets", "starter-pack", "manifest.json"));
  const bad = json(f.script("install", "--source", source, "--no-scheduler"), 1);
  assert.match(bad.error, /Bundled starter-pack file missing/);
  assert.deepEqual(fs.readFileSync(metaPath), meta);
  assert.equal(fs.readFileSync(shim, "utf8"), "user tool\n");
  assert.deepEqual(fs.readdirSync(f.evolverHome).sort(), ["config.json", "core", "private"]);

  const removed = json(f.script("uninstall", "--purge", "--keep-core"));
  assert.equal(removed.coreRemoved, false);
  assert.equal(removed.fallback, false);
  assert.ok(fs.existsSync(metaPath));
  assert.ok(!fs.existsSync(f.configFile));
  assert.ok(!fs.existsSync(f.privateDir));
  assert.equal(fs.readFileSync(shim, "utf8"), "user tool\n");
});

test("installer uses its prebuilt and local compiler tiers without building into the source", (t) => {
  const f = fixture(t);
  const source = sourceOnly(f.root);
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(source, "node_modules"), windows ? "junction" : "dir");
  const common = ["--source", source, "--no-scheduler", "--no-shim", "--no-seed-pack"];
  const compiled = json(f.script("install", ...common));
  assert.equal(compiled.installMethod, "tsc");
  assert.ok(!fs.existsSync(path.join(source, "dist")));
  assert.ok(!fs.existsSync(f.bin));
  const release = path.join(f.root, "prebuilt release");
  fs.mkdirSync(release);
  for (const file of ["assets", "dist", "package.json"]) {
    fs.cpSync(path.join(repo, file), path.join(release, file), { recursive: true });
  }
  const prebuilt = json(f.script("install", "--source", release, ...common.slice(2)));
  assert.equal(prebuilt.installMethod, "prebuilt");
  assert.ok(prebuilt.doctor.ok);
  assert.ok(!fs.readdirSync(f.evolverHome).some((name) => name.startsWith(".core-install-")));
});

test("native wrapper forwards paths with spaces and completes an isolated install and purge", (t) => {
  const f = fixture(t);
  const source = sourceOnly(f.root);
  function wrapper(action: "install" | "uninstall", ...args: string[]) {
    const file = path.join(scripts, action + (windows ? ".ps1" : ".sh"));
    const executable = windows ? "powershell.exe" : "/bin/sh";
    const prefix = windows ? ["-NoProfile", "-File", file, "-NoPath"] : [file];
    return spawnSync(executable, [...prefix, "--json", "--evolver-home", f.evolverHome, ...args],
      { cwd: f.root, env: f.env, encoding: "utf8", windowsHide: true, timeout: 30_000 });
  }
  const installed = json(wrapper("install", "--source", source, "--no-scheduler", "--no-shim"));
  assert.equal(installed.init.starterPack.seeded, true);
  assert.equal(installed.shimPath, null);
  const removed = json(wrapper("uninstall", "--purge"));
  assert.equal(removed.coreRemoved, true);
  assert.ok(!fs.existsSync(f.evolverHome));
});

test("--with-paseo uses the requested source and checks install, reload and removal", (t) => {
  const f = fixture(t);
  const source = sourceOnly(f.root);
  const localPlugin = path.join(source, "paseo-plugin");
  fs.mkdirSync(localPlugin);
  fs.writeFileSync(path.join(localPlugin, "paseo-plugin.json"), '{"id":"agent-evolver"}\n');
  const mockBin = path.join(f.root, "mock bin");
  fs.mkdirSync(mockBin);
  const commandLog = path.join(f.root, "paseo-commands.jsonl");
  const fake = path.join(mockBin, "fake-paseo.mjs");
  fs.writeFileSync(fake, [
    'import fs from "node:fs";',
    'const args = process.argv.slice(2);',
    'const log = process.env.INSTALL_TEST_PASEO_LOG;',
    'const state = log + ".installed";',
    'fs.appendFileSync(log, JSON.stringify(args) + "\\n");',
    'if (args[1] === "install") fs.writeFileSync(state, "");',
    'if (args[1] === "remove") fs.unlinkSync(state);',
    'if (args[1] === "ls" && fs.existsSync(state)) console.log("agent-evolver");',
  ].join("\n"));
  const mock = path.join(mockBin, windows ? "paseo.cmd" : "paseo");
  fs.writeFileSync(mock, windows ? '@echo off\r\n"' + process.execPath + '" "%~dp0fake-paseo.mjs" %*\r\n'
    : "#!/bin/sh\nexec '" + process.execPath.replace(/'/g, "'\\''") + "' '" + fake.replace(/'/g, "'\\''") + '\' "$@"\n',
    { mode: 0o755 });
  const env = Object.fromEntries(Object.entries(f.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  const exec = (action: "install" | "uninstall", candidatePath: string, ...args: string[]) => spawnSync(process.execPath, [
    path.join(scripts, action + ".mjs"), "--json", "--with-paseo", "--evolver-home", f.evolverHome, ...args,
  ], { cwd: f.root, env: { ...env, PATH: candidatePath, INSTALL_TEST_PASEO_LOG: commandLog },
    encoding: "utf8", windowsHide: true, timeout: 30_000 });

  const missing = json(exec("install", f.root, "--source", source, "--no-scheduler"), 1);
  assert.match(missing.error, /requires the paseo executable on PATH/);
  assert.ok(!fs.existsSync(f.evolverHome));
  const safeBasePath = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter((dir) => dir && !["paseo", "paseo.cmd", "paseo.bat", "paseo.exe", "paseo.com"].some((name) => fs.existsSync(path.join(dir, name))))
    .join(path.delimiter);
  const mockPath = mockBin + (safeBasePath ? path.delimiter + safeBasePath : "");
  const args = ["--source", source, "--no-scheduler", "--no-shim", "--no-seed-pack"];
  assert.equal(json(exec("install", mockPath, ...args)).ok, true);
  assert.equal(json(exec("install", mockPath, ...args)).ok, true);
  assert.equal(json(exec("uninstall", mockPath, "--purge")).ok, true);
  const commands = fs.readFileSync(commandLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(commands.map((args) => args[1]), ["ls", "install", "reload", "ls", "ls", "reload", "ls", "ls", "remove", "ls"]);
  assert.deepEqual(commands[1], ["plugin", "install", "--id", "agent-evolver", localPlugin]);
});

test("installer cannot report success when a prebuilt CLI ignores --verify", (t) => {
  const f = fixture(t);
  const source = prebuiltFixture(f.root, "prebuilt without doctor", "console.log(JSON.stringify({ ok: true }));");
  const result = json(f.script("install", "--source", source, "--no-shim", "--no-scheduler"), 1);
  assert.equal(result.ok, false);
  assert.match(result.error, /did not return a matching --verify doctor report/);
});

test("starter seeding leaves empty user pack directories untouched", (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.pack, { recursive: true });
  const original = fs.lstatSync(f.pack);
  const result = f.run("init", "--seed-pack", "--no-sync", "--no-scheduler");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to overwrite a path not owned/);
  assert.deepEqual(fs.readdirSync(f.pack), []);
  assert.equal(fs.lstatSync(f.pack).ino, original.ino);
  assert.ok(!fs.existsSync(f.privateDir));
});

test("linked evolver home is preserved by CLI and installer, including an external core and bin", (t) => {
  const f = fixture(t);
  const external = path.join(f.root, "external evolver home");
  const files = ["config.json", "private/runtime.json", "pack/CORE.md", "hooks/agent-evolver-session-sync.mjs", "core/dist/cli.js", "bin/" + shimName];
  for (const relative of files) {
    const file = path.join(external, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "keep " + relative + "\n"); // Even an invalid linked config must not be read.
  }
  fs.symlinkSync(external, f.evolverHome, windows ? "junction" : "dir");
  const refused = json(f.script("install", "--no-scheduler"), 1);
  assert.match(refused.error, /Refusing to install into a linked or non-directory evolver home/);
  for (const result of [
    json(f.run("uninstall", "--purge"), 1),
    json(f.script("uninstall", "--purge", "--bin-dir", path.join(f.evolverHome, "bin")), 1),
  ]) {
    assert.equal(result.ok, false);
    assert.match(result.error, /linked or non-directory evolver home/);
    assert.equal(result.configRemoved, false);
    assert.equal(result.dataRemoved, false);
    assert.deepEqual(result.removedDataPaths, []);
    assert.deepEqual(result.preservedPaths, [f.evolverHome]);
    assert.match(result.warnings.join("\n"), /linked or non-directory evolver home/);
  }
  assert.ok(fs.lstatSync(f.evolverHome).isSymbolicLink());
  for (const relative of files) {
    assert.equal(fs.readFileSync(path.join(external, relative), "utf8"), "keep " + relative + "\n");
  }
});

test("installer neither executes nor deletes a core with absent or mismatched ownership metadata", (t) => {
  const f = fixture(t);
  const core = path.join(f.evolverHome, "core");
  const entry = path.join(core, "dist", "cli.js");
  const marker = path.join(f.root, "unowned CLI ran");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  const code = "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'ran');\n";
  fs.writeFileSync(entry, code);
  for (const meta of [null, { schemaVersion: 1, coreDir: core, cliEntryPath: entry + "-foreign" }]) {
    if (meta) fs.writeFileSync(path.join(core, "install-meta.json"), JSON.stringify(meta));
    const install = json(f.script("install", "--no-scheduler"), 1);
    assert.match(install.error, /Refusing to replace unowned core directory/);
    const uninstall = json(f.script("uninstall", "--purge"));
    assert.equal(uninstall.coreRemoved, false);
    assert.equal(uninstall.fallback, true);
    assert.deepEqual(uninstall.preservedPaths, [core]);
    assert.match(uninstall.warnings.join("\n"), /Core ownership could not be verified/);
    assert.equal(fs.readFileSync(entry, "utf8"), code);
    assert.ok(!fs.existsSync(marker));
  }
});

test("shared bin preserves a different instance's managed shim and never claims a shim symlink", (t) => {
  const f = fixture(t);
  const second = path.join(f.home, "another evolver '%");
  const first = path.join(f.home, "first evolver '%");
  const common = ["--bin-dir", f.bin, "--no-seed-pack", "--no-sync", "--no-scheduler"];
  const mine = json(f.scriptAt(first, "install", ...common));
  const shim = path.join(f.bin, shimName);
  const original = fs.readFileSync(shim);
  const other = json(f.scriptAt(second, "install", ...common));
  assert.equal(other.shimPath, null);
  assert.match(other.warnings.join("\n"), /Existing unmanaged shim left untouched/);
  const removedOther = json(f.scriptAt(second, "uninstall", "--bin-dir", f.bin));
  assert.deepEqual(removedOther.removedShims, []);
  assert.ok(removedOther.preservedPaths.includes(shim));
  assert.deepEqual(fs.readFileSync(shim), original);

  fs.unlinkSync(shim);
  const target = windows ? path.dirname(mine.cliEntryPath) : mine.cliEntryPath;
  fs.symlinkSync(target, shim, windows ? "junction" : "file");
  assert.equal(json(f.scriptAt(first, "install", ...common)).shimPath, null);
  const removedMine = json(f.scriptAt(first, "uninstall", "--bin-dir", f.bin, "--keep-core"));
  assert.deepEqual(removedMine.removedShims, []);
  assert.ok(removedMine.preservedPaths.includes(shim));
  assert.ok(fs.lstatSync(shim).isSymbolicLink());
});

test("failed upgrade restores core, install metadata, runtime and shim for thrown and Doctor failures", (t) => {
  const f = fixture(t);
  const installed = json(f.script("install", "--no-scheduler", "--no-seed-pack", "--no-sync"));
  const { coreDir, cliEntryPath, shimPath } = installed;
  const runtime = path.join(f.privateDir, "runtime.json");
  const meta = path.join(coreDir, "install-meta.json");
  fs.appendFileSync(shimPath, "\n"); // Recognizable old shim, with deliberately different bytes.
  const snapshots = new Map([cliEntryPath, shimPath, runtime, meta]
    .map((file) => [file, fs.readFileSync(file)] as const));
  const candidate = (name: string, outcome: string) => prebuiltFixture(f.root, name,
    "import fs from 'node:fs';\nfs.writeFileSync(" + JSON.stringify(runtime) + ", 'candidate runtime');\n" + outcome,
    nextPatchVersion(installed.packageVersion));
  const crash = candidate("throwing candidate", "throw new Error('candidate init failed');");
  const threw = json(f.script("install", "--source", crash, "--no-scheduler"), 1);
  assert.match(threw.error, /candidate init failed/);
  for (const [file, before] of snapshots) assert.deepEqual(fs.readFileSync(file), before, file);

  const badDoctor = candidate("Doctor failure", "console.log(JSON.stringify({ok:false,doctor:{ok:false,checks:[{detail:'candidate failed'}]}})); process.exitCode=1;");
  const newBin = path.join(f.root, "new rollback bin");
  const doctor = json(f.script("install", "--source", badDoctor, "--no-scheduler", "--bin-dir", newBin), 1);
  assert.equal(doctor.ok, false);
  assert.equal(doctor.rolledBack, true);
  assert.equal(doctor.doctor.checks[0].detail, "candidate failed");
  assert.match(doctor.warnings.join("\n"), /Upgrade verification failed; restored previous core/);
  assert.ok(!fs.existsSync(path.join(newBin, shimName)));
  for (const [file, before] of snapshots) assert.deepEqual(fs.readFileSync(file), before, file);
  assert.ok(!fs.readdirSync(f.evolverHome).some((name) => name.startsWith(".core-install-")));
});

test("failed Doctor after an explicit pack upgrade restores core, config, pack bytes and deployed rules", (t) => {
  const f = fixture(t);
  const installed = json(f.script("install", "--pack", bundled, "--no-scheduler"));
  const core = installed.coreDir as string;
  const deployed = path.join(f.home, ".claude", "rules", "agent-methodology.md");
  const userFile = path.join(f.pack, "user.bin");
  fs.writeFileSync(userFile, Buffer.from([0, 255, 13, 10, 42]));
  const config = readJson(f.configFile);
  config.pack.syncTtlHours = 7;
  fs.writeFileSync(f.configFile, JSON.stringify(config, null, 4) + "\n\n");
  const snapshot = (dir: string) => new Map(fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(dir, file), fs.readFileSync(file)] as const;
    }));
  const beforeCore = snapshot(core);
  const beforePack = snapshot(f.pack);
  const beforeConfig = fs.readFileSync(f.configFile);
  const beforeDeployed = fs.readFileSync(deployed);
  const brokenPack = path.join(f.root, "broken pack");
  fs.mkdirSync(brokenPack);
  fs.writeFileSync(path.join(brokenPack, "CORE.md"), "candidate content\n");
  const candidate = prebuiltFixture(f.root, "candidate with failing pack Doctor", [
    "import fs from 'node:fs';",
    "const pack = process.argv[process.argv.indexOf('--pack') + 1];",
    "if (pack !== " + JSON.stringify(brokenPack) + ") throw new Error('missing requested pack');",
    "const target = " + JSON.stringify(f.pack) + ";",
    "fs.rmSync(target, {recursive:true});",
    "fs.cpSync(pack, target, {recursive:true});",
    "fs.writeFileSync(" + JSON.stringify(f.configFile) + ", '{}');",
    "fs.appendFileSync(" + JSON.stringify(deployed) + ", 'candidate deployment\\n');",
    "console.log(JSON.stringify({ok:false,doctor:{ok:false,checks:[{name:'pack-lint',status:'fail'}]}})); process.exitCode = 1;",
  ].join("\n"), installed.packageVersion);
  const failed = json(f.script("install", "--source", candidate, "--pack", brokenPack, "--no-scheduler"), 1);
  assert.equal(failed.rolledBack, true);
  assert.equal(failed.doctor.ok, false);
  assert.doesNotMatch(failed.warnings.join("\n"), /syncing it to deployed targets failed/);
  assert.deepEqual(snapshot(core), beforeCore);
  assert.deepEqual(snapshot(f.pack), beforePack);
  assert.deepEqual(fs.readFileSync(f.configFile), beforeConfig);
  assert.deepEqual(fs.readFileSync(deployed), beforeDeployed);
});

test("failed forced upgrade restores config bytes and removes a runtime record absent before upgrade", (t) => {
  const f = fixture(t);
  const flags = ["--no-scheduler", "--no-seed-pack", "--no-sync"];
  const installed = json(f.script("install", ...flags));
  const runtime = path.join(f.privateDir, "runtime.json");
  fs.unlinkSync(runtime);
  const config = { ...readJson(f.configFile), fixture: "retain this formatting too" };
  const before = Buffer.from(JSON.stringify(config, null, 4) + "\n\n");
  fs.writeFileSync(f.configFile, before);
  const badDoctor = prebuiltFixture(f.root, "failed force verification", [
    "import fs from 'node:fs';",
    "if (!process.argv.includes('--force') || !process.argv.includes('--verify')) throw new Error('missing flags');",
    "fs.writeFileSync(" + JSON.stringify(f.configFile) + ", '{}');",
    "fs.writeFileSync(" + JSON.stringify(runtime) + ", 'candidate runtime');",
    "console.log(JSON.stringify({ok:false,doctor:{ok:false,checks:[]}})); process.exitCode=1;",
  ].join("\n"), nextPatchVersion(installed.packageVersion));
  const result = json(f.script("install", "--source", badDoctor, "--force", ...flags), 1);
  assert.equal(result.rolledBack, true);
  assert.deepEqual(fs.readFileSync(f.configFile), before);
  assert.ok(!fs.existsSync(runtime));
  assert.equal(readJson(path.join(installed.coreDir, "install-meta.json")).installId, installed.installId);
});

test("failed forced upgrade with --pack restores default pack when prior config used a custom pack", (t) => {
  const f = fixture(t);
  const installed = json(f.script("install", "--no-scheduler", "--no-seed-pack", "--no-sync", "--no-shim"));
  const defaultPackFile = path.join(f.pack, "CORE.md");
  fs.cpSync(bundled, f.pack, { recursive: true });
  fs.writeFileSync(defaultPackFile, "existing default pack\n");
  const customPack = path.join(f.root, "custom pack");
  fs.cpSync(bundled, customPack, { recursive: true });
  const cfg = readJson(f.configFile);
  cfg.pack.localRepo = customPack;
  const beforeConfig = Buffer.from(JSON.stringify(cfg, null, 2) + "\n");
  fs.writeFileSync(f.configFile, beforeConfig);
  const brokenPack = path.join(f.root, "broken pack");
  fs.mkdirSync(brokenPack);
  fs.writeFileSync(path.join(brokenPack, "CORE.md"), "candidate only\n");
  const candidate = prebuiltFixture(f.root, "forced pack candidate", [
    "import fs from 'node:fs';",
    "fs.rmSync(" + JSON.stringify(f.pack) + ", { recursive: true, force: true });",
    "fs.mkdirSync(" + JSON.stringify(f.pack) + ", { recursive: true });",
    "fs.writeFileSync(" + JSON.stringify(defaultPackFile) + ", 'corrupted by candidate\\n');",
    "fs.writeFileSync(" + JSON.stringify(f.configFile) + ", '{}');",
    "console.log(JSON.stringify({ok:false,doctor:{ok:false,checks:[{name:'pack-lint',status:'fail'}]}})); process.exitCode=1;",
  ].join("\n"), nextPatchVersion(installed.packageVersion));
  const failed = json(f.script("install", "--source", candidate, "--force", "--pack", brokenPack, "--no-scheduler", "--no-shim"), 1);
  assert.equal(failed.rolledBack, true);
  assert.equal(fs.readFileSync(defaultPackFile, "utf8"), "existing default pack\n");
  assert.deepEqual(fs.readFileSync(f.configFile), beforeConfig);
  assert.ok(fs.existsSync(path.join(customPack, "manifest.json")));
});

test("installer refuses a SemVer downgrade even with force, and allow-downgrade preserves config", (t) => {
  const f = fixture(t);
  const flags = ["--no-scheduler", "--no-seed-pack", "--no-sync", "--no-shim"];
  const versionFixture = (name: string, version: string) => {
    const source = path.join(f.root, name);
    fs.mkdirSync(source);
    fs.cpSync(path.join(repo, "dist"), path.join(source, "dist"), { recursive: true });
    fs.cpSync(path.join(repo, "assets"), path.join(source, "assets"), { recursive: true });
    fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ name: "agent-evolver", type: "module", version }));
    return source;
  };
  const newer = versionFixture("newer prebuilt", "0.10.0");
  const older = versionFixture("older prebuilt", "0.9.0");
  const first = json(f.script("install", "--source", newer, ...flags));
  const config = readJson(f.configFile);
  config.pack.syncTtlHours = 17;
  const before = Buffer.from(JSON.stringify(config) + "\n\n");
  fs.writeFileSync(f.configFile, before);
  const meta = path.join(first.coreDir, "install-meta.json");
  const previous = readJson(meta);
  delete previous.packageVersion; // Legacy metadata exercises the package.json fallback.
  fs.writeFileSync(meta, JSON.stringify(previous));
  const rejected = json(f.script("install", "--source", older, "--force", ...flags), 1);
  assert.match(rejected.error, /0\.10\.0 to 0\.9\.0.*Pass --allow-downgrade.*without resetting configuration/);
  assert.equal(readJson(meta).installId, first.installId);
  assert.deepEqual(fs.readFileSync(f.configFile), before);
  const allowed = json(f.script("install", "--source", older, "--allow-downgrade", ...flags));
  assert.equal(allowed.packageVersion, "0.9.0");
  assert.notEqual(allowed.installId, first.installId);
  assert.deepEqual(fs.readFileSync(f.configFile), before);
});

test("an upgrade verifies the core first and treats scheduler refresh warnings as non-fatal", (t) => {
  const f = fixture(t);
  const installed = json(f.script("install", "--no-scheduler", "--no-seed-pack", "--no-sync"));
  const trace = path.join(f.root, "upgrade scheduler calls");
  const source = prebuiltFixture(f.root, "upgraded core with scheduler warning", [
    "import fs from 'node:fs';",
    "const args = process.argv.slice(2);",
    "fs.appendFileSync(" + JSON.stringify(trace) + ", JSON.stringify(args) + '\\n');",
    "if (args[0] === 'init' && args.includes('--verify') && args.includes('--no-scheduler'))",
    "  console.log(JSON.stringify({ok:true, doctor:{ok:true}, scheduler:'verification only'}));",
    "else if (args[0] === 'scheduler' && args.includes('refresh-existing'))",
    "  console.log(JSON.stringify({ok:true, backend:'none', warnings:['已有定时任务恢复失败，已回滚。']}));",
    "else process.exitCode = 2;",
  ].join("\n"), nextPatchVersion(installed.packageVersion));
  const result = json(f.script("install", "--source", source, "--no-seed-pack", "--no-sync"));
  assert.equal(result.ok, true);
  assert.equal(result.packageVersion, nextPatchVersion(installed.packageVersion));
  assert.equal(result.init.scheduler, "未更新定时任务，详见警告");
  assert.ok(result.warnings.includes("已有定时任务恢复失败，已回滚。"));
  assert.deepEqual(fs.readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line)[0]), ["init", "scheduler"]);
});

test("lifecycle lock serializes competing installers and recovers a dead owner and reaper", { timeout: 35_000 }, async (t) => {
  const f = fixture(t);
  const started = path.join(f.root, "first-init");
  const release = path.join(f.root, "release-first");
  const firstSource = prebuiltFixture(f.root, "holding installer", [
    "import fs from 'node:fs';",
    "fs.writeFileSync(" + JSON.stringify(started) + ", 'started');",
    "while (!fs.existsSync(" + JSON.stringify(release) + ")) await new Promise(r => setTimeout(r, 20));",
    "console.log(JSON.stringify({ok:true,doctor:{ok:true}}));",
  ].join("\n"));
  const secondSource = prebuiltFixture(f.root, "competing installer",
    "console.log(JSON.stringify({ok:true,doctor:{ok:true}}));");
  const flags = ["--no-scheduler", "--no-shim"];
  const lock = path.join(f.evolverHome, ".lifecycle.lock");
  const reaper = lock + ".reap";
  const dead = spawnSync(process.execPath, ["-e", ""], { env: f.env, cwd: f.root });
  assert.equal(dead.status, 0);
  assert.throws(() => process.kill(dead.pid, 0), { code: "ESRCH" });
  fs.mkdirSync(f.evolverHome);
  fs.writeFileSync(lock, JSON.stringify({ pid: dead.pid, token: "stale fixture", createdAt: Date.now() }));
  fs.writeFileSync(reaper, JSON.stringify({ pid: dead.pid, token: "stale reaper", createdAt: Date.now() }));
  const first = f.scriptAsync("install", "--source", firstSource, ...flags);
  let second: ReturnType<typeof f.scriptAsync> | undefined;
  try {
    for (let i = 0; i < 250 && !fs.existsSync(started); i++) await delay(20);
    assert.ok(fs.existsSync(started), "first installer recovered the stale lock and reached init");
    const owner = readJson(lock);
    assert.equal(owner.pid, first.child.pid);
    assert.notEqual(owner.token, "stale fixture");
    assert.ok(!fs.existsSync(reaper));
    const meta = path.join(f.evolverHome, "core", "install-meta.json");
    const firstId = readJson(meta).installId;
    second = f.scriptAsync("install", "--source", secondSource, ...flags);
    const result = await Promise.race([second.then(() => "exited"), delay(350, "waiting")]);
    assert.equal(result, "waiting");
    assert.deepEqual(readJson(lock), owner);
    assert.equal(readJson(meta).installId, firstId);
    fs.writeFileSync(release, "");
    const [one, two] = await Promise.all([first, second]);
    assert.equal(JSON.parse(one.stdout).ok, true);
    assert.equal(JSON.parse(two.stdout).ok, true);
    assert.equal(readJson(meta).installId, JSON.parse(two.stdout).installId);
    assert.notEqual(readJson(meta).installId, firstId);
    assert.ok(!fs.existsSync(lock));
    fs.writeFileSync(lock, "{partially written");
    fs.writeFileSync(reaper, "{incomplete reaper");
    const removed = json(f.script("uninstall", "--keep-core"));
    assert.equal(removed.ok, true);
    assert.equal(removed.coreRemoved, false);
    assert.ok(!fs.existsSync(lock));
    assert.ok(!fs.existsSync(reaper));
  } finally {
    fs.writeFileSync(release, "");
    await Promise.allSettled(second ? [first, second] : [first]);
  }
});

test("rollback refuses to delete a core whose install ID now belongs to another operation", (t) => {
  const f = fixture(t);
  const good = prebuiltFixture(f.root, "initial owner", "console.log(JSON.stringify({ok:true,doctor:{ok:true}}));");
  const first = json(f.script("install", "--source", good, "--no-shim", "--no-scheduler"));
  const meta = path.join(first.coreDir, "install-meta.json");
  const marker = path.join(first.coreDir, "replacement-sentinel");
  const changed = prebuiltFixture(f.root, "changed owner", [
    "import fs from 'node:fs';",
    "const meta = " + JSON.stringify(meta) + ";",
    "const receipt = JSON.parse(fs.readFileSync(meta, 'utf8'));",
    "fs.writeFileSync(meta, JSON.stringify({...receipt, installId:'different-owner'}));",
    "fs.writeFileSync(" + JSON.stringify(marker) + ", 'untouched');",
    "console.log(JSON.stringify({ok:false,doctor:{ok:false}})); process.exitCode = 1;",
  ].join("\n"));
  const result = json(f.script("install", "--source", changed, "--no-shim", "--no-scheduler"), 1);
  assert.match(result.error, /rollback refused: core ownership changed/);
  assert.equal(readJson(meta).installId, "different-owner");
  assert.equal(fs.readFileSync(marker, "utf8"), "untouched");
  const backup = fs.readdirSync(f.evolverHome).find((name) => name.startsWith(".core-install-"));
  assert.ok(backup);
  assert.equal(readJson(path.join(f.evolverHome, backup, "backup", "install-meta.json")).installId, first.installId);
});

test("install and uninstall refuse configured paths overlapping core, including local pack arguments", (t) => {
  const f = fixture(t);
  const source = prebuiltFixture(f.root, "owned core", "console.log(JSON.stringify({ok:true,doctor:{ok:true}}));");
  const flags = ["--source", source, "--no-shim", "--no-scheduler"];
  const initial = json(f.script("install", ...flags));
  const nestedPack = path.join(initial.coreDir, "pack");
  fs.mkdirSync(nestedPack);
  const sentinel = path.join(nestedPack, "keep.txt");
  fs.writeFileSync(sentinel, "keep");
  const requested = json(f.script("install", ...flags, "--pack", nestedPack), 1);
  assert.match(requested.error, /pack\.localRepo overlaps the core directory/);
  const alias = path.join(f.home, "pack alias");
  fs.symlinkSync(nestedPack, alias, windows ? "junction" : "dir");
  for (const localRepo of ["~/.agent-evolver/core/pack", initial.coreDir, f.evolverHome, alias]) {
    const config = JSON.stringify({ pack: { localRepo } }) + "\n";
    fs.writeFileSync(f.configFile, config);
    for (const result of [
      json(f.script("install", ...flags), 1),
      json(f.script("uninstall", "--purge"), 1),
    ]) {
      assert.match(result.error, /pack\.localRepo overlaps the core directory/);
      assert.equal(fs.readFileSync(f.configFile, "utf8"), config);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "keep");
      assert.equal(readJson(path.join(initial.coreDir, "install-meta.json")).installId, initial.installId);
    }
  }
});

test("installer rebuilds stale or non-parity dist instead of invoking its prebuilt CLI", (t) => {
  const f = fixture(t);
  const source = sourceOnly(f.root);
  const dist = path.join(source, "dist");
  fs.cpSync(path.join(repo, "dist"), dist, { recursive: true });
  const stale = path.join(dist, "cli.js");
  const body = "throw new Error('stale dist must not execute');\n";
  fs.writeFileSync(stale, body);
  const old = new Date(fs.statSync(path.join(source, "src", "cli.ts")).mtimeMs - 120_000);
  fs.utimesSync(stale, old, old);
  assert.ok(fs.statSync(stale).mtimeMs < fs.statSync(path.join(source, "src", "cli.ts")).mtimeMs);
  const common = ["--source", source, "--no-scheduler", "--no-shim", "--no-seed-pack", "--no-sync"];
  const rebuilt = json(f.script("install", ...common));
  assert.equal(rebuilt.installMethod, "stripTypeScriptTypes");
  assert.equal(fs.readFileSync(stale, "utf8"), body);
  const fresh = new Date(Date.now() + 120_000);
  for (const file of fs.readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) fs.utimesSync(path.join(file.parentPath, file.name), fresh, fresh);
  }
  assert.ok(fs.statSync(stale).mtimeMs > fs.statSync(path.join(source, "src", "cli.ts")).mtimeMs);
  assert.equal(json(f.script("install", ...common)).installMethod, "stripTypeScriptTypes");
  fs.writeFileSync(path.join(dist, "extra.js"), body);
  assert.equal(json(f.script("install", ...common)).installMethod, "stripTypeScriptTypes");
});

test("legacy uninstall reports config removed by the old core even when retention was requested", (t) => {
  const f = fixture(t);
  const source = prebuiltFixture(f.root, "legacy core", [
    "import fs from 'node:fs';",
    "if (process.argv[2] === 'init') console.log(JSON.stringify({ok:true,doctor:{ok:true}}));",
    "else { fs.unlinkSync(" + JSON.stringify(f.configFile) + "); console.log(JSON.stringify({ok:true})); }",
  ].join("\n"), "0.8.0");
  json(f.script("install", "--source", source, "--no-scheduler"));
  fs.mkdirSync(f.privateDir);
  fs.writeFileSync(f.configFile, "{}\n");
  const result = json(f.script("uninstall", "--keep-config", "--keep-data"));
  assert.equal(result.ok, true);
  assert.equal(result.fallback, true);
  assert.equal(result.configRemoved, true);
  assert.equal(result.dataRemoved, false);
  assert.deepEqual(result.preservedPaths, [f.privateDir]);
  assert.match(result.warnings.join("\n"), /Installed legacy core removed config.json before reporting retention/);
  assert.match(result.warnings.join("\n"), /Installed core did not report config\/data retention/);
});

test("legacy uninstall reports config and data removed before a crashed non-JSON response", (t) => {
  const f = fixture(t);
  const source = prebuiltFixture(f.root, "crashing legacy core", [
    "import fs from 'node:fs';",
    "if (process.argv[2] === 'init') console.log(JSON.stringify({ok:true,doctor:{ok:true}}));",
    "else {",
    "  fs.unlinkSync(" + JSON.stringify(f.configFile) + ");",
    "  fs.rmdirSync(" + JSON.stringify(f.pack) + ");",
    "  console.log('unstructured output');",
    "  throw new Error('legacy core crashed');",
    "}",
  ].join("\n"), "0.8.0");
  const install = json(f.script("install", "--source", source, "--no-scheduler"));
  fs.mkdirSync(f.pack);
  fs.writeFileSync(f.configFile, "{}\n");
  const failed = json(f.script("uninstall", "--keep-config", "--keep-data"), 1);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /legacy core crashed/);
  assert.ok(failed.error.endsWith(" (note: observed removed before failure: " + f.configFile + ", " + f.pack + ")"));
  assert.ok(!fs.existsSync(f.configFile));
  assert.ok(!fs.existsSync(f.pack));
  assert.ok(fs.existsSync(install.cliEntryPath));
  assert.ok(!fs.existsSync(path.join(f.evolverHome, ".lifecycle.lock")));
});

test("malformed uninstall receipt triggers real purge and reports accurate retention", (t) => {
  const f = fixture(t);
  const source = prebuiltFixture(f.root, "legacy core with malformed receipt",
    "console.log(JSON.stringify(process.argv[2] === 'init' ? {ok:true,doctor:{ok:true}} : " +
    "{ok:true,configRemoved:false,dataRemoved:false,removedDataPaths:[42],preservedPaths:[]}));", "0.8.0");
  json(f.script("install", "--source", source, "--no-scheduler"));
  fs.mkdirSync(f.privateDir);
  fs.mkdirSync(f.pack);
  fs.writeFileSync(f.configFile, "{}\n");
  fs.writeFileSync(path.join(f.privateDir, "private.txt"), "data\n");
  fs.writeFileSync(path.join(f.pack, "CORE.md"), "pack\n");
  const result = json(f.script("uninstall", "--purge"));
  assert.equal(result.ok, true);
  assert.equal(result.fallback, true);
  assert.equal(result.configRemoved, true);
  assert.equal(result.dataRemoved, true);
  assert.equal(result.coreRemoved, true);
  assert.deepEqual(result.removedDataPaths, [f.privateDir, f.pack]);
  assert.deepEqual(result.preservedPaths, []);
  assert.match(result.warnings.join("\n"), /Installed core did not report config\/data retention; applied installer cleanup/);
  assert.ok(!fs.existsSync(f.evolverHome));
});

test("starter seeding rejects a linked ancestor before creating directories", (t) => {
  const f = fixture(t);
  json(f.run("init", "--no-sync", "--no-scheduler"));
  const external = path.join(f.root, "linked destination");
  const link = path.join(f.home, "link to external");
  fs.mkdirSync(external);
  fs.symlinkSync(external, link, windows ? "junction" : "dir");
  const config = readJson(f.configFile);
  config.pack.localRepo = path.join(link, "must not create", "pack");
  fs.writeFileSync(f.configFile, JSON.stringify(config));
  const result = f.run("init", "--seed-pack", "--no-sync", "--no-scheduler");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to overwrite a path not owned/);
  assert.deepEqual(fs.readdirSync(external), []);
});

test("starter seeding checks a linked temp root outside macOS and links below it everywhere", (t) => {
  const f = fixture(t);
  const external = path.join(f.root, "actual temp");
  const link = path.join(f.root, "linked temp");
  fs.mkdirSync(external);
  fs.symlinkSync(external, link, windows ? "junction" : "dir");
  const tmpRoot = process.platform === "darwin" ? f.root : link;
  const linkedHome = path.join(link, "home");
  const linkedEvolverHome = path.join(linkedHome, ".agent-evolver");
  const result = spawnSync(process.execPath, [cli, "init", "--seed-pack", "--no-sync", "--no-scheduler",
    "--evolver-home", linkedEvolverHome], {
    cwd: f.root, encoding: "utf8", windowsHide: true, timeout: 30_000,
    env: { ...f.env, TEMP: tmpRoot, TMP: tmpRoot, TMPDIR: tmpRoot, AGENT_EVOLVER_TEST_HOME: linkedHome },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to overwrite a path not owned/);
  assert.ok(!fs.existsSync(path.join(external, "home", ".agent-evolver", "pack")));
});

test("starter seeding rejects a linked home and any linked ancestor above it", (t) => {
  const f = fixture(t);
  json(f.run("init", "--no-sync", "--no-scheduler"));
  const config = readJson(f.configFile);
  const external = path.join(f.root, "external home parent");
  const link = path.join(f.root, "linked home parent");
  fs.mkdirSync(external);
  fs.symlinkSync(external, link, windows ? "junction" : "dir");
  for (const home of [link, path.join(link, "nested home")]) {
    const paths = resolvePaths({ homeDir: home, evolverHome: path.join(home, ".agent-evolver") });
    config.pack.localRepo = paths.defaultPackRepo;
    assert.throws(() => seedStarterPackIfMissing(config, paths), /Refusing to overwrite a path not owned/);
    assert.deepEqual(fs.readdirSync(external), []);
  }
});

test("installer refuses a configured tilde pack path inside its source checkout", (t) => {
  const f = fixture(t);
  const source = sourceOnly(f.home);
  json(f.run("init", "--no-sync", "--no-scheduler"));
  const config = readJson(f.configFile);
  config.pack.localRepo = "~/" + path.basename(source) + "/state/pack";
  fs.writeFileSync(f.configFile, JSON.stringify(config));
  const result = json(f.script("install", "--source", source, "--no-scheduler"), 1);
  assert.match(result.error, /must not replace or write inside the source checkout/);
  assert.ok(!fs.existsSync(path.join(source, "state")));
  assert.ok(!fs.existsSync(path.join(f.evolverHome, "core")));
});

test("starter seeding isolates its commit from hostile global and injected Git configuration", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.global, [
    "[commit]", "gpgsign = true", "[tag]", "gpgSign = true", "[core]",
    "hooksPath = /nonexistent-hooks", "autocrlf = true", "[user]", "name = conflicting-name",
    "[init]", "defaultObjectFormat = invalid-hash", "",
  ].join("\n"));
  Object.assign(f.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "init.defaultObjectFormat", GIT_CONFIG_VALUE_0: "invalid-hash" });
  const result = json(f.run("init", "--seed-pack", "--no-sync", "--no-scheduler"));
  assert.equal(result.starterPack.seeded, true);
  const author = f.git("-c", "init.defaultObjectFormat=sha1", "log", "-1", "--format=%an <%ae>");
  assert.equal(author.status, 0, author.stderr);
  assert.equal(author.stdout.trim(), "agent-evolver <agent-evolver@local>");
  const core = f.git("show", "HEAD:CORE.md");
  assert.equal(core.status, 0, core.stderr);
  assert.equal(core.stdout, fs.readFileSync(path.join(bundled, "CORE.md"), "utf8"));
});

test("installer default starter seed preserves a non-Git pack subscribed with init --pack", (t) => {
  const f = fixture(t);
  json(f.run("init", "--pack", bundled, "--verify", "--no-scheduler"));
  assert.ok(!fs.existsSync(path.join(f.pack, ".git")));
  const custom = path.join(f.pack, "user.txt");
  fs.writeFileSync(custom, "retain\n");
  const before = fs.readFileSync(path.join(f.pack, "CORE.md"));
  const upgraded = json(f.script("install", "--no-scheduler"));
  assert.equal(upgraded.init.starterPack.reason, "already-exists");
  assert.equal(upgraded.init.starterPack.version, "1.0.0");
  assert.deepEqual(fs.readFileSync(path.join(f.pack, "CORE.md")), before);
  assert.equal(fs.readFileSync(custom, "utf8"), "retain\n");
  assert.ok(!fs.existsSync(path.join(f.pack, ".git")));
});

test("uninstall preserves a user-edited hook script and its directory", (t) => {
  const f = fixture(t);
  f.init();
  const hook = path.join(f.evolverHome, "hooks", "agent-evolver-session-sync.mjs");
  fs.appendFileSync(hook, "\n// Local customization.\n");
  const original = fs.readFileSync(hook);
  const result = json(f.run("uninstall", "--purge"));
  assert.ok(!result.removedPaths.includes(hook));
  assert.deepEqual(fs.readFileSync(hook), original);
  assert.deepEqual(fs.readdirSync(f.evolverHome), ["hooks"]);
});

test("Electron-hosted installer repairs managed Node records and fails closed without standalone Node", (t) => {
  const f = fixture(t);
  const fakeHost = path.join(f.root, windows ? "Paseo.exe" : "Paseo");
  const preload = path.join(f.root, "electron-host.mjs");
  fs.writeFileSync(preload, [
    'Object.defineProperty(process, "execPath", { value: ' + JSON.stringify(fakeHost) + ' });',
    'Object.defineProperty(process.versions, "electron", { value: "42.0.0" });',
    'if (process.env.ELECTRON_RUN_AS_NODE !== "1") throw new Error("fixture requires Electron mode");',
  ].join("\n"));
  const pathKey = Object.keys(f.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const flags = ["--json", "--evolver-home", f.evolverHome, "--no-scheduler", "--no-seed-pack", "--no-sync"];
  const offlineSource = sourceOnly(f.root);
  const fromElectron = (pathValue: string, ...args: string[]) => spawnSync(process.execPath,
    ["--import", pathToFileURL(preload).href, path.join(scripts, "install.mjs"), "--source", offlineSource, ...flags, ...args], {
      env: { ...f.env, [pathKey]: pathValue, ELECTRON_RUN_AS_NODE: "1" }, cwd: f.root,
      encoding: "utf8", windowsHide: true, timeout: 30_000,
    });
  const missing = json(fromElectron(f.root), 1);
  assert.match(missing.error, /No standalone Node\.js.*Electron mode off/);
  assert.equal(fs.existsSync(f.evolverHome), false);

  const installed = json(fromElectron(path.dirname(process.execPath) + path.delimiter + (process.env[pathKey] ?? "")));
  assert.equal(installed.ok, true);
  assert.equal(installed.nodeExecPath, process.execPath);
  const runtimeFile = path.join(f.privateDir, "runtime.json");
  const installMeta = path.join(installed.coreDir, "install-meta.json");
  const packageFile = path.join(installed.coreDir, "package.json");
  const shimPath = path.join(f.bin, shimName);
  const shim = fs.readFileSync(shimPath, "utf8");
  assert.ok(shim.includes(process.execPath));
  assert.doesNotMatch(shim, /Paseo/);
  assert.equal(readJson(runtimeFile).nodeExecPath, process.execPath);

  // Recreate the on-disk state left by the affected release.
  const currentVersion: string = readJson(path.join(repo, "package.json")).version;
  fs.writeFileSync(packageFile, JSON.stringify({ ...readJson(packageFile), version: "0.10.4" }));
  fs.writeFileSync(installMeta, JSON.stringify({ ...readJson(installMeta), packageVersion: "0.10.4", nodeExecPath: fakeHost }));
  fs.writeFileSync(runtimeFile, JSON.stringify({ ...readJson(runtimeFile), packageVersion: "0.10.4", nodeExecPath: fakeHost }));
  const configBefore = fs.readFileSync(f.configFile);
  const guarded = json(fromElectron(f.root, "--upgrade-install-id", installed.installId, "--upgrade-version", currentVersion, "--no-shim"), 1);
  assert.match(guarded.error, /No standalone Node/);
  assert.equal(readJson(installMeta).nodeExecPath, fakeHost);
  assert.equal(readJson(runtimeFile).nodeExecPath, fakeHost);
  const upgraded = json(fromElectron(path.dirname(process.execPath) + path.delimiter + (process.env[pathKey] ?? ""),
    "--upgrade-install-id", installed.installId, "--upgrade-version", currentVersion, "--no-shim"));
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.packageVersion, currentVersion);
  assert.equal(readJson(installMeta).nodeExecPath, process.execPath);
  assert.equal(readJson(runtimeFile).nodeExecPath, process.execPath);
  assert.equal(readJson(runtimeFile).packageVersion, currentVersion);
  assert.deepEqual(fs.readFileSync(f.configFile), configBefore);
  assert.equal(fs.readFileSync(shimPath, "utf8"), shim);
});
