import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type { AgentToolContext, AgentToolDefinition, PluginHandlerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import {
  evolverConfigGetRpc, evolverConfigSaveRpc, evolverConfigSchema, evolverCoreInstallRpc, evolverCoreUninstallRpc, evolverInspectRpc, evolverLookupResultSchema,
  evolverProjectRpc, evolverReviewApplyRpc, evolverStatusRpc, evolverSyncRpc, projectDetailsSchema,
} from "../shared/contracts.ts";
import { compareSemver, isOlderSemver, pluginVersion } from "../shared/version.ts";
import * as bridge from "../server/evolver-bridge.ts";
import {
  createEvolverTools,
  EVOLVER_TOOLS_HINT,
  shouldInjectEvolverTools,
} from "../server/agent-tools.ts";
import {
  getEvolverStatus,
  getEvolverConfig,
  saveEvolverConfig,
  inspectEvolverMethodology,
  installOrUpdateCore,
  uninstallCoreFromPlugin,
  applyEvolverGlobalReview,
  subscribeEvolverPack,
  runEvolverEvolve,
  runEvolverRollback,
  runEvolverDoctor,
  manageEvolverScheduler,
  getEvolverLogs,
  manageEvolverProject,
  unwrapWindowsCmdShim,
  createEvolutionSession,
  lookupMethodology,
  previewCollectDryRun,
  recordMistake,
  resolveCliEntry,
  resolveEvolverHome,
  runCliJson,
  scheduleStartupUpdateCheck,
  syncMethodology,
  type EvolverBridgeOptions,
  type SyncMethodologyOptions,
} from "../server/evolver-bridge.ts";

type PaseoApi = PluginHandlerContext["paseo"];

test("registers the scoped credential RPCs alongside core lifecycle, reports, and push check without legacy subscribe", () => {
  const names: string[] = [];
  let disposed = false;
  const cleanup = contribute({
    registerSettings: () => ({}),
    addHook: () => () => { disposed = true; },
    handle: (contract: { name: string }) => names.push(contract.name),
  } as unknown as Parameters<typeof contribute>[0]);
  assert.deepEqual(names.sort(), [
    "config-get", "config-save", "core-install", "core-uninstall", "credentials", "doctor", "evolve", "evolve-dry-run", "https-credential-write",
    "inspect", "logs", "project", "push-check", "record-mistake", "reports", "review-apply", "rollback", "scheduler", "status", "sync",
  ].map((name) => "evolver." + name));
  cleanup();
  assert.equal(disposed, true);
});

test("discovers runtime, hook and Windows PATH in priority order without bundle paths", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "evolver-discovery-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const dir of ["private", "hooks", "bin"]) await mkdir(path.join(home, dir));
  const entry = path.join(home, "runtime CLI.mjs");
  const legacy = path.join(home, "legacy CLI.mjs");
  const shim = path.join(home, "bin", "agent-evolver.cmd");
  for (const file of [entry, legacy, shim]) await writeFile(file, "");
  await writeFile(path.join(home, "private", "runtime.json"), JSON.stringify({ schemaVersion: 1, cliEntryPath: entry }));
  await writeFile(path.join(home, "hooks", "agent-evolver-session-sync.mjs"), 'const CLI_ENTRY = ' + JSON.stringify(legacy) + ';\n');
  const opts = { evolverHome: home, pathEnv: path.dirname(shim), platform: "win32" as const };
  assert.deepEqual(resolveCliEntry(undefined, opts), { ok: true, entry, kind: "js" });
  await rm(entry);
  assert.deepEqual(resolveCliEntry(undefined, opts), { ok: true, entry: legacy, kind: "js" });
  await rm(legacy);
  assert.deepEqual(resolveCliEntry(undefined, opts), { ok: true, entry: shim, kind: "bin" });
});

test("prefers the managed core after runtime and hook, and probes the Windows managed bin", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "evolver-managed-discovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const core = path.join(home, "core", "dist", "cli.js");
  const runtime = path.join(home, "private", "runtime.json");
  const hook = path.join(home, "hooks", "agent-evolver-session-sync.mjs");
  const legacy = path.join(home, "legacy.mjs");
  const localData = path.join(root, "local app data");
  const bin = path.join(localData, "agent-evolver", "bin", "agent-evolver.cmd");
  const oldInstall = path.join(localData, "agent-evolver", "dist", "cli.js");
  for (const file of [core, runtime, hook, bin, oldInstall]) await mkdir(path.dirname(file), { recursive: true });
  for (const file of [core, legacy, bin, oldInstall]) await writeFile(file, "");
  await writeFile(runtime, JSON.stringify({
    schemaVersion: 1, cliEntryPath: path.join(home, "not-present.mjs"), nodeExecPath: process.execPath, packageVersion: "0.1.0",
  }));
  await writeFile(hook, "const CLI_ENTRY = " + JSON.stringify(legacy) + ";\n");
  await writeFile(path.join(home, "core", "package.json"), JSON.stringify({ version: "0.9.0" }));
  patchEnvironment(t, { APPDATA: root, LOCALAPPDATA: localData });
  const opts = { evolverHome: home, pathEnv: "", platform: "win32" as const };
  assert.deepEqual(resolveCliEntry(undefined, opts), { ok: true, entry: legacy, kind: "js" });
  await rm(hook);
  assert.deepEqual(resolveCliEntry(undefined, opts), { ok: true, entry: core, kind: "js", nodeExecPath: process.execPath });
  const status = await getEvolverStatus({ evolverHome: home });
  assert.equal(status.managedCorePath, core);
  assert.equal(status.coreVersion, "0.9.0", "stale runtime metadata must not version a different CLI");
  await rm(core);
  assert.deepEqual(resolveCliEntry(undefined, opts), { ok: true, entry: bin, kind: "bin" });
  await rm(bin);
  assert.deepEqual(resolveCliEntry(undefined, opts), { ok: true, entry: oldInstall, kind: "js" });
});

function patchEnvironment(t: TestContext, changes: Record<string, string | undefined>) {
  const previous = Object.entries(changes).map(([name, value]) => {
    const original = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    return [name, original] as const;
  });
  t.after(() => {
    for (const [name, original] of previous) {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    }
  });
}

async function lifecycleFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "evolver-plugin-lifecycle-"));
  t.after(async () => {
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const home = path.join(root, "isolated home");
  const opts = { evolverHome: path.join(home, ".agent-evolver"), binDir: path.join(root, "test bin") };
  const sourceOpts = { ...opts, sourceModuleDirs: [path.resolve(import.meta.dirname, "..", "server")] };
  const claude = path.join(home, ".claude");
  const config = path.join(opts.evolverHome, "config.json");
  const privateDir = path.join(opts.evolverHome, "private");
  const pack = path.join(opts.evolverHome, "pack");
  const gitConfig = path.join(root, "isolated.gitconfig");
  await mkdir(claude, { recursive: true });
  await writeFile(gitConfig, "");
  patchEnvironment(t, {
    ...Object.fromEntries(Object.keys(process.env).filter((key) => /^GIT_/i.test(key)).map((key) => [key, undefined])),
    AGENT_EVOLVER_TEST_HOME: home, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TEMPLATE_DIR: "",
  });
  return { root, claude, opts, sourceOpts, config, privateDir, pack };
}

async function fakeInstaller(source: string, program: string) {
  await mkdir(path.join(source, "scripts"), { recursive: true });
  await writeFile(path.join(source, "scripts", "install.mjs"), program + "\n");
  return source;
}

function writeGitFixtureHead(source: string, ...files: string[]) {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: source, encoding: "utf8", windowsHide: true, timeout: 10_000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("-c", "core.autocrlf=false", "add", "--", ...files);
  const head = git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test",
    "commit-tree", git("write-tree"), "-m", "Local fixture");
  git("update-ref", "refs/heads/main", head);
}

async function readWhenReady(file: string) {
  for (let i = 0; i < 200; i++) {
    const value = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    if (value) return value;
    await delay(25);
  }
  throw new Error("Lifecycle fixture did not become ready");
}

test("installs and upgrades an isolated core and returns the actual starter pack, deployment and doctor receipt", { timeout: 180_000 }, async (t) => {
  const repository = path.resolve(import.meta.dirname, "..", "..");
  const { version: coreVersion } = JSON.parse(await readFile(path.join(repository, "package.json"), "utf8"));
  assert.equal(pluginVersion, coreVersion);
  const f = await lifecycleFixture(t);
  const result = await installOrUpdateCore({ installScheduler: false }, f.sourceOpts);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(evolverCoreInstallRpc.output.parse(result), result);
  assert.equal(result.installedVersion, pluginVersion);
  assert.equal(result.packVersion, "1.0.0");
  assert.equal(result.scheduler, "skipped (--no-scheduler)");
  assert.ok(result.syncedTargets.includes("claude"));
  assert.equal(result.doctor?.ok, true);
  assert.ok(result.doctor?.checks.length);
  assert.equal(result.cliPath, path.join(f.opts.evolverHome, "core", "dist", "cli.js"));
  assert.ok(result.shimPath);
  assert.match(await readFile(result.shimPath, "utf8"), /agent-evolver-managed-shim/);
  assert.match(await readFile(path.join(f.claude, "rules", "agent-methodology.md"), "utf8"), /Managed by agent-evolver \(v1\.0\.0\)/);

  const status = await getEvolverStatus(f.opts);
  assert.equal(status.installed, true);
  assert.equal(status.coreVersion, pluginVersion);
  assert.equal(status.managedCorePath, result.cliPath);
  if (process.platform === "win32") {
    assert.equal(unwrapWindowsCmdShim(result.shimPath)?.entry, result.cliPath);
    assert.equal((await getEvolverStatus({ ...f.opts, cliPath: result.shimPath })).coreVersion, pluginVersion);
  }
  const configBefore = await readFile(f.config);
  const preserve = path.join(f.privateDir, "user-state.txt");
  await writeFile(preserve, "retain");
  const upgrade = await installOrUpdateCore({ source: repository, installScheduler: false }, f.opts);
  assert.equal(upgrade.ok, true, JSON.stringify(upgrade));
  assert.equal(upgrade.installedVersion, pluginVersion);
  assert.deepEqual(await readFile(f.config), configBefore);
  assert.equal(await readFile(preserve, "utf8"), "retain");
});

test("guided uninstall keeps config and data by default, then purges only requested default paths", { timeout: 180_000 }, async (t) => {
  const f = await lifecycleFixture(t);
  const installed = await installOrUpdateCore({ installScheduler: false }, f.sourceOpts);
  assert.equal(installed.ok, true, JSON.stringify(installed));
  assert.ok(installed.shimPath);
  assert.ok(installed.cliPath);
  const configBefore = await readFile(f.config);
  const authored = path.join(f.claude, "CLAUDE.md");
  await writeFile(authored, "User content");
  const keep = await uninstallCoreFromPlugin({}, f.opts);
  assert.equal(keep.ok, true, JSON.stringify(keep));
  assert.deepEqual(evolverCoreUninstallRpc.output.parse(keep), keep);
  assert.equal(keep.configRemoved, false);
  assert.equal(keep.dataRemoved, false);
  assert.equal(keep.coreRemoved, true);
  assert.deepEqual(new Set(keep.preservedPaths), new Set([f.config, f.privateDir, f.pack]));
  assert.deepEqual(keep.removedShims, [installed.shimPath]);
  await assert.rejects(readFile(installed.cliPath), { code: "ENOENT" });
  await assert.rejects(readFile(installed.shimPath), { code: "ENOENT" });
  assert.deepEqual(await readFile(f.config), configBefore);
  assert.equal(await readFile(authored, "utf8"), "User content");

  const reinstall = await installOrUpdateCore({ installScheduler: false }, f.sourceOpts);
  assert.equal(reinstall.ok, true, JSON.stringify(reinstall));
  const externalPack = path.join(f.root, "external pack");
  await cp(f.pack, externalPack, { recursive: true });
  const config = JSON.parse(configBefore.toString("utf8"));
  config.pack.localRepo = externalPack;
  await writeFile(f.config, JSON.stringify(config) + "\n");
  const purge = await uninstallCoreFromPlugin({ deleteConfig: true, deleteData: true }, f.opts);
  assert.equal(purge.ok, true, JSON.stringify(purge));
  assert.equal(purge.configRemoved, true);
  assert.equal(purge.dataRemoved, true);
  assert.equal(purge.coreRemoved, true);
  assert.deepEqual(new Set(purge.removedDataPaths), new Set([f.privateDir, f.pack]));
  assert.ok(purge.preservedPaths.includes(externalPack));
  for (const entry of [f.config, path.join(f.privateDir, "runtime.json"), path.join(f.pack, "manifest.json")]) {
    await assert.rejects(readFile(entry), { code: "ENOENT" });
  }
  assert.equal(await readFile(authored, "utf8"), "User content");
  assert.equal(JSON.parse(await readFile(path.join(externalPack, "manifest.json"), "utf8")).packVersion, "1.0.0");
});

test("serializes an install and a following uninstall in the same plugin process", { timeout: 180_000 }, async (t) => {
  const f = await lifecycleFixture(t);
  const [installed, removed] = await Promise.all([
    installOrUpdateCore({ installScheduler: false }, f.sourceOpts),
    uninstallCoreFromPlugin({}, f.opts),
  ]);
  assert.equal(installed.ok, true, JSON.stringify(installed));
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(removed.coreRemoved, true, JSON.stringify(removed));
  assert.ok(installed.cliPath);
  await assert.rejects(readFile(installed.cliPath), { code: "ENOENT" });
  assert.ok(removed.preservedPaths.includes(f.config));
});

for (const stop of ["abort", "timeout", "overflow"] as const) {
  test("lifecycle " + stop + " stops both writers before starting the next queued operation", { timeout: 20_000 }, async (t) => {
    const f = await lifecycleFixture(t);
    const ready = path.join(f.root, "writer.pids");
    const lock = path.join(f.root, "writer.lock");
    const observed = path.join(f.root, "next-observed.json");
    const writer = path.join(f.root, "writer.mjs");
    const overflow = path.join(f.root, "overflow");
    await writeFile(writer, [
      "import fs from 'node:fs';",
      "const fd = fs.openSync(" + JSON.stringify(lock) + ", 'w');",
      "const write = () => fs.writeSync(fd, 'writing\\n');",
      "write();",
      "setInterval(write, 20);",
      "const finish = () => { fs.closeSync(fd); process.exit(0); };",
      "process.on('SIGTERM', () => setTimeout(finish, 180));",
      "setTimeout(finish, 8000).unref();",
      "fs.writeFileSync(" + JSON.stringify(ready) + ", JSON.stringify([process.ppid, process.pid]));",
      ...(stop === "overflow" ? [
        "while (!fs.existsSync(" + JSON.stringify(overflow) + ")) await new Promise(r => setTimeout(r, 20));",
        "process.stdout.write(Buffer.alloc(5 * 1024 * 1024, 65));",
      ] : []),
    ].join("\n"));
    const slow = await fakeInstaller(path.join(f.root, "slow source"), [
      "import { spawn } from 'node:child_process';",
      "const child = spawn(process.execPath, [" + JSON.stringify(writer) + "], {stdio:['ignore','inherit','ignore']});",
      "process.on('SIGTERM', () => {});", // POSIX parent reaps the writer before exiting.
      "child.on('exit', () => process.exit(0));",
    ].join("\n"));
    const next = await fakeInstaller(path.join(f.root, "next source"), [
      "import fs from 'node:fs';",
      "const pids = JSON.parse(fs.readFileSync(" + JSON.stringify(ready) + ", 'utf8'));",
      "const alive = pids.map((pid) => { try { return process.kill(pid, 0); } catch (error) { if (error.code !== 'ESRCH') throw error; return false; } });",
      "const size = fs.statSync(" + JSON.stringify(lock) + ").size;",
      "fs.writeFileSync(" + JSON.stringify(observed) + ", JSON.stringify({ alive, size }));",
      "console.log(JSON.stringify({ok:true,packageVersion:'0.9.0',cliEntryPath:'mock-cli.js',doctor:{ok:true,checks:[]}}));",
    ].join("\n"));
    const controller = new AbortController();
    const installing = installOrUpdateCore({ source: slow, installScheduler: false }, {
      ...f.opts, signal: controller.signal, timeoutMs: stop === "timeout" ? 3000 : 10_000,
    });
    await readWhenReady(ready);
    const queued = installOrUpdateCore({ source: next, installScheduler: false }, f.opts);
    if (stop === "abort") controller.abort();
    if (stop === "overflow") await writeFile(overflow, "");
    const [cancelled, following] = await Promise.all([installing, queued]);
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error, {
      abort: "安装已取消，请刷新状态确认实际结果",
      timeout: "安装核心超时，请刷新状态确认实际结果",
      overflow: "安装核心输出超出限制，请刷新状态确认实际结果",
    }[stop]);
    assert.equal(following.ok, true, JSON.stringify(following));
    const checked = JSON.parse(await readFile(observed, "utf8"));
    assert.deepEqual(checked.alive, [false, false]);
    assert.ok(checked.size > 0);
    assert.equal(fs.statSync(lock).size, checked.size);
  });
}

test("cancelling an exited lifecycle child drains inherited pipes and releases the queue", { timeout: 15_000 }, async (t) => {
  const f = await lifecycleFixture(t);
  const ready = path.join(f.root, "inherited pipe owner");
  const controller = new AbortController();
  const detached = await fakeInstaller(path.join(f.root, "inherited pipes"), [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    "const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 9000)'], {",
    "  detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'],",
    "});",
    "holder.on('spawn', () => {",
    "  fs.writeFileSync(" + JSON.stringify(ready) + ", JSON.stringify([process.pid, holder.pid]));",
    "  holder.unref();",
    "});",
  ].join("\n"));
  const next = await fakeInstaller(path.join(f.root, "next installer"),
    "console.log(JSON.stringify({ok:true,packageVersion:'0.9.0',cliEntryPath:'mock-cli.js',doctor:{ok:true,checks:[]}}));");
  const installing = installOrUpdateCore({ source: detached }, { ...f.opts, signal: controller.signal, timeoutMs: 12_000 });
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  };
  let holder: number | undefined;
  try {
    const [parentPid, holderPid] = JSON.parse(await readWhenReady(ready));
    holder = holderPid;
    for (let i = 0; i < 100 && alive(parentPid); i++) await delay(20);
    assert.equal(alive(parentPid), false);
    assert.equal(await Promise.race([installing.then(() => "settled"), delay(100, "waiting")]), "waiting");
    const following = installOrUpdateCore({ source: next }, f.opts);
    controller.abort();
    const pair = await Promise.race([
      Promise.all([installing, following]),
      delay(3000, null, { ref: false }),
    ]);
    assert.ok(pair, "queue released while the detached pipe holder was still alive");
    assert.equal(pair[0].error, "安装已取消，请刷新状态确认实际结果");
    assert.equal(pair[1].ok, true, JSON.stringify(pair[1]));
    assert.equal(alive(holderPid), true);
  } finally {
    if (holder !== undefined && alive(holder)) process.kill(holder, "SIGKILL");
    controller.abort();
    await installing;
  }
});

test("install redacts source variants, arbitrary SCP remotes, credentials and raw commands from every detail", async (t) => {
  const f = await lifecycleFixture(t);
  const source = path.join(f.root, "private checkout");
  const pack = path.join(f.root, "private pack");
  const withDot = (value: string) => path.dirname(value) + path.sep + "." + path.sep + path.basename(value);
  const scp = "git@host.example:org/repo.git";
  const scpAbsolute = "deploy@host.example:/srv/pack.git";
  const url = "https://fake-user:fake-pass@example.test/repo?token=fake-query#fake-fragment";
  const detail = [withDot(source), source, source.replaceAll("\\", "/"), withDot(pack), pack, pack.replaceAll("\\", "/"),
    scp, scpAbsolute, url].join(" | ");
  const warnings = [detail, "Command failed: node --auth=not-for-view", "spawnSync(powershell -secret not-for-view)"];
  const receipt = {
    ok: false, error: detail, warnings,
    init: { sync: { warnings: [detail + " [sync]"] } },
    doctor: { ok: false, checks: [{ name: "pack", status: "fail", detail }] },
  };
  await fakeInstaller(source, "console.log(" + JSON.stringify(JSON.stringify(receipt)) + "); process.exitCode=1;");
  const result = await installOrUpdateCore({ source: withDot(source), packUrl: withDot(pack), installScheduler: false }, f.opts);
  assert.equal(result.ok, false);
  assert.ok(result.error?.includes("[来源地址]"));
  assert.ok(result.doctor?.checks[0]?.detail.includes("[来源地址]"));
  assert.ok(result.warnings.some((warning) => warning.includes("[来源地址]") && warning.endsWith("[sync]")));
  assert.ok(result.warnings.includes("子进程执行失败"));
  const returned = JSON.stringify([result.error, result.warnings, result.doctor]);
  assert.match(returned, /https:\/\/example\.test\/repo/);
  assert.doesNotMatch(returned, /private checkout|private pack|host\.example|fake-user|fake-pass|fake-query|fake-fragment|not-for-view/);
});

test("clone path is redacted even when plugin temporary source cleanup fails", async (t) => {
  const f = await lifecycleFixture(t);
  const source = await fakeInstaller(path.join(f.root, "remote fixture"), [
    "const clone = process.argv[process.argv.indexOf('--source') + 1];",
    "const detail = 'clone detail ' + clone;",
    "console.log(JSON.stringify({ok:false,error:detail,warnings:[detail],doctor:{ok:false,checks:[{name:'source',status:'fail',detail}]}}));",
    "process.exitCode=1;",
  ].join("\n"));
  writeGitFixtureHead(source, "scripts/install.mjs");
  const removed = { clone: "" };
  const realRm = fs.rmSync;
  const mock = t.mock.method(fs, "rmSync", (target: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
    if (typeof target === "string" && path.dirname(target) === os.tmpdir() && path.basename(target).startsWith("evolver-plugin-source-")) {
      removed.clone = target;
      throw new Error("fixture cleanup refused");
    }
    realRm(target, options);
  });
  let result;
  try {
    result = await installOrUpdateCore({ source: pathToFileURL(source).href, installScheduler: false }, f.opts);
  } finally {
    mock.mock.restore();
    if (removed.clone) await rm(removed.clone, { recursive: true, force: true });
  }
  assert.ok(removed.clone, "cleanup path was exercised");
  assert.equal(result.error, "clone detail [来源地址]");
  assert.deepEqual(result.warnings, ["clone detail [来源地址]", "未能清理临时安装源"]);
  assert.equal(result.doctor?.checks[0]?.detail, "clone detail [来源地址]");
});

test("SemVer orders numeric versions and prereleases without treating invalid versions as upgrades", () => {
  assert.equal(compareSemver("0.9.0", "0.10.0"), -1);
  assert.equal(compareSemver("0.10.0", "0.9.0"), 1);
  assert.equal(compareSemver("v0.9.0-rc.1", "0.9.0"), -1);
  assert.equal(compareSemver("0.9.0-rc.10", "0.9.0-rc.2"), 1);
  assert.equal(compareSemver("0.9.0-alpha.1", "0.9.0-alpha.a"), -1);
  assert.equal(compareSemver("0.9.0-alpha", "0.9.0-alpha.1"), -1);
  assert.equal(compareSemver("v0.9.0+build.2", "0.9.0+build.1"), 0);
  assert.equal(compareSemver("0.9.0-rc.01", "0.9.0"), null);
  assert.equal(compareSemver("0.09.0", "0.9.0"), null);
  assert.equal(isOlderSemver("0.9.0-rc.1", "0.9.0"), true);
  assert.equal(isOlderSemver("0.10.0", "0.9.0"), false);
  assert.equal(isOlderSemver(null, "0.9.0"), false);
  assert.equal(isOlderSemver("unknown", "0.9.0"), false);
});

test("sibling, explicit local and remote clone installs refuse downgrade before invoking the installer", { timeout: 180_000 }, async (t) => {
  const f = await lifecycleFixture(t);
  const first = await installOrUpdateCore({ installScheduler: false }, f.sourceOpts);
  assert.equal(first.ok, true, JSON.stringify(first));
  const pkgPath = path.join(f.opts.evolverHome, "core", "package.json");
  const metaPath = path.join(f.opts.evolverHome, "core", "install-meta.json");
  const [major = 0, minor = 0] = pluginVersion.split(".").map(Number);
  const higherVersion = `${major}.${minor + 1}.0`;
  const newer = JSON.stringify({ ...JSON.parse(await readFile(pkgPath, "utf8")), version: higherVersion });
  await writeFile(pkgPath, newer);
  await writeFile(metaPath, JSON.stringify({ ...JSON.parse(await readFile(metaPath, "utf8")), packageVersion: higherVersion }));
  const config = JSON.parse(await readFile(f.config, "utf8"));
  config.pack.syncTtlHours = 23;
  const original = Buffer.from(JSON.stringify(config, null, 4) + "\n\n");
  await writeFile(f.config, original);
  const ran = path.join(f.root, "unexpected installer execution");
  const candidate = await fakeInstaller(path.join(f.root, "downgrade candidate"),
    "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(ran) + ", 'ran');");
  await writeFile(path.join(candidate, "package.json"), JSON.stringify({ version: pluginVersion }) + "\n");
  writeGitFixtureHead(candidate, "package.json", "scripts/install.mjs");
  for (const input of [{ force: true }, { source: candidate }, { source: pathToFileURL(candidate).href }]) {
    const blocked = await installOrUpdateCore({ ...input, installScheduler: false }, f.sourceOpts);
    assert.equal(blocked.ok, false);
    assert.match(blocked.error ?? "", new RegExp(higherVersion.replaceAll(".", "\\.") + ".*" + pluginVersion.replaceAll(".", "\\.") + ".*拒绝降级.*allowDowngrade: true"));
    assert.equal(await readFile(pkgPath, "utf8"), newer);
    assert.deepEqual(await readFile(f.config), original);
    assert.equal(fs.existsSync(ran), false);
  }
  const allowed = await installOrUpdateCore({ allowDowngrade: true, installScheduler: false }, f.sourceOpts);
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.installedVersion, pluginVersion);
  assert.equal(JSON.parse(await readFile(pkgPath, "utf8")).version, pluginVersion);
  assert.deepEqual(await readFile(f.config), original);
});

async function standaloneLifecycle(root: string) {
  const plugin = path.resolve(import.meta.dirname, "..");
  const copy = path.join(root, "plugin only");
  for (const dir of ["server", "shared"]) await mkdir(path.join(copy, dir), { recursive: true });
  for (const file of ["server/core-lifecycle.ts", "server/cli-process.ts", "server/bridge-fs.ts", "shared/contracts.ts", "shared/sync-model.ts", "shared/version.ts", "package.json"]) {
    await copyFile(path.join(plugin, file), path.join(copy, file));
  }
  await symlink(path.join(plugin, "node_modules"), path.join(copy, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const standalone: typeof import("../server/core-lifecycle.ts") = await import(pathToFileURL(path.join(copy, "server", "core-lifecycle.ts")).href);
  return standalone;
}

test("production CLI lookup ignores plugin-adjacent dist but allows an explicit development source", async (t) => {
  const f = await lifecycleFixture(t);
  await standaloneLifecycle(f.root);
  const server = path.join(f.root, "plugin only", "server");
  const { resolveCliEntry: discover }: typeof import("../server/cli-process.ts") =
    await import(pathToFileURL(path.join(server, "cli-process.ts")).href);
  const adjacent = path.join(f.root, "dist", "cli.js");
  await mkdir(path.dirname(adjacent));
  await writeFile(adjacent, "throw new Error('not an installed CLI');");
  patchEnvironment(t, { APPDATA: f.root, LOCALAPPDATA: f.root });
  const opts = { ...f.opts, pathEnv: "", platform: "win32" as const };
  assert.equal(discover(undefined, opts).ok, false);
  assert.deepEqual(discover(undefined, { ...opts, sourceModuleDirs: [server] }),
    { ok: true, entry: adjacent, kind: "js" });
});

test("plugin-only uninstall never executes a core without valid install ownership metadata", async (t) => {
  const f = await lifecycleFixture(t);
  const standalone = await standaloneLifecycle(f.root);
  const core = path.join(f.opts.evolverHome, "core");
  const cli = path.join(core, "dist", "cli.js");
  const meta = path.join(core, "install-meta.json");
  const ran = path.join(f.root, "unowned core executed");
  // Even a file-backed plugin must not use an adjacent script to bypass ownership.
  await mkdir(path.join(f.root, "scripts"));
  await writeFile(path.join(f.root, "scripts", "uninstall.mjs"),
    "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(ran) + ", 'sibling ran');");
  const program = "require('node:fs').writeFileSync(" + JSON.stringify(ran) + ", 'ran');\n";
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(cli, program);
  for (const corrupt of [false, true]) {
    if (corrupt) await writeFile(meta, "{not valid JSON");
    const result = await standalone.uninstallCoreFromPlugin({ deleteData: true, deleteConfig: true }, f.opts);
    assert.equal(result.ok, false);
    assert.equal(result.coreRemoved, false);
    assert.match(result.error ?? "", /无法确认托管核心归属/);
    assert.deepEqual(result.preservedPaths, [core]);
    assert.deepEqual(result.warnings, ["无法安全确认托管核心的归属，已保留：" + core]);
    assert.equal(await readFile(cli, "utf8"), program);
    assert.equal(fs.existsSync(ran), false);
  }
});

test("plugin-only uninstall refuses a configured pack aliased into the managed core", async (t) => {
  const f = await lifecycleFixture(t);
  const standalone = await standaloneLifecycle(f.root);
  const core = path.join(f.opts.evolverHome, "core");
  const cli = path.join(core, "dist", "cli.js");
  const pack = path.join(core, "nested pack");
  const alias = path.join(f.root, "pack alias");
  const ran = path.join(f.root, "core executed");
  await mkdir(path.dirname(cli), { recursive: true });
  await mkdir(pack);
  await writeFile(path.join(pack, "CORE.md"), "preserved pack\n");
  await symlink(pack, alias, process.platform === "win32" ? "junction" : "dir");
  await writeFile(f.config, JSON.stringify({ pack: { localRepo: alias } }));
  await writeFile(path.join(core, "install-meta.json"), JSON.stringify({
    schemaVersion: 1, coreDir: core, cliEntryPath: cli, installId: "owned core",
  }));
  await writeFile(cli, "require('node:fs').writeFileSync(" + JSON.stringify(ran) + ", 'ran');\n");
  const result = await standalone.uninstallCoreFromPlugin({ deleteData: true, deleteConfig: true }, f.opts);
  assert.equal(result.ok, false);
  assert.equal(result.coreRemoved, false);
  assert.match(result.error ?? "", /配置的方法论包路径与托管核心目录重叠/);
  assert.deepEqual(result.preservedPaths, [core]);
  assert.equal(await readFile(path.join(alias, "CORE.md"), "utf8"), "preserved pack\n");
  assert.equal(fs.existsSync(ran), false);
  assert.equal(fs.existsSync(path.join(f.opts.evolverHome, ".lifecycle.lock")), false);
});

test("plugin-only uninstall waits for the installer lock, recovers its stale reaper and preserves a replacement core", { timeout: 20_000 }, async (t) => {
  const f = await lifecycleFixture(t);
  const standalone = await standaloneLifecycle(f.root);
  const core = path.join(f.opts.evolverHome, "core");
  const cli = path.join(core, "dist", "cli.js");
  const meta = path.join(core, "install-meta.json");
  const lock = path.join(f.opts.evolverHome, ".lifecycle.lock");
  const ready = path.join(f.root, "uninstall started");
  const release = path.join(f.root, "allow uninstall result");
  const original = { schemaVersion: 1, coreDir: core, cliEntryPath: cli, installId: "first install" };
  const live = { pid: process.pid, token: "live lock holder", createdAt: Date.now() };
  const dead = spawnSync(process.execPath, ["-e", ""], { cwd: f.root, windowsHide: true });
  assert.equal(dead.status, 0);
  assert.throws(() => process.kill(dead.pid, 0), { code: "ESRCH" });
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(meta, JSON.stringify(original));
  await writeFile(lock, JSON.stringify(live));
  await writeFile(cli, [
    "const fs = require('node:fs');",
    "fs.writeFileSync(" + JSON.stringify(ready) + ", fs.readFileSync(" + JSON.stringify(lock) + "));",
    "const timer = setInterval(() => {",
    "  if (!fs.existsSync(" + JSON.stringify(release) + ")) return;",
    "  clearInterval(timer);",
    "  console.log(JSON.stringify({ok:true,configRemoved:false,dataRemoved:false,removedDataPaths:[],preservedPaths:[]}));",
    "}, 20);",
  ].join("\n"));
  const operation = standalone.uninstallCoreFromPlugin({}, { ...f.opts, cliPath: cli, timeoutMs: 10_000 });
  try {
    assert.equal(await Promise.race([operation.then(() => "settled"), delay(300, "waiting")]), "waiting");
    assert.equal(fs.existsSync(ready), false);
    assert.deepEqual(JSON.parse(await readFile(lock, "utf8")), live);
    // Simulate the competing installer and reaper both crashing without cleanup.
    await writeFile(lock + ".reap", JSON.stringify({ pid: dead.pid, token: "crashed reaper", createdAt: Date.now() }));
    await writeFile(lock, JSON.stringify({ pid: dead.pid, token: "crashed holder", createdAt: Date.now() }));
    const owner = JSON.parse(await readWhenReady(ready));
    assert.equal(owner.pid, process.pid);
    assert.notEqual(owner.token, live.token);
    assert.equal(fs.existsSync(lock + ".reap"), false);
    const replacement = { ...original, installId: "replacement install" };
    await writeFile(meta, JSON.stringify(replacement));
    await writeFile(path.join(core, "replacement"), "leave intact");
    await writeFile(release, "");
    const result = await operation;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.coreRemoved, false);
    assert.deepEqual(result.preservedPaths, [core]);
    assert.match(result.warnings.join("\n"), /无法安全确认托管核心的归属/);
    assert.deepEqual(JSON.parse(await readFile(meta, "utf8")), replacement);
    assert.equal(await readFile(path.join(core, "replacement"), "utf8"), "leave intact");
    assert.equal(fs.existsSync(lock), false);
  } finally {
    await writeFile(release, "");
    if (fs.existsSync(lock) && JSON.parse(fs.readFileSync(lock, "utf8")).token === live.token) await rm(lock);
    await operation;
  }
});

test("plugin-only uninstall rejects renamed POSIX and Windows managed launchers into an unowned core", async (t) => {
  const f = await lifecycleFixture(t);
  const standalone = await standaloneLifecycle(f.root);
  const core = path.join(f.opts.evolverHome, "core");
  const cli = path.join(core, "nested%'fixture", "other-cli.js");
  const ran = path.join(f.root, "renamed launcher executed");
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(cli, "require('node:fs').writeFileSync(" + JSON.stringify(ran) + ", 'ran');\n");
  const posix = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const cmd = (value: string) => '"' + value.replaceAll("%", "%%") + '"';
  const launchers = [
    ["renamed posix", "#!/bin/sh\n# agent-evolver-managed-shim\nexec " + posix(process.execPath) + " " + posix(cli) + ' "$@"\n'],
    // No batch extension: the normal Windows CLI resolver cannot unwrap it.
    ["renamed windows", "@echo off\r\nrem agent-evolver-managed-shim\r\n" + cmd(process.execPath) + " " + cmd(cli) + " %*\r\n"],
  ] as const;
  for (const [name, body] of launchers) {
    const launcher = path.join(f.root, name);
    await writeFile(launcher, body, { mode: 0o755 });
    const launcherLink = path.join(f.root, name + " link");
    await symlink(launcher, launcherLink, "file");
    for (const candidate of [launcher, launcherLink]) {
      const result = await standalone.uninstallCoreFromPlugin({}, { ...f.opts, cliPath: candidate });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /无法确认托管核心归属/);
      assert.deepEqual(result.preservedPaths, [core]);
      assert.equal(await readFile(launcher, "utf8"), body);
      assert.equal(fs.existsSync(ran), false);
    }
  }
});

test("sibling uninstall surfaces the refused linked-home receipt and preserves the link and destination", async (t) => {
  const f = await lifecycleFixture(t);
  const external = path.join(f.root, "retained destination");
  await mkdir(path.join(external, "core"), { recursive: true });
  await writeFile(path.join(external, "config.json"), '{"preserve":true}\n');
  await writeFile(path.join(external, "core", "marker"), "keep");
  await symlink(external, f.opts.evolverHome, process.platform === "win32" ? "junction" : "dir");
  const result = await uninstallCoreFromPlugin({ deleteConfig: true, deleteData: true }, f.sourceOpts);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /linked or non-directory evolver home/);
  assert.deepEqual(result.preservedPaths, [f.opts.evolverHome]);
  assert.deepEqual(result.warnings, [result.error]);
  assert.equal(await readFile(path.join(external, "config.json"), "utf8"), '{"preserve":true}\n');
  assert.equal(await readFile(path.join(external, "core", "marker"), "utf8"), "keep");
  assert.ok(fs.lstatSync(f.opts.evolverHome).isSymbolicLink());
});

test("configured pack remote is redacted in install doctor details and uninstall failure receipts", async (t) => {
  const f = await lifecycleFixture(t);
  const remoteUrl = "https://fixture-name:fixture-secret@example.test/private-pack-path?key=fixture-query";
  await mkdir(f.opts.evolverHome);
  await writeFile(f.config, JSON.stringify({ pack: { remoteUrl } }));
  const project = path.join(f.root, "registered project");
  const canonical = "https://example.test/private-pack-path";
  const detail = "Pack " + remoteUrl + " (" + canonical + ") for " + f.opts.evolverHome + " and " + project;
  const source = await fakeInstaller(path.join(f.root, "diagnostic source"), "console.log(" + JSON.stringify(JSON.stringify({
    ok: false, error: detail, warnings: [detail], doctor: { ok: false, checks: [{ name: "pack", status: "fail", detail }] },
  })) + "); process.exitCode=1;");
  const install = await installOrUpdateCore({ source }, f.opts);
  const expected = detail.replace(remoteUrl, "[来源地址]").replace(canonical, "[来源地址]");
  assert.equal(install.error, expected);
  assert.deepEqual(install.warnings, [expected]);
  assert.equal(install.doctor?.checks[0]?.detail, expected);
  await mkdir(path.join(f.root, "scripts"));
  await writeFile(path.join(f.root, "scripts", "uninstall.mjs"), "console.log(" + JSON.stringify(JSON.stringify({
    ok: false, error: detail, warnings: [detail], preservedPaths: [f.opts.evolverHome, remoteUrl],
  })) + "); process.exitCode=1;");
  const standalone = await standaloneLifecycle(f.root);
  const uninstall = await standalone.uninstallCoreFromPlugin({}, { ...f.opts, sourceModuleDirs: [f.root] });
  assert.equal(uninstall.ok, false);
  assert.equal(uninstall.error, expected);
  assert.deepEqual(uninstall.warnings, [expected]);
  assert.deepEqual(uninstall.preservedPaths, [f.opts.evolverHome, "[来源地址]"]);
});

test("lifecycle diagnostics redact query quotes without swallowing surrounding quotes or punctuation", async (t) => {
  const f = await lifecycleFixture(t);
  const redacted = "https://example.test/repo";
  const privateUrl = "https://fixture-user:fixture-password@example.test/repo";
  const detail = "plain " + privateUrl + "?a=1'&token=fixture-query#fixture-fragment; " +
    "quoted '" + privateUrl + "?a=1', colon '" + privateUrl + "?a=1': next, adjacent " +
    privateUrl + "?first=1," + privateUrl + "?second=2, and (" + privateUrl + "?a=1'&token=fixture-query#fixture-fragment). " +
    "quoted with an inner quote '" + privateUrl + "?a=1'&token=fixture-query#fixture-fragment'";
  const expected = "plain " + redacted + "; quoted '" + redacted + "', colon '" + redacted + "': next, adjacent " +
    redacted + "," + redacted + ", and (" + redacted + "). " +
    "quoted with an inner quote '" + redacted + "'";
  const source = await fakeInstaller(path.join(f.root, "quoted URL source"), "console.log(" + JSON.stringify(JSON.stringify({
    ok: false, error: detail, warnings: [detail], doctor: { ok: false, checks: [{ name: "fixture", status: "fail", detail }] },
  })) + "); process.exitCode=1;");
  const result = await installOrUpdateCore({ source }, f.opts);
  assert.equal(result.ok, false);
  assert.equal(result.error, expected);
  assert.deepEqual(result.warnings, [expected]);
  assert.equal(result.doctor?.checks[0]?.detail, expected);
});

test("plugin-only uninstall preserves unmanaged and similarly-prefixed foreign shims", { timeout: 180_000 }, async (t) => {
  const f = await lifecycleFixture(t);
  const exactPath = path.join(f.root, "owned launchers");
  const installed = await installOrUpdateCore({ installScheduler: false }, { ...f.sourceOpts, binDir: exactPath });
  assert.equal(installed.ok, true, JSON.stringify(installed));
  assert.ok(installed.shimPath);
  assert.ok(installed.cliPath);
  const standalone = await standaloneLifecycle(f.root);
  const original = await readFile(installed.shimPath, "utf8");
  const quote = (value: string) => process.platform === "win32" ? value.replaceAll("%", "%%") : value.replaceAll("'", "'\\''");
  const foreign = original.replace(quote(installed.cliPath), quote(installed.cliPath + "-foreign"));
  assert.notEqual(foreign, original);
  const foreignPath = path.join(f.opts.binDir, path.basename(installed.shimPath));
  await mkdir(f.opts.binDir);
  await writeFile(foreignPath, foreign);
  const otherDir = path.join(f.root, "user launchers");
  await mkdir(otherDir);
  const unmanagedPath = path.join(otherDir, path.basename(installed.shimPath));
  await writeFile(unmanagedPath, "Unmanaged user launcher");
  const metaPath = path.join(f.opts.evolverHome, "core", "install-meta.json");
  const meta = JSON.parse(await readFile(metaPath, "utf8"));
  meta.managedShims.push(unmanagedPath);
  await writeFile(metaPath, JSON.stringify(meta));
  const result = await standalone.uninstallCoreFromPlugin({}, f.opts);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.coreRemoved, true);
  assert.equal(result.configRemoved, false);
  assert.equal(result.dataRemoved, false);
  assert.deepEqual(result.removedShims, [installed.shimPath]);
  assert.ok(result.preservedPaths.includes(foreignPath));
  assert.ok(result.preservedPaths.includes(unmanagedPath));
  assert.match(result.warnings.join("\n"), /归属不明/);
  assert.equal(await readFile(foreignPath, "utf8"), foreign);
  assert.equal(await readFile(unmanagedPath, "utf8"), "Unmanaged user launcher");
  assert.ok(result.preservedPaths.includes(f.config));
});

test("unwraps npm shim and runs a non-npm Windows batch wrapper", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "evolver-shim-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const shim = path.join(home, "agent-evolver.cmd");
  const entry = path.join(home, "node_modules", "fixture", "cli.mjs");
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, 'console.log(JSON.stringify({ args: process.argv.slice(2), trigger: process.env.AGENT_EVOLVER_TRIGGER }));');
  await writeFile(shim, '@ECHO off\n"%_prog%" "%dp0%\\node_modules\\fixture\\cli.mjs" %*\n');
  assert.equal(unwrapWindowsCmdShim(shim)?.entry, entry);
  if (process.platform !== "win32") return;
  const arg = JSON.stringify({ value: 'a & b "%PATH%"!' });
  assert.deepEqual(await runCliJson(["config", "--patch", arg], { cliPath: shim }), {
    args: ["config", "--patch", arg], trigger: "paseo",
  });
  const fallback = path.join(home, "plain & %PATH% wrapper.bat");
  await writeFile(fallback, '@echo off\r\n"' + process.execPath + '" "' + entry + '" %*\r\n');
  assert.deepEqual(await runCliJson(["rollback", "--reason", "fixture with spaces"], { cliPath: fallback }), {
    args: ["rollback", "--reason", "fixture with spaces"], trigger: "paseo",
  });
  assert.deepEqual(await runCliJson(["config", "--patch", arg], { cliPath: fallback }), {
    args: ["config", "--patch", arg], trigger: "paseo",
  });
});

test("bridges nine Wave 5A RPCs and accepts structured nonzero JSON", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "evolver-control-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cliPath = path.join(home, "cli.mjs");
  const projectId = "fixture-project";
  const rootPath = path.join(home, "project");
  const privateDir = path.join(home, "private");
  const reviewsDir = path.join(privateDir, "projects", projectId, "reviews");
  const reviewPath = path.join(reviewsDir, "review.json");
  await mkdir(rootPath);
  await mkdir(reviewsDir, { recursive: true });
  await mkdir(path.join(privateDir, "logs"));
  await writeFile(path.join(rootPath, "AGENTS.md"), "Unmanaged text\n<!-- AGENT-METHODOLOGY-PROJECT:BEGIN -->\nManaged fixture\n<!-- AGENT-METHODOLOGY-PROJECT:END -->\n");
  await writeFile(reviewPath, JSON.stringify({
    projectId, newVersion: "1.1.0", summary: "Fixture review",
    proposal: { principleChanges: [{ id: "PP-TEST-01", action: "add", title: "Fixture principle" }] },
  }));
  const projectStatus = {
    project: { id: projectId, name: "Fixture", rootPath, enabled: true, publishMode: "review", syncClaudeProjectRules: false, syncSkills: true },
    manifest: null, packVersion: "1.0.0", snapshots: ["v1.0.0"],
    pendingReviews: [reviewPath], pendingReviewsCount: 1, latestScorecard: null,
  };
  const log = { id: "012345abcdef", startedAt: "2026-01-01", finishedAt: "2026-01-01", durationMs: 2, command: "sync", trigger: "paseo", status: "ok", summary: "fixture" };
  await writeFile(path.join(privateDir, "logs", "runs.jsonl"), JSON.stringify(log) + "\npartial line\n");
  await writeFile(cliPath, [
    'const args = process.argv.slice(2); const [cmd, sub] = args;',
    'const flag = k => args.find(v => v.startsWith(k+"="))?.slice(k.length+1) ?? (args.includes(k) ? args[args.indexOf(k)+1] : undefined);',
    'const out = obj => console.log(JSON.stringify(obj));',
    'const schedule = { timezone:"UTC", syncCron:"0 * * * *", dailyEvolveCron:"0 3 * * *", weeklyEvolveCron:"0 4 * * 0" };',
    'if (process.env.AGENT_EVOLVER_TRIGGER !== "paseo") process.exit(2);',
    'if (cmd === "config") out({ schedule, patch: flag("--patch") ? JSON.parse(flag("--patch")) : null, reload: args.includes("--reload-scheduler") });',
    'if (cmd === "subscribe") out({ skipped:false, pulled:true, version:"v1.2.3", syncedTargets:[], scheduler:args.includes("--no-scheduler") ? "skipped" : {} });',
    'if (cmd === "evolve") { out({ action:"lint_rejected", date:"2026-01-01", args }); process.exitCode = 1; }',
    'if (cmd === "rollback") out({ rollback:{ restoredFromTag:flag("--to"), newVersion:"1.2.4", newTag:"v1.2.4" }, synced:{ version:"1.2.4" } });',
    'if (cmd === "doctor") { out({ ok:false, checks:[{name:"fixture", status:"fail", detail:"missing"}] }); process.exitCode = 1; }',
    'if (cmd === "scheduler") out({ ok:true, backend:"cron", ...(sub === "status" ? {details:["active"]} : {health:{ok:sub === "install", backend:sub === "install" ? "cron" : "none", details:["checked"]}, warnings:[]}), schedule });',
    'if (cmd === "logs") out({ ok:true, logFile:"runs.jsonl", total:1, entries:[{id:"012345abcdef", startedAt:"2026-01-01", finishedAt:"2026-01-01", durationMs:2, command:flag("--command"), trigger:flag("--trigger"), status:flag("--status"), summary:"redacted"}] });',
    'if (cmd === "project") out(sub === "list" ? [] : sub === "status" ? ' + JSON.stringify(projectStatus) + ' : { args });',
  ].join("\n"));
  const opts = { evolverHome: home, cliPath };
  const badSdk = { workspaces: { list: async () => { throw new Error("fixture"); } } } as unknown as PaseoApi;
  const cfg = await getEvolverConfig(opts, badSdk);
  assert.equal(cfg.ok, true);
  assert.deepEqual(cfg.workspaces, []);
  const workspace = { workspaceId: "fixture-workspace", title: "Fixture", cwd: home };
  const sdk = { workspaces: { list: async () => ({
    entries: [{ id: workspace.workspaceId, name: workspace.title, workspaceDirectory: home, projectRootPath: path.dirname(home) }],
  }) } } as unknown as PaseoApi;
  assert.deepEqual((await getEvolverConfig(opts, sdk)).workspaces, [workspace]);
  const saved = await saveEvolverConfig({ patch: { publish: { autoGitPush: false } }, reloadScheduler: true }, opts);
  assert.deepEqual(saved.config?.patch, { publish: { autoGitPush: false } });
  assert.equal(saved.config?.reload, true);
  assert.equal((await subscribeEvolverPack({ remoteUrl: "https://example.invalid/pack", installScheduler: false }, opts)).result?.scheduler, "skipped");
  const evolved = await runEvolverEvolve({ mode:"daily", scope:"global", dryRun:true, force:true }, opts);
  assert.equal(evolved.ok, false);
  assert.equal(evolved.action, "lint_rejected");
  assert.ok(Array.isArray(evolved.raw?.args) && evolved.raw.args.includes("--dry-run"));
  assert.equal((await runEvolverRollback({ toTag:"v1.2.3", reason:"fixture" }, opts)).rolledBackTo, "v1.2.3");
  const report = await runEvolverDoctor(opts);
  assert.equal(report.ok, true);
  assert.equal(report.reportOk, false);
  assert.equal(report.checks[0]?.status, "fail");
  assert.equal((await manageEvolverScheduler({ action:"status" }, opts)).schedulerOk, true);
  const status = await getEvolverStatus({ ...opts, includeScheduler: true });
  assert.equal(status.recentRunCount, 1);
  assert.equal(status.scheduler?.backend, "cron");

  const repair = "Windows task points to Paseo.exe. Use agent-evolver scheduler refresh-existing --backend windows-task.";
  if (status.scheduler?.ok !== true) assert.fail("Fixture must start with a healthy scheduler");
  const originalCli = await readFile(cliPath, "utf8");
  await writeFile(cliPath, originalCli.replace(
    '{details:["active"]}',
    '{ok:false, backend:"windows-task", details:[' + JSON.stringify(repair) + ']}',
  ));
  const badScheduler = await getEvolverStatus({ ...opts, includeScheduler: true });
  assert.equal(badScheduler.scheduler?.ok, false);
  assert.equal(badScheduler.scheduler?.backend, "windows-task");
  assert.deepEqual(badScheduler.scheduler?.details, [repair]);
  await writeFile(cliPath, originalCli);
  const sched = await manageEvolverScheduler({ action:"install", schedule:{timezone:"UTC"}, backend:"cron" }, opts);
  assert.equal(sched.backend, "cron");
  assert.deepEqual(sched.details, ["checked"]);
  assert.equal((await manageEvolverScheduler({ action:"uninstall" }, opts)).backend, "none");
  const logs = await getEvolverLogs({ limit:5, command:"sync", status:"warn", trigger:"scheduler" }, opts);
  assert.equal(logs.entries[0]?.trigger, "scheduler");
  assert.deepEqual((await manageEvolverProject({ action:"list" }, opts)).data, []);
  const details = (await manageEvolverProject({ action: "status", dirOrId: projectId }, opts)).data;
  assert.ok(details && !Array.isArray(details));
  assert.equal(details.charter, "Managed fixture");
  assert.deepEqual(details.reviewSummaries, [{ path: reviewPath, summary: "Fixture review", version: "1.1.0",
    principles: [{ id: "PP-TEST-01", action: "add", title: "Fixture principle" }] }]);
  const project = await manageEvolverProject({ action:"enable", dir:home, name:"Fixture", publishMode:"review", syncClaudeProjectRules:false, syncSkills:true }, opts);
  assert.ok(project.ok);
  assert.match(JSON.stringify(project.data), /--claude-rules=false/);
  assert.match(JSON.stringify(project.data), /--skills=true/);
});

async function makeCliFixture(t: TestContext, source: string) {
  const evolverHome = await mkdtemp(path.join(os.tmpdir(), "evolver-wave6b-"));
  t.after(() => rm(evolverHome, { recursive: true, force: true }));
  const cliPath = path.join(evolverHome, "cli.mjs");
  await writeFile(cliPath, source);
  return { evolverHome, cliPath };
}

async function pushConfigCli(t: TestContext, supportsVerify: boolean) {
  const opts = await makeCliFixture(t, [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const argv = process.argv.slice(2);',
    'const home = process.env.AGENT_EVOLVER_HOME;',
    'fs.appendFileSync(path.join(home, "calls.jsonl"), JSON.stringify(argv) + "\\n");',
    'const file = path.join(home, "config.json");',
    'const config = JSON.parse(fs.readFileSync(file, "utf8"));',
    'if (argv[1] === "--capabilities") {',
    '  console.log(JSON.stringify(' + (supportsVerify
      ? '{ ok: true, capabilities: { checkPush: true, verifyPush: true } }'
      : 'config') + '));',
    '} else if (argv[1] === "--patch") {',
    '  const next = { ...config, ...JSON.parse(argv[2]) };',
    '  fs.writeFileSync(file, JSON.stringify(next));',
    '  console.log(JSON.stringify(next));',
    '} else { process.exitCode = 2; }',
  ].join("\n"));
  const configFile = path.join(opts.evolverHome, "config.json");
  const original = '{"publish":{"autoGitPush":false}}';
  await writeFile(configFile, original);
  const calls = async () => (await readFile(path.join(opts.evolverHome, "calls.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line) as string[]);
  return { opts, configFile, original, calls };
}

test("verified push enable blocks old cores before patch and preserves other saves", async (t) => {
  const { opts, configFile, original, calls } = await pushConfigCli(t, false);
  const enable = { publish: { autoGitPush: true } };
  const verify = evolverConfigSaveRpc.input.parse({ patch: enable, verifyPush: true });
  assert.ok("patch" in verify);
  assert.equal(verify.verifyPush, true);
  assert.deepEqual(await saveEvolverConfig(verify, opts), {
    ok: false, config: null, error: "当前核心版本不支持开启自动推送前的 Git 推送校验，请先升级核心",
  });
  assert.deepEqual(await calls(), [["config", "--capabilities"]]);
  assert.equal(await readFile(configFile, "utf8"), original);
  const disable = { publish: { autoGitPush: false } };
  const edit = { projects: { defaultScope: "all" } };
  assert.equal((await saveEvolverConfig({ patch: disable, verifyPush: false }, opts)).ok, true);
  assert.equal((await saveEvolverConfig({ patch: edit }, opts)).config?.projects.defaultScope, "all");
  assert.deepEqual(await calls(), [
    ["config", "--capabilities"],
    ["config", "--patch", JSON.stringify(disable), "--no-verify-push"],
    ["config", "--patch", JSON.stringify(edit)],
  ]);
});

test("supported core gets a single capabilities call followed by one verified save", async (t) => {
  const { opts, calls } = await pushConfigCli(t, true);
  const patch = { publish: { autoGitPush: true } };
  const saved = await saveEvolverConfig({ patch, verifyPush: true }, opts);
  assert.equal(saved.config?.publish.autoGitPush, true, saved.error ?? undefined);
  assert.equal((await saveEvolverConfig({ patch, verifyPush: false }, opts)).ok, true);
  assert.deepEqual(await calls(), [
    ["config", "--capabilities"],
    ["config", "--patch", JSON.stringify(patch), "--verify-push"],
    ["config", "--patch", JSON.stringify(patch), "--no-verify-push"],
  ]);
});

test("push-check bridge parses success and nonzero JSON and gives old cores a compatibility message", async (t) => {
  const success = {
    ok: true, code: "ok", protocol: "local", remoteDisplay: "fixture.git", branch: "main",
    detail: "dry-run 通过", guidance: null,
  };
  const failure = {
    ...success, ok: false, code: "auth_required", protocol: "ssh",
    detail: "认证失败", guidance: "请检查 SSH 密钥",
  };
  for (const [payload, exitStatus, expected] of [
    [success, 0, { ok: true, result: success, error: null }],
    [failure, 1, { ok: false, result: failure, error: "认证失败" }],
    [{ publish: { autoGitPush: true } }, 0,
      { ok: false, result: null, error: "当前核心版本不支持推送权限校验，请先升级核心" }],
  ] as const) {
    const opts = await makeCliFixture(t, [
      'if (JSON.stringify(process.argv.slice(2)) !== \'["config","--check-push"]\') process.exit(2);',
      'console.log(JSON.stringify(' + JSON.stringify(payload) + '));',
      'process.exitCode = ' + exitStatus + ';',
    ].join("\n"));
    assert.deepEqual(await bridge.checkEvolverPush(opts), expected);
  }
});

type TestProviderEntry = Awaited<ReturnType<PaseoApi["providers"]["snapshot"]>>["entries"][number];
const provider = (id: string, data: Partial<TestProviderEntry> = {}): TestProviderEntry => ({
  provider: id, status: "ready", enabled: true, ...data,
});
const providerModel = (provider: string, id: string, label = id) => ({ provider, id, label });
const providersSnapshot = (...entries: TestProviderEntry[]) => ({
  requestId: "fixture-request", generatedAt: "2026-01-01T00:00:00.000Z", entries,
});

test("discovers provider models and exact thinking options with populated adapter preference", async (t) => {
  const opts = await makeCliFixture(t, "console.log('{}')");
  const codex = {
    ...providerModel("codex", "fixture-codex", "Fixture Codex"),
    isDefault: true, thinkingOptions: [{ id: "minimal", label: "Minimal", description: "Fixture" }, { id: "xhigh", label: "Extra high" }],
    defaultThinkingOptionId: "minimal",
  };
  const result = await getEvolverConfig(opts, { providers: {
    snapshot: async () => providersSnapshot(
      provider("claude", { models: [providerModel("claude", "fixture-claude")] }),
      provider("antigravity", { models: [providerModel("antigravity", "fixture-standard")] }),
      provider("antigravity-forms", { models: [providerModel("antigravity-forms", "fixture-forms")] }),
      provider("codex", { models: [codex] }),
      provider("opencode", { status: "unavailable" }),
      provider("dsh", { models: [providerModel("dsh", "fixture-dsh")] }),
      provider("dsh-managed", { models: [providerModel("dsh-managed", "fixture-managed")] }),
      provider("unmapped", { models: [providerModel("unmapped", "fixture-unmapped")] }),
    ),
  } });
  const catalog = evolverConfigGetRpc.output.parse(result).providerCatalog;
  assert.equal(result.ok, true);
  assert.deepEqual(catalog["codex-cli"], { available: true, providerId: "codex", models: [{
    id: "fixture-codex", label: "Fixture Codex", isDefault: true,
    thinkingOptions: [{ id: "minimal", label: "Minimal" }, { id: "xhigh", label: "Extra high" }],
    defaultThinkingOptionId: "minimal",
  }] });
  assert.deepEqual(catalog["claude-cli"]?.models, [{ id: "fixture-claude", label: "fixture-claude", thinkingOptions: [] }]);
  assert.equal(catalog["antigravity-cli"]?.providerId, "antigravity-forms");
  assert.equal(catalog["dsh-cli"]?.providerId, "dsh-managed");
  assert.deepEqual(catalog["opencode-cli"], { available: false, providerId: "opencode", models: [] });
  assert.equal(catalog["openai-compatible"], undefined);
  assert.equal(catalog.mock, undefined);
});

test("waits for relevant loading providers, lists missing models, and uses populated fallback aliases", async (t) => {
  const opts = await makeCliFixture(t, "console.log('{}')");
  const calls: string[] = [];
  const result = await getEvolverConfig(opts, { providers: {
    snapshot: async () => providersSnapshot(provider("codex", { status: "loading" })),
    waitForReady: async (options) => {
      assert.ok(options?.timeoutMs && options.timeoutMs <= 2_500);
      calls.push("wait");
      return providersSnapshot(
        provider("codex"),
        provider("antigravity-forms", { models: [] }),
        provider("antigravity", { models: [providerModel("antigravity", "fixture-standard")] }),
        provider("dsh-managed", { enabled: false, models: [providerModel("dsh-managed", "fixture-off")] }),
        provider("dsh", { models: [providerModel("dsh", "fixture-dsh")] }),
      );
    },
    listModels: async (id) => {
      calls.push(id);
      return { provider: id, models: [providerModel(id, "fixture-loaded")], requestId: "fixture-models", fetchedAt: "2026-01-01" };
    },
  } });
  assert.deepEqual(calls, ["wait", "codex"]);
  assert.equal(result.providerCatalog["codex-cli"]?.models[0]?.id, "fixture-loaded");
  assert.equal(result.providerCatalog["antigravity-cli"]?.providerId, "antigravity");
  assert.equal(result.providerCatalog["dsh-cli"]?.providerId, "dsh");
});

test("provider discovery degrades on absent or rejecting SDK and bounds stalled SDK calls", { timeout: 4_000 }, async (t) => {
  const opts = { ...await makeCliFixture(t, "console.log('{}')"), providerTimeoutMs: 25 };
  const never = () => new Promise<never>(() => {});
  const [absent, rejecting, stalled, partial] = await Promise.all([
    getEvolverConfig(opts),
    getEvolverConfig(opts, { providers: { snapshot: async () => { throw new Error("fixture discovery failure"); } } }),
    getEvolverConfig(opts, { providers: { snapshot: never } }),
    getEvolverConfig(opts, { providers: {
      snapshot: async () => providersSnapshot(
        provider("claude", { models: [providerModel("claude", "fixture-partial")] }),
        provider("codex", { status: "loading" }),
      ),
      waitForReady: never,
    } }),
  ]);
  for (const result of [absent, rejecting, stalled, partial]) {
    assert.equal(result.ok, true);
    assert.equal(result.error, null);
    assert.equal(result.config?.runner.primary.model, "default");
  }
  for (const result of [absent, rejecting, stalled]) assert.deepEqual(result.providerCatalog, {});
  assert.equal(partial.providerCatalog["claude-cli"]?.models[0]?.id, "fixture-partial");
  assert.equal(partial.providerCatalog["codex-cli"]?.available, false);
});

test("passes model-specific effort and explicit clearing through config --patch", async (t) => {
  const opts = await makeCliFixture(t, [
    'const [command, flag, body, ...extra] = process.argv.slice(2);',
    'if (command !== "config" || flag !== "--patch" || extra.length) process.exit(1);',
    'const patch = JSON.parse(body);',
    'const runner = Object.fromEntries(Object.entries(patch.runner).map(([role, spec]) => {',
    '  const merged = { adapter: "codex-cli", model: "fixture", timeoutSeconds: 60, effort: "high", ...spec };',
    '  if (merged.effort === null || !merged.effort.trim()) delete merged.effort;',
    '  return [role, merged];',
    '}));',
    'console.log(JSON.stringify({ runner, patch }));',
  ].join("\n"));
  for (const effort of ["minimal", "", null, undefined]) {
    const runner = { primary: effort === undefined ? {} : { effort }, reviewer: { effort: "off" } };
    const result = await saveEvolverConfig({ patch: { runner } }, opts);
    assert.equal(result.ok, true, result.error ?? undefined);
    assert.deepEqual(result.config?.patch, { runner });
    assert.equal(result.config?.runner.primary.effort, effort === undefined ? "high" : effort || undefined);
    assert.equal(result.config?.runner.reviewer?.effort, "off");
  }
});

test("defaults, preserves and validates the two redaction pattern arrays", () => {
  const denylistPatterns = ["^fixture-private$"];
  const globalDenylistPatterns = ["^fixture-term{1,2}$"];
  assert.deepEqual(evolverConfigSchema.parse({}).redaction, { denylistPatterns: [], globalDenylistPatterns: [] });
  assert.deepEqual(evolverConfigSchema.parse({ redaction: { denylistPatterns } }).redaction, {
    denylistPatterns, globalDenylistPatterns: [],
  });
  const redaction = { denylistPatterns, globalDenylistPatterns };
  assert.deepEqual(evolverConfigSchema.parse({ redaction }).redaction, redaction);
  for (const field of ["denylistPatterns", "globalDenylistPatterns"]) {
    assert.equal(evolverConfigSchema.safeParse({ redaction: { ...redaction, [field]: [42] } }).success, false);
  }
});

test("round-trips both redaction lists and the scope-only update through config --patch", async (t) => {
  const opts = await makeCliFixture(t, [
    'const [command, flag, body, ...extra] = process.argv.slice(2);',
    'if (command !== "config" || flag !== "--patch" || extra.length) process.exit(1);',
    'const patch = JSON.parse(body);',
    'console.log(JSON.stringify({ ...patch, patch }));',
  ].join("\n"));
  const redaction = { denylistPatterns: ["^fixture-private$"], globalDenylistPatterns: ["^fixture-term{1,2}$"] };
  const redactionPatch = { redaction };
  const redactionInput = evolverConfigSaveRpc.input.parse({ patch: redactionPatch });
  assert.ok("patch" in redactionInput);
  const saved = evolverConfigSaveRpc.output.parse(await saveEvolverConfig(redactionInput, opts));
  assert.equal(saved.ok, true, saved.error ?? undefined);
  assert.deepEqual(saved.config?.patch, redactionPatch);
  assert.deepEqual(saved.config?.redaction, redaction);

  const scopePatch = { projects: { defaultScope: "all" } };
  const scopeInput = evolverConfigSaveRpc.input.parse({ patch: scopePatch });
  assert.ok("patch" in scopeInput);
  const scope = await saveEvolverConfig(scopeInput, opts);
  assert.equal(scope.ok, true, scope.error ?? undefined);
  assert.deepEqual(scope.config?.patch, scopePatch);
  assert.equal(scope.config?.projects.defaultScope, "all");
});

const fixtureDate = "2026-01-01";
const fixtureVersion = "1.2.0";
const fixtureReviewDate = "2026-01-02";
const fixtureReviewPath = "review with spaces.json";
const fixtureSkill = { name: "methodology-fixture", path: "skills/methodology-fixture/SKILL.md", description: "Fixture guide" };
const fixturePrinciple = {
  id: "P-TEST-01", title: "Check the contract", domain: "test", status: "probation",
  introducedIn: fixtureVersion, lastTouchedIn: fixtureVersion, targetMistakeClass: "fixture-mistake", playbook: fixtureSkill.name,
};
const fixtureReview = {
  schemaVersion: 1, date: fixtureReviewDate, createdAt: fixtureReviewDate + "T00:00:00.000Z", version: "1.3.0",
  repoDir: "fixture-pack", reviewBranch: null, reviewArtifactPath: fixtureReviewPath, scorecard: null,
  summary: "Consider a fixture rule", baseVersion: fixtureVersion,
  proposal: {
    analysisSummary: "Fixture review", l0ToL3Findings: [], selfCritiquePass: {
      overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "",
    }, bumpLevel: "minor",
    principleChanges: [{ action: "update", id: fixturePrinciple.id, title: fixturePrinciple.title, domain: fixturePrinciple.domain,
      targetMistakeClass: fixturePrinciple.targetMistakeClass, playbook: fixtureSkill.name,
      trigger: "Fixture trigger", actionText: "Verify the result", antiPattern: "Guessing", selfCheck: "Was it verified?" }],
    skillUpdates: [], changelogBullets: ["Update one rule"],
  },
};
const fixtureInspection = {
  ok: true, version: fixtureVersion, remoteUrl: null, branch: "main", packDir: "fixture-pack",
  coreMarkdown: "# Core fixture\n\nA full rule.",
  manifest: {
    schemaVersion: 1, packVersion: fixtureVersion, updatedAt: fixtureDate,
    coreBudget: { maxChineseChars: 500, maxPrinciples: 2, maxBytes: 2048 },
    principles: [fixturePrinciple], skills: [fixtureSkill], changelogSummary: "Fixture",
  },
  skills: [{ ...fixtureSkill, content: "# Full fixture guide" }],
  changelogMarkdown: "# Changelog\n\nOne release.", pendingReviews: [fixtureReview],
  hardenSuggestions: [{ id: "fixture-rule", title: "Check the contract", targetMistakeClass: "fixture-mistake",
    mechanism: "lint", description: "Check every fixture." }],
  candidates: [{ mistakeClass: "fixture-mistake", severity: "normal", occurrences: 3, sessionIds: ["fixture-session"],
    firstSeen: fixtureDate, lastSeen: fixtureReviewDate, status: "ready", proposedDomain: "test",
    summary: "Fixture candidate", l3RootCause: "Contract was not checked." }],
  recentRetros: [{ date: fixtureDate, summary: "Fixture summary" }, { date: fixtureReviewDate, summary: "Missing file" }],
  rollbackTags: ["v1.1.0", "v1.2.0"],
};

test("keeps optional rollback exclusion ranges in the inspected manifest", async (t) => {
  const revertedVersionRanges = [{ after: "1.0.0", before: "1.2.0" }];
  const fixture = { ...fixtureInspection, manifest: { ...fixtureInspection.manifest, revertedVersionRanges } };
  const opts = await makeCliFixture(t, "console.log(JSON.stringify(" + JSON.stringify(fixture) + "));");
  const result = evolverInspectRpc.output.parse(await inspectEvolverMethodology(opts));
  assert.equal(result.ok, true);
  assert.deepEqual(result.manifest?.revertedVersionRanges, revertedVersionRanges);
});

test("validates inspect output and attaches full managed retros without dropping the CLI summary", async (t) => {
  const opts = await makeCliFixture(t, [
    'if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["inspect"])) process.exit(1);',
    "console.log(JSON.stringify(" + JSON.stringify(fixtureInspection) + "));",
  ].join("\n"));
  const retros = path.join(opts.evolverHome, "private", "retros");
  await mkdir(retros, { recursive: true });
  const markdown = "# Retro\n\n## Analysis Summary\nFixture summary\n\n## Evidence\nFull fixture evidence\n";
  await writeFile(path.join(retros, fixtureDate + ".md"), markdown);
  await writeFile(path.join(retros, "2025-12-31.md"), "# Not selected by the CLI");
  const result = evolverInspectRpc.output.parse(await inspectEvolverMethodology(opts));
  assert.deepEqual(result, {
    ...fixtureInspection, error: null,
    recentRetros: [{ ...fixtureInspection.recentRetros[0], markdown }, { ...fixtureInspection.recentRetros[1], markdown: null }],
  });
});

test("rejects malformed inspect output and does not read date strings as arbitrary file paths", async (t) => {
  const malformed = await makeCliFixture(t, "console.log(JSON.stringify({ ok: true, pendingReviews: 'invalid' }))");
  assert.equal((await inspectEvolverMethodology(malformed)).ok, false);
  const date = "../../fixture";
  const cli = await makeCliFixture(t, "console.log(JSON.stringify(" +
    JSON.stringify({ ...fixtureInspection, recentRetros: [{ date, summary: "Invalid date" }] }) + "));");
  await mkdir(path.join(cli.evolverHome, "private", "retros"), { recursive: true });
  await writeFile(path.join(cli.evolverHome, "fixture.md"), "Not a retrospective");
  assert.deepEqual((await inspectEvolverMethodology(cli)).recentRetros, [{ date, summary: "Invalid date", markdown: null }]);
});

test("applies only the requested review or CLI default, and reports success only after sync", async (t) => {
  const opts = await makeCliFixture(t, [
    'const [cmd, sub, ...args] = process.argv.slice(2);',
    'const review = ' + JSON.stringify(fixtureReviewPath) + ';',
    'const base = { ok:true, appliedVersion:"1.3.0", reviewArtifactPath:review, reviewBranch:null, synced:true };',
    'if (cmd !== "review" || sub !== "apply") process.exit(1);',
    'if (args.length === 0 || (args.length === 1 && args[0] === "--review=" + review) ||',
    '    (args.length === 1 && args[0] === "--review=-fixture.json")) console.log(JSON.stringify(base));',
    'else if (args[0] === "--review=unsynced.json") console.log(JSON.stringify({ ...base, synced: false }));',
    'else { console.error("No matching pending global review"); process.exit(1); }',
  ].join("\n"));
  for (const input of [{}, { reviewPath: fixtureReviewPath }, { reviewPath: "-fixture.json" }]) {
    const result = evolverReviewApplyRpc.output.parse(await applyEvolverGlobalReview(input, opts));
    assert.equal(result.ok, true, result.error ?? undefined);
    assert.equal(result.appliedVersion, "1.3.0");
    assert.equal(result.reviewArtifactPath, fixtureReviewPath);
    assert.match(result.summary, /1\.3\.0/);
  }
  for (const reviewPath of ["", "missing.json", "unsynced.json"]) {
    const result = await applyEvolverGlobalReview({ reviewPath }, opts);
    assert.equal(result.ok, false);
    assert.equal(result.appliedVersion, undefined);
    assert.ok(result.error);
    if (reviewPath === "missing.json") assert.match(result.error, /No matching pending global review/);
  }
});

test("lists global approval log entries using the Wave 6A review command filter", async (t) => {
  const log = {
    id: "fixture-review-log", startedAt: fixtureDate, finishedAt: fixtureDate, durationMs: 9,
    command: "review", action: "apply", scope: "global", trigger: "paseo", status: "ok",
    summary: "Applied and synced", versionAfter: "1.3.0",
  };
  const opts = await makeCliFixture(t, [
    'if (process.argv.slice(2).join(" ") !== "logs --command=review") process.exit(1);',
    "console.log(JSON.stringify(" + JSON.stringify({ ok: true, logFile: "runs.jsonl", total: 1, entries: [log] }) + "));",
  ].join("\n"));
  const result = await getEvolverLogs({ command: "review" }, opts);
  assert.equal(result.ok, true);
  assert.deepEqual(result.entries, [log]);
});

test("hands off a long evolution to a daemon session and polls without starting it twice", async () => {
  let runs = 0;
  let checks = 0;
  type Outcome = Awaited<ReturnType<typeof runEvolverEvolve>>;
  let settle!: (value: Outcome) => void;
  const completion = new Promise<Outcome>((resolve) => { settle = resolve; });
  const handle = createEvolutionSession(() => { runs++; return completion; }, () => { checks++; });
  const start = { mode: "weekly", scope: "all", background: true } as const;
  assert.equal((await handle.invoke({ operation: "status" }, {})).pending, false);
  const pending = await handle.invoke(start, {});
  assert.ok(pending.runId);
  assert.equal(pending.pending, true);
  assert.equal((await handle.invoke({ operation: "status" }, {})).runId, pending.runId);
  assert.equal((await handle.invoke(start, {})).ok, false);
  assert.equal(runs, 1);
  assert.equal(checks, 0);
  settle({ ok: false, action: "lint_rejected", summary: "fixture", raw: { action: "lint_rejected" }, error: "fixture" });
  await completion;
  await Promise.resolve();
  const finished = await handle.invoke({ operation: "status" }, {});
  assert.equal(finished.runId, pending.runId);
  assert.equal(finished.pending, false);
  assert.equal(finished.ok, false);
  assert.equal(finished.action, "lint_rejected");
  assert.equal(checks, 1);
  handle.dispose();
});

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Mock CLI: answers record-mistake / sync / collect with deterministic JSON. */
const MOCK_CLI_SOURCE = [
  "import { writeFileSync } from 'node:fs';",
  "const args = process.argv.slice(2);",
  "const cmd = args[0];",
  "const flag = (name) => args.find(arg => arg.startsWith(name+'='))?.slice(name.length+1) ?? (args.includes(name) ? args[args.indexOf(name)+1] : undefined);",
  "if (cmd === 'record-mistake') {",
  "  const summary = flag('--summary');",
  "  if (summary === 'FAIL') { process.stderr.write('Error: mock record failure\\n'); process.exit(1); }",
  "  const output = JSON.stringify({",
  "    id: 'inc-mock-0001', date: '2026-12-02', summary,",
  "    severity: flag('--severity') ?? 'normal',",
  "    sources: [flag('--source') ?? 'manual'],",
  "    sessionId: flag('--session-id') ?? null,",
  "    scope: flag('--scope') ?? 'global',",
  "    project: flag('--project') ?? null,",
  "    evolverHomeEnv: process.env.AGENT_EVOLVER_HOME ?? null,",
  "    signalType: 'MANUAL_RECORD',",
  "  });",
  "  writeFileSync(new URL('./last-recorded-mistake.json', import.meta.url), output);",
  "  process.stdout.write(output + '\\n');",
  "} else if (cmd === 'sync') {",
  "  if (args.includes('--fail')) { process.stderr.write('Error: mock sync failure\\n'); process.exit(1); }",
  "  process.stdout.write(JSON.stringify({",
  "    skipped: false, pulled: false, version: '1.2.0', reason: args.includes('--if-stale') ? 'if-stale' : null,",
  "    syncedTargets: ['dsh', 'claude'], warnings: ['mock warning'],",
  "    force: args.includes('--force'),",
  "  }) + '\\n');",
  "} else if (cmd === 'collect') {",
  "  process.stdout.write(JSON.stringify({",
  "    sessionsCollected: 4, arcsStitched: 3, incidentsCreated: 2,",
  "    bySource: { dsh: 2, claude: 2 }, dryRun: args.includes('--dry-run'),",
  "  }) + '\\n');",
  "} else {",
  "  process.stderr.write('Error: unknown command ' + cmd + '\\n'); process.exit(1);",
  "}",
].join("\n");

interface Sandbox {
  root: string;
  home: string;
  pack: string;
  cli: string;
}

async function makeSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(path.join(os.tmpdir(), "evolver-plugin-test-"));
  const home = path.join(root, "evolver-home");
  const pack = path.join(home, "pack");
  const privateDir = path.join(home, "private");
  await mkdir(path.join(privateDir, "metrics", "version-evals"), { recursive: true });
  await mkdir(path.join(privateDir, "retros"), { recursive: true });
  await mkdir(path.join(pack, "skills", "methodology-verification"), { recursive: true });

  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      pack: { localRepo: pack, remoteUrl: null, branch: "main", syncTtlHours: 4 },
      targets: { enabled: ["dsh", "claude"], claudeMode: "rules", syncHooks: true },
      schedule: { timezone: "Asia/Shanghai" },
    }),
    "utf8",
  );
  await writeFile(
    path.join(privateDir, "sync-state.json"),
    JSON.stringify({
      lastCheckedAt: "2026-12-02T00:00:00.000Z",
      lastSyncedAt: "2026-12-01T18:00:00.000Z",
      currentVersion: "1.1.0",
      remoteHash: "abc",
      lastRemoteTag: "v1.1.0",
      syncedTargets: ["dsh"],
    }),
    "utf8",
  );
  await writeFile(
    path.join(privateDir, "deployments.jsonl"),
    [
      JSON.stringify({ host: "h", version: "1.1.0", deployedAt: "2026-11-30T00:00:00.000Z", targets: ["dsh"] }),
      "{corrupt-line",
      JSON.stringify({ host: "h", version: "1.2.0", deployedAt: "2026-12-01T18:00:00.000Z", targets: ["dsh", "claude", "shared-agents"] }),
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    path.join(privateDir, "metrics", "version-evals", "2026-12-01.json"),
    JSON.stringify({ date: "2026-12-01", activeVersion: "1.1.0", totalIncidents: 5, rollbackDecision: { shouldRollback: false, tier: "none", reason: "older" } }),
    "utf8",
  );
  await writeFile(
    path.join(privateDir, "metrics", "version-evals", "2026-12-02.json"),
    JSON.stringify({ date: "2026-12-02", activeVersion: "1.2.0", totalIncidents: 7, rollbackDecision: { shouldRollback: false, tier: "none", reason: "stable" } }),
    "utf8",
  );
  // A corrupt newest file must be skipped, not crash the status read.
  await writeFile(path.join(privateDir, "metrics", "version-evals", "2026-12-03.json"), "{corrupt", "utf8");
  for (const date of ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01"]) {
    await writeFile(
      path.join(privateDir, "retros", `${date}.md`),
      `# Retro ${date}\n\n## Analysis Summary\n复盘摘要 ${date}：门禁与自愈。\n\n## Details\n- item\n`,
      "utf8",
    );
  }
  await writeFile(
    path.join(privateDir, "metrics", "harden-suggestions.json"),
    JSON.stringify([
      { id: "h1", title: "hook gate", targetMistakeClass: "stale-proof", mechanism: "hook", description: "d1" },
      { id: "h2", title: "lint gate", targetMistakeClass: "stale-proof", mechanism: "lint", description: "d2" },
    ]),
    "utf8",
  );
  await writeFile(
    path.join(pack, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      packVersion: "1.2.0",
      updatedAt: "2026-12-01T00:00:00.000Z",
      coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
      principles: [
        { id: "P-VERF-01", title: "真实门禁绑定当前内容", domain: "verification", status: "active", introducedIn: "1.0.0", lastTouchedIn: "1.2.0", targetMistakeClass: "stale-proof", playbook: "methodology-verification" },
        { id: "P-DIAG-01", title: "先核实事实再动手", domain: "diagnosis", status: "active", introducedIn: "1.0.0", lastTouchedIn: "1.2.0", targetMistakeClass: "premature-patching", playbook: "methodology-diagnosis" },
      ],
      skills: [
        { name: "methodology-verification", path: "skills/methodology-verification/SKILL.md", description: "真实门禁与自愈止损" },
      ],
      changelogSummary: "mock",
    }),
    "utf8",
  );
  await writeFile(
    path.join(pack, "CORE.md"),
    [
      "# 工程智能体通用方法论宪章 (`CORE.md` v1.2.0)",
      "",
      "## 核心认知原则",
      "",
      "### P-VERF-01 真实门禁绑定当前内容",
      "- **触发**：声明完成前。",
      "- **动作**：运行绑定当前内容的真实门禁。关键词：门禁。",
      "",
      "### P-DIAG-01 先核实事实再动手",
      "- **动作**：先读源码与日志。",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(pack, "skills", "methodology-verification", "SKILL.md"),
    [
      "---",
      "name: methodology-verification",
      "description: 真实门禁、集中修复与自愈止损",
      "---",
      "",
      "# 方法论验证手册",
      "",
      "## 门禁流程",
      "最后一次修改后运行真实门禁；关键词：自愈止损。",
      "",
    ].join("\n"),
    "utf8",
  );

  const cli = path.join(root, "mock-cli.mjs");
  await writeFile(cli, MOCK_CLI_SOURCE, "utf8");
  return { root, home, pack, cli };
}

/** Handlers and tools must not need any Paseo SDK surface for local-only work. */
function makeFakePaseo(): PaseoApi {
  return {} as unknown as PaseoApi;
}

function makeToolContext(paseo: PaseoApi, agentId = "agent-1", cwd = os.tmpdir()): AgentToolContext {
  return {
    agent: {
      id: agentId,
      workspaceId: null,
      parentAgentId: null,
      provider: "dsh",
      cwd,
      title: null,
      background: false,
      metadata: {},
    },
    paseo,
    signal: new AbortController().signal,
  } as unknown as AgentToolContext;
}

test("resolveEvolverHome: override beats env beats default", async () => {
  const previous = process.env.AGENT_EVOLVER_HOME;
  try {
    process.env.AGENT_EVOLVER_HOME = "/tmp/env-home";
    assert.equal(resolveEvolverHome("  /tmp/override  "), "/tmp/override");
    assert.equal(resolveEvolverHome(""), "/tmp/env-home");
    assert.equal(resolveEvolverHome(undefined), "/tmp/env-home");
    delete process.env.AGENT_EVOLVER_HOME;
    assert.equal(resolveEvolverHome(), path.join(os.homedir(), ".agent-evolver"));
  } finally {
    if (previous === undefined) delete process.env.AGENT_EVOLVER_HOME;
    else process.env.AGENT_EVOLVER_HOME = previous;
  }
});

test("resolveCliEntry: explicit override, bundled dist/cli.js, PATH probe, and clear not-found error", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "evolver-cli-test-"));
  const userBins = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA };
  try {
    const mockCli = path.join(root, "mock-cli.mjs");
    await writeFile(mockCli, MOCK_CLI_SOURCE, "utf8");

    // 1. Explicit override wins.
    const explicit = resolveCliEntry(mockCli);
    assert.equal(explicit.ok, true);
    if (explicit.ok) {
      assert.equal(explicit.entry, mockCli);
      assert.equal(explicit.kind, "js");
    }

    // 2. Bundled layout, independent of a build in the parent package.
    const moduleDir = path.join(root, "plugin", "server");
    const bundleEntry = path.join(root, "dist", "cli.js");
    await mkdir(moduleDir, { recursive: true });
    await mkdir(path.dirname(bundleEntry), { recursive: true });
    await writeFile(bundleEntry, MOCK_CLI_SOURCE, "utf8");
    const bundled = resolveCliEntry(undefined, { evolverHome: root, sourceModuleDirs: [moduleDir], pathEnv: "" });
    assert.equal(bundled.ok, true);
    if (bundled.ok) {
      assert.equal(bundled.entry, bundleEntry);
      assert.equal(bundled.kind, "js");
    }

    // 3. PATH probe without a development checkout.
    const binDir = path.join(root, "bin");
    await mkdir(binDir, { recursive: true });
    const binEntry = path.join(binDir, "agent-evolver");
    await writeFile(binEntry, "#!/bin/sh\necho '{}'\n", "utf8");
    await chmod(binEntry, 0o755);
    const fromPath = resolveCliEntry(undefined, { evolverHome: root, pathEnv: binDir });
    assert.equal(fromPath.ok, true);
    if (fromPath.ok) {
      assert.equal(fromPath.entry, binEntry);
      assert.equal(fromPath.kind, "bin");
    }

    // 4. Nothing found: clear error, no throw.
    const emptyBin = path.join(root, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    process.env.APPDATA = root;
    process.env.LOCALAPPDATA = root;
    const missing = resolveCliEntry(undefined, { evolverHome: root, pathEnv: emptyBin, platform: "win32" });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.error, /未找到 agent-evolver CLI/);

    // An invalid explicit override is authoritative even with a bundle present.
    const invalid = resolveCliEntry(path.join(root, "does-not-exist.mjs"), { evolverHome: root, sourceModuleDirs: [moduleDir], pathEnv: "" });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.match(invalid.error, /Configured cliPath/);
  } finally {
    for (const [key, value] of Object.entries(userBins)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("getEvolverStatus parses a full sandbox home and tolerates corrupt files", async () => {
  const sandbox = await makeSandbox();
  try {
    const status = await getEvolverStatus({ cliPath: sandbox.cli, evolverHome: sandbox.home });
    assert.equal(status.ok, true);
    assert.equal(status.installed, true);
    assert.equal(status.cliPath, sandbox.cli);
    assert.equal(status.evolverHome, sandbox.home);
    // Manifest version wins over the older sync-state version.
    assert.equal(status.packVersion, "1.2.0");
    assert.equal(status.lastSyncedAt, "2026-12-01T18:00:00.000Z");
    assert.equal(status.lastCheckedAt, "2026-12-02T00:00:00.000Z");
    // Latest valid deployment line (corrupt middle line skipped).
    assert.deepEqual(status.deployedTargets, ["dsh", "claude", "shared-agents"]);
    assert.equal(status.principleCount, 2);
    assert.equal(status.skillCount, 1);
    // Newest valid scorecard; the corrupt 2026-12-03 file is skipped.
    assert.ok(status.latestScorecard);
    assert.equal(status.latestScorecard.date, "2026-12-02");
    assert.equal(status.latestScorecard.activeVersion, "1.2.0");
    assert.equal(status.latestScorecard.totalIncidents, 7);
    assert.equal(status.latestScorecard.rollbackDecision.shouldRollback, false);
    assert.equal(status.latestScorecard.rollbackDecision.tier, "none");
    // Exactly the 3 most recent retros, newest first.
    assert.deepEqual(status.recentRetros.map((retro) => retro.date), ["2026-12-01", "2026-11-30", "2026-11-29"]);
    assert.match(status.recentRetros[0]!.summary, /复盘摘要 2026-12-01/);
    assert.equal(status.hardenSuggestionsCount, 2);
    assert.equal(status.error, null);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

async function setProjectsConfig(sandbox: Sandbox, defaultScope: unknown, registered: unknown[]): Promise<void> {
  const file = path.join(sandbox.home, "config.json");
  const config = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  await writeFile(file, JSON.stringify({ ...config, projects: { defaultScope, registered } }), "utf8");
}

const projectSkill = "project-verification";

async function makeProjectPack(sandbox: Sandbox): Promise<{ root: string; nested: string }> {
  const root = path.join(sandbox.root, "Project With Spaces");
  const nested = path.join(root, "src", "feature");
  const projectSkills = path.join(root, ".agents", "skills");
  await mkdir(nested, { recursive: true });
  await mkdir(path.join(root, ".evolver"), { recursive: true });
  await mkdir(path.join(projectSkills, projectSkill), { recursive: true });
  await writeFile(
    path.join(root, ".evolver", "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      projectId: "project-with-spaces-1234abcd",
      projectName: "项目包",
      packVersion: "0.2.0",
      budget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
      principles: [
        { id: "PP-VERF-01", title: "项目交付门禁", playbook: projectSkill, targetMistakeClass: "project-stale-proof" },
        { id: "PP-VERF-02", title: "复用全局手册", playbook: "methodology-verification" },
      ],
      skills: [{ name: projectSkill, path: ".agents/skills/project-verification/SKILL.md", description: "项目交付核验" }],
    }),
    "utf8",
  );
  await writeFile(
    path.join(root, "AGENTS.md"),
    [
      "### PP-OUT-01 非托管规则",
      "这条门禁不能被检索。",
      "<!-- AGENT-METHODOLOGY:BEGIN version=1.2.0 -->",
      "### PP-OUT-02 其他托管块",
      "这条门禁也不能被检索。",
      "<!-- AGENT-METHODOLOGY:END -->",
      "<!-- AGENT-METHODOLOGY-PROJECT:BEGIN version=0.2.0 -->",
      "## 项目原则",
      "### PP-VERF-01 项目交付门禁",
      "- **动作**：核对项目门禁与当前工作树。",
      "### PP-VERF-02 复用全局手册",
      "- **动作**：沿用通用复核手册。",
      "<!-- AGENT-METHODOLOGY-PROJECT:END -->",
      "### PP-OUT-03 后续非托管规则",
      "不得出现在项目原则摘录中。",
    ].join("\r\n"),
    "utf8",
  );
  await writeFile(path.join(projectSkills, projectSkill, "SKILL.md"), "# 项目验证手册\n检查项目门禁与发布凭据。\n", "utf8");
  return { root, nested };
}

test("getEvolverStatus summarizes registered projects and tolerates missing or corrupt project data", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
  const defaults = await getEvolverStatus(opts);
  assert.deepEqual([defaults.defaultScope, defaults.projectsCount, defaults.projects], ["global", 0, []]);

  const project = await makeProjectPack(sandbox);
  const id = "project-with-spaces-1234abcd";
  const missingRoot = path.join(sandbox.root, "missing");
  const corruptRoot = path.join(sandbox.root, "corrupt");
  await mkdir(path.join(corruptRoot, ".evolver"), { recursive: true });
  await writeFile(path.join(corruptRoot, ".evolver", "manifest.json"), "{corrupt", "utf8");
  const reviews = path.join(sandbox.home, "private", "projects", id, "reviews");
  await mkdir(path.join(reviews, "not-a-file.json"), { recursive: true });
  for (const file of ["pending-1.json", "pending-2.json", "notes.md"]) {
    await writeFile(path.join(reviews, file), "{}", "utf8");
  }
  const registered = [
    { id, name: "已初始化", rootPath: project.root, enabled: true, publishMode: "auto" },
    null,
    { id: "invalid", name: "缺路径" },
    { id: "missing", name: "目录缺失", rootPath: missingRoot, enabled: false, publishMode: "review" },
    { id: "corrupt", name: "清单损坏", rootPath: corruptRoot, publishMode: "invalid" },
  ];
  await setProjectsConfig(sandbox, "project", registered);
  const status = evolverStatusRpc.output.parse(await getEvolverStatus(opts));
  assert.equal(status.ok, true);
  assert.equal(status.packVersion, "1.2.0");
  assert.equal(status.defaultScope, "project");
  assert.equal(status.projectsCount, 3);
  assert.deepEqual(status.projects, [
    { id, name: "已初始化", rootPath: project.root, enabled: true, publishMode: "auto", packVersion: "0.2.0", principleCount: 2, pendingReviewsCount: 2 },
    { id: "missing", name: "目录缺失", rootPath: missingRoot, enabled: false, publishMode: "review", packVersion: null, principleCount: 0, pendingReviewsCount: 0 },
    { id: "corrupt", name: "清单损坏", rootPath: corruptRoot, enabled: true, publishMode: "review", packVersion: null, principleCount: 0, pendingReviewsCount: 0 },
  ]);

  await setProjectsConfig(sandbox, "all", registered);
  assert.equal((await getEvolverStatus(opts)).defaultScope, "all");
  await setProjectsConfig(sandbox, "bogus", registered);
  assert.equal((await getEvolverStatus(opts)).defaultScope, "global");
});

test("recordMistake and the record tool forward scope and project paths, with cwd as the project default", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
  const projectDir = path.join(sandbox.root, "Explicit Project");
  const cwd = path.join(sandbox.root, "Current Workspace");
  await mkdir(projectDir);
  await mkdir(cwd);
  const recordedArgs = async () => {
    const data = JSON.parse(await readFile(path.join(sandbox.root, "last-recorded-mistake.json"), "utf8"));
    return { scope: data.scope, project: data.project, sessionId: data.sessionId };
  };

  const direct = await recordMistake({
    summary: "项目失误", severity: "high", source: "paseo", scope: "project", projectDir: "  " + projectDir + "  ",
  }, opts);
  assert.equal(direct.ok, true);
  assert.match(direct.message, /项目域/);
  assert.deepEqual(await recordedArgs(), { scope: "project", project: projectDir, sessionId: null });

  const [tool] = createEvolverTools(opts);
  const context = makeToolContext(makeFakePaseo(), "project-agent", cwd);
  assert.equal(tool!.input.safeParse({ summary: "s", scope: "all" }).success, false);
  assert.equal((await tool!.execute({ summary: "项目工作目录", scope: "project" }, context)).isError, undefined);
  assert.deepEqual(await recordedArgs(), { scope: "project", project: cwd, sessionId: "project-agent" });
  assert.equal((await tool!.execute({ summary: "显式项目目录", scope: "project", projectDir }, context)).isError, undefined);
  assert.deepEqual(await recordedArgs(), { scope: "project", project: projectDir, sessionId: "project-agent" });
  assert.equal((await tool!.execute({ summary: "全局记录", scope: "global" }, context)).isError, undefined);
  assert.deepEqual(await recordedArgs(), { scope: "global", project: null, sessionId: "project-agent" });
});

test("lookupMethodology resolves the most specific registered root and tags project and global results", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const project = await makeProjectPack(sandbox);
  await setProjectsConfig(sandbox, "global", [
    { id: "parent-1234abcd", name: "上层项目", rootPath: sandbox.root },
    { id: "project-with-spaces-1234abcd", name: "项目包", rootPath: project.root },
  ]);
  const nested = process.platform === "win32"
    ? project.nested.toUpperCase().replaceAll("\\", "/")
    : project.nested.replaceAll("/", "\\");
  const opts = { evolverHome: sandbox.home, projectDir: "  " + nested + "  " };
  const keyword = evolverLookupResultSchema.parse(await lookupMethodology("门禁", opts));
  assert.equal(keyword.ok, true);
  assert.deepEqual(keyword.matches.map(({ id, kind, scope }) => [id, kind, scope]), [
    ["methodology-verification", "skill", "global"],
    ["P-VERF-01", "principle", "global"],
    ["PP-VERF-01", "principle", "project"],
    [projectSkill, "skill", "project"],
  ]);

  const projectId = await lookupMethodology("pp-verf-01", { ...opts, scope: "project" });
  assert.deepEqual(projectId.matches.map(({ id, path, scope }) => [id, path, scope]), [
    ["PP-VERF-01", "AGENTS.md", "project"],
    [projectSkill, ".agents/skills/project-verification/SKILL.md", "project"],
  ]);
  assert.match(projectId.matches[0]!.excerpt, /当前工作树/);
  assert.match(projectId.matches[1]!.excerpt, /项目门禁/);
  const sharedPlaybook = await lookupMethodology("PP-VERF-02", { ...opts, scope: "project" });
  assert.deepEqual(sharedPlaybook.matches.map(({ id, scope }) => [id, scope]), [
    ["PP-VERF-02", "project"],
    ["methodology-verification", "global"],
  ]);
  assert.doesNotMatch(sharedPlaybook.matches[0]!.excerpt, /非托管规则/);
  assert.deepEqual((await lookupMethodology("PP-OUT-01", opts)).matches, []);
  assert.deepEqual((await lookupMethodology("PP-VERF-01", { ...opts, scope: "global" })).matches, []);
  assert.deepEqual((await lookupMethodology("P-VERF-01", { ...opts, scope: "project" })).matches, []);
});

test("lookupMethodology handles missing packs and does not confuse sibling paths with registered descendants", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const project = await makeProjectPack(sandbox);
  await setProjectsConfig(sandbox, "project", [
    { id: "registered-1234abcd", name: "已注册", rootPath: project.root },
  ]);
  const opts = { evolverHome: sandbox.home, scope: "project" as const };
  const sibling = project.root + "-sibling";
  await mkdir(sibling);
  assert.deepEqual(await lookupMethodology("PP-VERF-01", { ...opts, projectDir: sibling }), {
    ok: true, query: "PP-VERF-01", matches: [], error: null,
  });
  assert.match((await lookupMethodology("门禁", opts)).error ?? "", /需要提供项目目录/);

  const noGlobal = { evolverHome: path.join(sandbox.root, "missing-home") };
  const projectOnly = await lookupMethodology(projectSkill, { ...noGlobal, projectDir: project.root });
  assert.equal(projectOnly.ok, true);
  assert.deepEqual(projectOnly.matches.map(({ id, scope }) => [id, scope]), [[projectSkill, "project"]]);
  const missing = await lookupMethodology(" 门禁 ", noGlobal);
  assert.deepEqual(missing, {
    ok: false, query: "门禁", matches: [],
    error: "方法论包目录不存在：" + path.join(noGlobal.evolverHome, "pack") + "（请先执行 agent-evolver subscribe / sync）",
  });
});

test("the lookup tool uses the current agent cwd, honors scope, and accepts an explicit project override", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const project = await makeProjectPack(sandbox);
  await setProjectsConfig(sandbox, "global", [
    { id: "registered-1234abcd", name: "已注册", rootPath: project.root },
  ]);
  const lookup = createEvolverTools({ evolverHome: sandbox.home })[1]!;
  const context = makeToolContext(makeFakePaseo(), "lookup-agent", project.nested);
  assert.equal(lookup.input.safeParse({ query: "门禁", scope: "invalid" }).success, false);

  const both = await lookup.execute({ query: "门禁" }, context);
  assert.equal(both.isError, undefined);
  const matches = evolverLookupResultSchema.parse(both.structuredContent).matches;
  assert.ok(matches.some((match) => match.id === "P-VERF-01" && match.scope === "global"));
  assert.ok(matches.some((match) => match.id === "PP-VERF-01" && match.scope === "project"));
  assert.ok(matches.some((match) => match.id === projectSkill && match.scope === "project"));

  const global = await lookup.execute({ query: "门禁", scope: "global" }, context);
  const globalMatches = evolverLookupResultSchema.parse(global.structuredContent).matches;
  assert.ok(globalMatches.length > 0 && globalMatches.every((match) => match.scope === "global"));
  const overrideContext = makeToolContext(makeFakePaseo(), "lookup-agent", sandbox.root);
  const override = await lookup.execute({ query: "PP-VERF-01", scope: "project", projectDir: project.root }, overrideContext);
  assert.deepEqual(
    evolverLookupResultSchema.parse(override.structuredContent).matches.map(({ id, scope }) => [id, scope]),
    [["PP-VERF-01", "project"], [projectSkill, "project"]],
  );
});

test("getEvolverStatus degrades gracefully on missing and corrupt data", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "evolver-empty-test-"));
  try {
    const emptyHome = path.join(root, "missing-home");
    const status = await getEvolverStatus({ cliPath: path.join(root, "no-cli.mjs"), evolverHome: emptyHome });
    assert.equal(status.ok, true);
    assert.equal(status.installed, false);
    assert.equal(status.packVersion, null);
    assert.equal(status.latestScorecard, null);
    assert.deepEqual(status.recentRetros, []);
    assert.deepEqual(status.deployedTargets, []);
    assert.equal(status.principleCount, 0);
    assert.equal(status.hardenSuggestionsCount, 0);

    const corruptHome = path.join(root, "corrupt-home");
    await mkdir(corruptHome, { recursive: true });
    await writeFile(path.join(corruptHome, "config.json"), "{corrupt", "utf8");
    const mockCli = path.join(root, "mock-cli.mjs");
    await writeFile(mockCli, MOCK_CLI_SOURCE, "utf8");
    const corrupt = await getEvolverStatus({ cliPath: mockCli, evolverHome: corruptHome });
    assert.equal(corrupt.ok, true);
    assert.match(corrupt.error ?? "", /损坏/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lookupMethodology: principle ID, keyword, skill name, and no-result boundary", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { evolverHome: sandbox.home };

    const byId = await lookupMethodology("P-VERF-01", opts);
    assert.equal(byId.ok, true);
    const principle = byId.matches.find((match) => match.kind === "principle" && match.id === "P-VERF-01");
    assert.ok(principle);
    assert.match(principle.excerpt, /门禁/);
    assert.equal(principle.path, "CORE.md");
    // The principle's playbook skill rides along.
    assert.ok(byId.matches.some((match) => match.kind === "skill" && match.id === "methodology-verification"));

    const byKeyword = await lookupMethodology("自愈止损", opts);
    assert.equal(byKeyword.ok, true);
    assert.ok(byKeyword.matches.some((match) => match.kind === "skill" && match.id === "methodology-verification"));

    const byCoreKeyword = await lookupMethodology("门禁", opts);
    assert.ok(byCoreKeyword.matches.some((match) => match.kind === "principle" && match.id === "P-VERF-01"));

    const bySkillName = await lookupMethodology("methodology-verification", opts);
    assert.ok(bySkillName.matches.some((match) => match.kind === "skill" && match.id === "methodology-verification"));

    const noResult = await lookupMethodology("不存在的关键词-xyz", opts);
    assert.equal(noResult.ok, true);
    assert.deepEqual(noResult.matches, []);
    assert.equal(noResult.error, null);

    const emptyQuery = await lookupMethodology("   ", opts);
    assert.equal(emptyQuery.ok, false);

    const missingPack = await lookupMethodology("P-VERF-01", { evolverHome: path.join(sandbox.root, "no-home") });
    assert.equal(missingPack.ok, false);
    assert.match(missingPack.error ?? "", /方法论包目录不存在/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("shouldInjectEvolverTools filters background, non-interactive and subagent sessions", () => {
  const top = { background: false, purpose: "interactive", labels: {} };
  assert.equal(shouldInjectEvolverTools(top), true);
  assert.equal(shouldInjectEvolverTools({ ...top, labels: undefined }), true);
  assert.equal(shouldInjectEvolverTools({ ...top, labels: { "paseo.parent-agent-id": "  " } }), true);
  assert.equal(shouldInjectEvolverTools({ ...top, background: true }), false);
  assert.equal(shouldInjectEvolverTools({ ...top, purpose: "history" }), false);
  assert.equal(shouldInjectEvolverTools({ ...top, labels: { "paseo.parent-agent-id": "agent-parent" } }), false);
});

test("EVOLVER_TOOLS_HINT is exactly three guidance lines without CORE.md content", () => {
  const lines = EVOLVER_TOOLS_HINT.split("\n");
  assert.equal(lines.length, 3);
  assert.match(EVOLVER_TOOLS_HINT, /evolver_record_mistake/);
  assert.match(EVOLVER_TOOLS_HINT, /evolver_methodology_lookup/);
  assert.match(EVOLVER_TOOLS_HINT, /evolver_sync_methodology/);
  assert.ok(!EVOLVER_TOOLS_HINT.includes("### P-"));
  assert.ok(EVOLVER_TOOLS_HINT.length < 600);
});

test("runCliJson parses mock CLI JSON, propagates AGENT_EVOLVER_HOME, and rejects on failure", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
    const collected = await runCliJson<{ dryRun: boolean; bySource: Record<string, number> }>(["collect", "--dry-run"], opts);
    assert.equal(collected.dryRun, true);
    assert.deepEqual(collected.bySource, { dsh: 2, claude: 2 });

    const recorded = await runCliJson<{ evolverHomeEnv: string | null; sessionId: string | null }>(
      ["record-mistake", "--summary", "s", "--session-id", "sess-9"],
      opts,
    );
    assert.equal(recorded.evolverHomeEnv, sandbox.home);
    assert.equal(recorded.sessionId, "sess-9");

    await assert.rejects(
      () => runCliJson(["sync", "--fail"], opts),
      /mock sync failure/,
    );
    await assert.rejects(
      () => runCliJson(["unknown-command"], opts),
      /unknown command/,
    );
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("recordMistake wraps the CLI into a structured result", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
    const ok = await recordMistake(
      { summary: "测试失误", severity: "high", source: "paseo", principle: "P-VERF-01", sessionId: "s-1", context: "ctx" },
      opts,
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.incidentId, "inc-mock-0001");
    assert.equal(ok.date, "2026-12-02");
    assert.equal(ok.error, null);
    assert.match(ok.message, /进化证据池/);

    const failed = await recordMistake({ summary: "FAIL", severity: "normal", source: "paseo" }, opts);
    assert.equal(failed.ok, false);
    assert.equal(failed.incidentId, null);
    assert.match(failed.error ?? "", /mock record failure/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("previewCollectDryRun maps collect --dry-run statistics", async () => {
  const sandbox = await makeSandbox();
  try {
    const result = await previewCollectDryRun({ cliPath: sandbox.cli, evolverHome: sandbox.home });
    assert.equal(result.ok, true);
    assert.equal(result.sessionsCollected, 4);
    assert.equal(result.arcsStitched, 3);
    assert.equal(result.incidentsCreated, 2);
    assert.deepEqual(result.bySource, { dsh: 2, claude: 2 });
    assert.equal(result.error, null);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("syncMethodology runs local sync and reports skipped/force semantics", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
    const plain = await syncMethodology(opts);
    assert.equal(plain.ok, true);
    assert.equal(plain.skipped, false);
    assert.equal(plain.version, "1.2.0");
    assert.deepEqual(plain.syncedTargets, ["dsh", "claude"]);
    assert.deepEqual(plain.warnings, ["mock warning"]);
    assert.equal("hostReport" in plain, false, "sync never fans out to other hosts");
    assert.equal(plain.error, null);
    assert.deepEqual(evolverSyncRpc.input.parse({ force: true, pushHosts: true }), { force: true });

    const forced = await runCliJson<{ force: boolean }>(["sync", "--force"], opts);
    assert.equal(forced.force, true);
    assert.equal(plain.reason, null);
    assert.equal((await syncMethodology({ ...opts, ifStale: true })).reason, "if-stale");
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("startup update check runs once with the TTL throttle, honors the shared switch and cancels on dispose", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const bridge = { cliPath: sandbox.cli, evolverHome: sandbox.home };
  const runCheck = async (readOptions: () => Promise<EvolverBridgeOptions | null>, { cancelFirst = false } = {}) => {
    const calls: SyncMethodologyOptions[] = [];
    let finished!: () => void;
    const done = new Promise<void>((resolve) => { finished = resolve; });
    const cancel = scheduleStartupUpdateCheck({
      readOptions, delayMs: 0,
      run: async (opts) => { calls.push(opts); const result = await syncMethodology(opts); finished(); return result; },
    });
    if (cancelFirst) cancel();
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 300))]);
    cancel();
    return calls;
  };

  const ran = await runCheck(async () => bridge);
  assert.equal(ran.length, 1);
  assert.equal(ran[0]!.ifStale, true, "startup check relies on the core sync TTL");
  assert.equal(ran[0]!.timeoutMs, 15 * 60_000, "startup sync allows the same merge window as manual sync");
  assert.equal(ran[0]!.cliPath, sandbox.cli);
  assert.equal(ran[0]!.evolverHome, sandbox.home);
  assert.ok(ran[0]!.signal, "the running check is cancellable");

  assert.equal((await runCheck(async () => bridge, { cancelFirst: true })).length, 0, "disposing before the delay skips the check");
  assert.equal((await runCheck(async () => null)).length, 0, "invalid plugin settings skip the check");
  assert.equal((await runCheck(async () => { throw new Error("unreadable"); })).length, 0);
  assert.equal((await runCheck(async () => ({ ...bridge, evolverHome: path.join(sandbox.root, "missing") }))).length, 0,
    "no core config means nothing to update");

  const file = path.join(sandbox.home, "config.json");
  const config = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  await writeFile(file, JSON.stringify({ ...config, targets: { enabled: ["claude"], syncHooks: false } }), "utf8");
  assert.equal((await runCheck(async () => bridge)).length, 0, "the 打开软件时同步 switch also governs Paseo start");
});

test("createEvolverTools executes callbacks and returns structured errors", async () => {
  const sandbox = await makeSandbox();
  try {
    const paseo = makeFakePaseo();
    const tools = createEvolverTools({ cliPath: sandbox.cli, evolverHome: sandbox.home });
    assert.deepEqual(tools.map((tool) => tool.name), [
      "evolver_record_mistake",
      "evolver_methodology_lookup",
      "evolver_sync_methodology",
    ]);
    const [recordTool, lookupTool, syncTool] = tools;
    const context = makeToolContext(paseo);

    // Input validation.
    assert.equal(recordTool!.input.safeParse({ summary: "" }).success, false);
    assert.equal(recordTool!.input.safeParse({ summary: "ok", severity: "bogus" }).success, false);
    assert.equal(recordTool!.input.safeParse({ summary: "ok" }).success, true);
    assert.equal(lookupTool!.input.safeParse({ query: "" }).success, false);
    assert.equal(syncTool!.input.safeParse({ force: true }).success, true);

    // record: success, sessionId defaults to the current agent.
    const recorded = (await recordTool!.execute({ summary: "工具失误" }, context)) as {
      isError?: boolean;
      structuredContent: { ok: boolean; incidentId: string | null };
    };
    assert.equal(recorded.isError, undefined);
    assert.equal(recorded.structuredContent.ok, true);
    assert.equal(recorded.structuredContent.incidentId, "inc-mock-0001");

    // record: CLI failure surfaces as a structured error result.
    const failed = (await recordTool!.execute({ summary: "FAIL" }, context)) as {
      isError?: boolean;
      structuredContent: { ok: boolean; error: string | null };
    };
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent.ok, false);
    assert.match(failed.structuredContent.error ?? "", /mock record failure/);

    // lookup: structured matches.
    const looked = (await lookupTool!.execute({ query: "P-VERF-01" }, context)) as {
      structuredContent: { ok: boolean; matches: Array<{ id: string }> };
    };
    assert.equal(looked.structuredContent.ok, true);
    assert.ok(looked.structuredContent.matches.some((match) => match.id === "P-VERF-01"));

    // lookup: missing pack is a structured error, not a throw.
    const brokenLookupTools = createEvolverTools({ evolverHome: path.join(sandbox.root, "absent") });
    const brokenLookup = (await brokenLookupTools[1]!.execute({ query: "门禁" }, context)) as {
      isError?: boolean;
      structuredContent: { ok: boolean };
    };
    assert.equal(brokenLookup.isError, true);
    assert.equal(brokenLookup.structuredContent.ok, false);

    // sync: local only; the removed broadcast argument is not part of the tool contract.
    const synced = (await syncTool!.execute({}, context)) as { structuredContent: Record<string, unknown> };
    assert.equal(synced.structuredContent.ok, true);
    assert.equal("hostReport" in synced.structuredContent, false);
    assert.deepEqual(syncTool!.input.parse({ pushHosts: true }), {});
    assert.doesNotMatch(EVOLVER_TOOLS_HINT, /pushHosts|在线主机/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});


const boundDigest = "a".repeat(64);

test("explicit missing cliPath is an error even when a runtime CLI is available", async (t) => {
  const opts = await makeCliFixture(t, "console.log('{}');");
  await mkdir(path.join(opts.evolverHome, "private"), { recursive: true });
  await writeFile(path.join(opts.evolverHome, "private", "runtime.json"),
    JSON.stringify({ schemaVersion: 1, cliEntryPath: opts.cliPath }));
  const options = { evolverHome: opts.evolverHome, pathEnv: "" };
  assert.equal(resolveCliEntry(undefined, options).ok, true);
  const cliPath = path.join(opts.evolverHome, "missing.mjs");
  const resolution = resolveCliEntry(cliPath, options);
  assert.equal(resolution.ok, false);
  if (!resolution.ok) assert.match(resolution.error, /Configured cliPath.*missing\.mjs/);
  await assert.rejects(runCliJson(["sync"], { ...opts, cliPath }), /Configured cliPath/);
});

test("mutating RPCs refuse both unreadable and invalid settings before spawning a CLI", async (t) => {
  const opts = await makeCliFixture(t, "import fs from 'node:fs'; fs.writeFileSync(new URL('invoked', import.meta.url), 'unexpected');");
  await mkdir(path.join(opts.evolverHome, "private"), { recursive: true });
  await writeFile(path.join(opts.evolverHome, "private", "runtime.json"),
    JSON.stringify({ schemaVersion: 1, cliEntryPath: opts.cliPath }));
  const previousHome = process.env.AGENT_EVOLVER_HOME;
  process.env.AGENT_EVOLVER_HOME = opts.evolverHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.AGENT_EVOLVER_HOME;
    else process.env.AGENT_EVOLVER_HOME = previousHome;
  });
  const handlers = new Map<string, (input: unknown, context: { paseo: PaseoApi }) => Promise<unknown>>();
  let unreadable = true;
  const dispose = contribute({
    registerSettings: () => ({ read: async () => {
      if (unreadable) throw new Error("Fixture unavailable");
      return { status: "invalid", revision: "fixture", error: "Bad settings" };
    } }),
    addHook: () => () => {},
    handle: (contract: { name: string }, handler: (typeof handlers extends Map<string, infer H> ? H : never)) =>
      handlers.set(contract.name, handler),
  } as unknown as Parameters<typeof contribute>[0]);
  t.after(dispose);
  const targets: Array<[string, unknown]> = [
    ["core-install", {}], ["core-uninstall", {}], ["sync", {}], ["record-mistake", { summary: "Fixture" }], ["config-save", { patch: {} }],
    ["credentials", { action: "https-clear", source: "https://example.invalid/rules" }],
    ["evolve", { action: "start", mode: "daily", scope: "global" }],
    ["rollback", { operation: "revert", revertTag: "v1.0.0", reason: "Fixture" }], ["scheduler", { action: "uninstall" }],
    ...(["enable", "disable", "apply", "rollback", "uninstall"].map((action): [string, unknown] =>
      ["project", { action, dirOrId: "fixture" }])),
    ["review-apply", {}],
  ];
  for (const invalid of [false, true]) {
    unreadable = !invalid;
    for (const [name, input] of targets) {
      const handler = handlers.get("evolver." + name);
      assert.ok(handler, name);
      await assert.rejects(handler(input, { paseo: makeFakePaseo() }), /插件设置.*操作已停止/);
    }
    const credentialWrite = handlers.get("evolver.https-credential-write");
    assert.ok(credentialWrite);
    assert.deepEqual(await credentialWrite({ source: "https://example.invalid/rules", username: "fixture", token: "must-not-echo" },
      { paseo: makeFakePaseo() }), { ok: false, error: "核心当前不可写，未保存 HTTPS 凭据。" });
  }
  await assert.rejects(readFile(path.join(path.dirname(opts.cliPath), "invoked")), { code: "ENOENT" });
});

test("bridges option-like free text as one argument per value", async (t) => {
  const opts = await makeCliFixture(t, [
    "import fs from 'node:fs';",
    "const args = process.argv.slice(2);",
    "fs.writeFileSync(new URL('argv.json', import.meta.url), JSON.stringify(args));",
    "if (args[0] === 'record-mistake') console.log(JSON.stringify({ id:'fixture-id' }));",
    "if (args[0] === 'rollback') console.log(JSON.stringify({ rollback:{ restoredFromTag:'v1.0.0' } }));",
    "if (args[0] === 'project') console.log('{}');",
  ].join("\n"));
  const argv = async () => JSON.parse(await readFile(path.join(path.dirname(opts.cliPath), "argv.json"), "utf8"));
  assert.equal((await recordMistake({ summary: "--dry-run", severity: "normal", context: "-literal --force", source: "-source",
    principle: "-rule", sessionId: "--session", scope: "project", projectDir: "-project" }, opts)).ok, true);
  assert.deepEqual(await argv(), ["record-mistake", "--summary=--dry-run", "--severity", "normal", "--source=-source",
    "--principle=-rule", "--session-id=--session", "--context=-literal --force", "--scope", "project", "--project=-project"]);
  assert.equal((await runEvolverRollback({ toTag: "-revision", reason: "--literal reason" }, opts)).ok, true);
  assert.deepEqual(await argv(), ["rollback", "--to=-revision", "--reason=--literal reason"]);
  assert.equal((await manageEvolverProject({ action: "enable", dir: "-project", name: "--label" }, opts)).ok, true);
  assert.deepEqual(await argv(), ["project", "enable", "--project=-project", "--name=--label"]);
});

test("isolates legacy and malformed pending reviews and keeps title optional", async (t) => {
  const opts = await makeCliFixture(t, "");
  const directory = path.join(opts.evolverHome, "private", "projects", "fixture", "reviews");
  await mkdir(directory, { recursive: true });
  const legacy = path.join(directory, "legacy.json");
  const broken = path.join(directory, "broken.json");
  const principle = { id: "PP-TEST-01", action: "promote" };
  await writeFile(legacy, JSON.stringify({ projectId: "fixture", newVersion: "1.3.0",
    proposal: { principleChanges: [null, principle] } }));
  await writeFile(broken, "not JSON");
  const current = { reviewArtifactPath: path.join(directory, "current.json"), version: "1.4.0", principles: [principle] };
  const status = { project: { id: "fixture", name: "Fixture", rootPath: opts.evolverHome, enabled: true,
    publishMode: "review", syncClaudeProjectRules: false, syncSkills: true }, manifest: null, packVersion: "1.2.0",
    snapshots: [], latestScorecard: null, pendingReviews: [broken, null, legacy, current], pendingReviewsCount: 4 };
  const global = { ...fixtureReview, proposal: { principleChanges: [{ id: "P-VERF-01", action: "promote" }] } };
  await writeFile(opts.cliPath, "console.log(JSON.stringify(process.argv[2] === 'inspect' ? " +
    JSON.stringify({ ...fixtureInspection, pendingReviews: [null, { ...global, version: 42 }, global] }) +
    " : " + JSON.stringify(status) + "));");
  const inspected = await inspectEvolverMethodology(opts);
  assert.equal(inspected.ok, true, inspected.error ?? undefined);
  assert.equal(inspected.pendingReviews.length, 1);
  assert.deepEqual(inspected.pendingReviews[0]?.proposal.principleChanges, [{ id: "P-VERF-01", action: "promote" }]);
  const details = projectDetailsSchema.parse((await manageEvolverProject({ action: "status", dir: "fixture" }, opts)).data);
  assert.equal(details.pendingReviewsCount, 2);
  assert.deepEqual(details.reviewSummaries?.map((entry) => [entry.path, entry.principles]), [
    [legacy, [principle]], [current.reviewArtifactPath, [principle]],
  ]);
});

test("Wave 11B bridges both review digests, project scope preference, and pending review metadata", async (t) => {
  const pending = { ...fixtureReview, contentSha256: boundDigest, baseVersion: "1.2.0" };
  const projectReview = {
    reviewArtifactPath: fixtureReviewPath, version: "1.3.0", createdAt: fixtureDate,
    contentSha256: boundDigest, baseVersion: "1.2.0", summary: "Fixture",
    principles: [{ id: "PP-TEST-01", action: "add", title: "Fixture principle" }],
  };
  const projectStatus = {
    project: { id: "fixture", name: "Fixture", rootPath: os.tmpdir(),
      enabled: true, publishMode: "review", syncClaudeProjectRules: false, syncSkills: true },
    packVersion: "1.2.0", manifest: null, snapshots: [], latestScorecard: null,
    pendingReviews: [projectReview], pendingReviewsCount: 1,
  };
  const opts = await makeCliFixture(t, [
    'const args = process.argv.slice(2);',
    'const out = data => console.log(JSON.stringify(data));',
    'const requireArgs = expected => { if (JSON.stringify(args) !== JSON.stringify(expected)) process.exit(2); };',
    'if (args[0] === "inspect") out(' + JSON.stringify({ ...fixtureInspection, pendingReviews: [pending] }) + ');',
    'if (args[0] === "review") { requireArgs(' + JSON.stringify(
      ["review", "apply", "--review=" + fixtureReviewPath, "--digest=" + boundDigest]) + ');',
    'out(' + JSON.stringify({ ok: true, appliedVersion: "1.3.0", reviewArtifactPath: fixtureReviewPath, reviewBranch: null, synced: true }) + '); }',
    'if (args[0] === "project" && args[1] === "status") out(' + JSON.stringify(projectStatus) + ');',
    'if (args[0] === "project" && args[1] === "apply") { requireArgs(' + JSON.stringify(
      ["project", "apply", "--project=fixture", "--review=" + fixtureReviewPath, "--digest=" + boundDigest]) + '); out({args}); }',
    'if (args[0] === "project" && args[1] === "enable") { requireArgs(' + JSON.stringify(
      ["project", "enable", "--project=fixture", "--keep-default-scope"]) + '); out({args}); }',
  ].join("\n"));
  assert.equal(evolverConfigSchema.parse({ projects: { crossProjectPromoteMinProjects: 1 } }).projects.crossProjectPromoteMinProjects, 1);
  assert.equal(evolverReviewApplyRpc.input.safeParse({ expectedDigest: "wrong" }).success, false);
  const inspect = await inspectEvolverMethodology(opts);
  assert.equal(inspect.ok, true, inspect.error ?? undefined);
  assert.equal(inspect.pendingReviews[0]?.contentSha256, boundDigest);
  assert.equal(inspect.pendingReviews[0]?.baseVersion, "1.2.0");
  assert.equal((await applyEvolverGlobalReview({ reviewPath: fixtureReviewPath, expectedDigest: boundDigest }, opts)).ok, true);
  for (const input of [
    { action: "apply", dirOrId: "fixture", reviewPath: fixtureReviewPath, expectedDigest: boundDigest },
    { action: "enable", dir: "fixture", keepDefaultScope: true },
  ]) {
    const result = await manageEvolverProject(evolverProjectRpc.input.parse(input), opts);
    assert.equal(result.ok, true, result.error ?? undefined);
  }
  const status = await manageEvolverProject({ action: "status", dirOrId: "fixture" }, opts);
  const details = projectDetailsSchema.parse(status.data);
  assert.deepEqual(details.pendingReviews, [projectReview]);
  assert.equal(details.reviewSummaries?.[0]?.baseVersion, projectReview.baseVersion);
  assert.equal(details.reviewSummaries?.[0]?.contentSha256, boundDigest);
});

test("Wave 11B retains valid logs alongside malformed legacy entries", async (t) => {
  const log = { id: "fixture", startedAt: fixtureDate, finishedAt: fixtureDate,
    durationMs: 2, command: "sync", trigger: "paseo", status: "ok", summary: "Test" };
  const opts = await makeCliFixture(t, "console.log(JSON.stringify(" + JSON.stringify({
    ok: true, logFile: "runs.jsonl", total: 4, entries: [{ ...log, durationMs: "old" }, log, null, { summary: "Incomplete" }],
  }) + "));");
  const result = await getEvolverLogs({}, opts);
  assert.equal(result.ok, true, result.error ?? undefined);
  assert.deepEqual(result.entries, [log]);
  assert.equal(result.skippedMalformed, 3);
});

test("Wave 11B rejects primitive and array config files and bounds lookup by resolved root and file size", async (t) => {
  const opts = await makeCliFixture(t, "console.log('{}');");
  const config = path.join(opts.evolverHome, "config.json");
  for (const value of ["[]", "null", "false", '"text"', "7"]) {
    await writeFile(config, value);
    const status = await getEvolverStatus(opts);
    assert.equal(status.installed, false);
    assert.match(status.error ?? "", /config\.json/);
  }
  await writeFile(config, "{}");
  const pack = path.join(opts.evolverHome, "pack");
  const skills = path.join(pack, "skills");
  const outside = path.join(opts.evolverHome, "not-a-pack");
  const large = path.join(skills, "methodology-large");
  await mkdir(large, { recursive: true });
  await mkdir(outside);
  const keyword = "boundary-fixture";
  await writeFile(path.join(outside, "SKILL.md"), keyword);
  await symlink(outside, path.join(skills, "methodology-escape"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(path.join(large, "SKILL.md"), keyword + " ".repeat(512 * 1024));
  await mkdir(path.join(skills, "methodology-directory", "SKILL.md"), { recursive: true });
  assert.deepEqual((await lookupMethodology(keyword, opts)).matches, []);

  const normal = path.join(skills, "methodology-fixture");
  await mkdir(normal);
  await writeFile(path.join(normal, "SKILL.md"), keyword);
  assert.deepEqual((await lookupMethodology(keyword, opts)).matches.map((hit) => hit.id), ["methodology-fixture"]);
});

test("Wave 11B prefers the existing runtime Node executable and falls back when absent", async (t) => {
  const opts = await makeCliFixture(t, "console.log('{}');");
  const privateDir = path.join(opts.evolverHome, "private");
  await mkdir(privateDir);
  const entry = path.join(opts.evolverHome, "runtime-cli.js");
  await writeFile(entry, "console.log(JSON.stringify({execPath:process.execPath}));");
  const alternate = path.join(opts.evolverHome, process.platform === "win32" ? "fixture-node.exe" : "fixture-node");
  await copyFile(process.execPath, alternate);
  if (process.platform !== "win32") await chmod(alternate, 0o755);
  const runtimeFile = path.join(privateDir, "runtime.json");
  await writeFile(runtimeFile, JSON.stringify({ schemaVersion: 1, cliEntryPath: entry, nodeExecPath: alternate }));
  const discovery = { evolverHome: opts.evolverHome };
  assert.equal((await runCliJson<{execPath: string}>([], discovery)).execPath, alternate);
  await writeFile(runtimeFile, JSON.stringify({ schemaVersion: 1, cliEntryPath: entry, nodeExecPath: alternate + ".missing" }));
  assert.equal((await runCliJson<{execPath: string}>([], discovery)).execPath, process.execPath);
});

test("Wave 11B re-reads injected tool permissions and resolves invocation cwd and cancellation", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  let enabled = true;
  let reads = 0;
  let cliPath = sandbox.cli;
  type Hook = (input: { request: { background: boolean; purpose: string; tools: AgentToolDefinition[] } }) =>
    Promise<{ tools: AgentToolDefinition[] } | undefined>;
  let hook!: Hook;
  const stop = contribute({
    registerSettings: () => ({ read: async () => {
      reads++;
      return { status: "ready", values: { cliPath, evolverHome: sandbox.home, injectTools: enabled } };
    } }),
    addHook: (_name: string, callback: Hook) => { hook = callback; return () => {}; },
    handle: () => {},
  } as unknown as Parameters<typeof contribute>[0]);
  t.after(stop);
  const request = { background: false, purpose: "interactive", tools: [] };
  const tools = (await hook({ request }))?.tools;
  assert.ok(tools);
  const context = { ...makeToolContext(makeFakePaseo(), "fixture", sandbox.home), cwd: sandbox.root };
  const input = { summary: "Fixture", scope: "project", projectDir: "relative-project" };
  assert.equal((await tools[0]!.execute(input, context)).isError, undefined);
  const record = JSON.parse(await readFile(path.join(sandbox.root, "last-recorded-mistake.json"), "utf8"));
  assert.equal(record.project, path.join(sandbox.root, "relative-project"));
  enabled = false;
  for (const [i, params] of [input, { query: "fixture" }, { force: true }].entries()) {
    assert.match((await tools[i]!.execute(params, context)).text ?? "", /关闭智能体工具/);
  }
  assert.equal(reads, 5);
  assert.equal(await hook({ request }), undefined);

  enabled = true;
  const marker = path.join(sandbox.root, "cli-started");
  cliPath = path.join(sandbox.root, "slow-cli.mjs");
  await writeFile(cliPath, 'import { writeFileSync } from "node:fs"; writeFileSync(' +
    JSON.stringify(marker) + ', "started"); setTimeout(() => console.log("{}"), 10000);');
  const aborter = new AbortController();
  const pending = tools[0]!.execute(input, { ...context, signal: aborter.signal });
  let started = false;
  try {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      try { started = (await readFile(marker, "utf8")) === "started"; break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 15)); }
    }
    assert.equal(started, true);
  } finally { aborter.abort(); }
  assert.match((await pending).text ?? "", /执行已取消/);
});

test("Wave 11B Paseo UI guards approval identity and displays save failures without HTML", async () => {
  const clientDir = path.join(pluginRoot, "client");
  const sectionsDir = path.join(clientDir, "sections");
  const sectionFiles = (await readdir(sectionsDir)).filter((name) => name.endsWith(".tsx"));
  const tsxContents = await Promise.all([
    readFile(path.join(clientDir, "settings-screen.tsx"), "utf8"),
    ...sectionFiles.map((name) => readFile(path.join(sectionsDir, name), "utf8")),
  ]);
  for (const jsx of tsxContents) {
    assert.doesNotMatch(jsx, /<(?:div|span|p|button|input|label|section|form)\b/);
  }
  const readSection = (name: string) => readFile(path.join(sectionsDir, name + ".tsx"), "utf8");
  const [overview, projects, settings, core] = await Promise.all(
    ["overview", "projects", "plugin-settings", "core-settings"].map(readSection));
  assert.match(overview!, /review\.contentSha256 === selectedReview\.contentSha256/);
  assert.match(overview!, /expectedDigest: selectedReview\.contentSha256/);
  assert.match(projects!, /item\.contentSha256 === review\.digest/);
  assert.match(projects!, /expectedDigest: review\.digest/);
  assert.match(projects!, /value=\{keepDefaultScope\}/);
  assert.match(settings!, /ok === false/);
  assert.match(settings!, /toast\.error\(settings\.saveError\)/);
  assert.match(settings!, /<SettingsRow[^>]*error=\{settings\.saveError\}/);
  assert.match(core!, /仅项目规则/);
});

test("guided lifecycle and stage-based UI places action options inside confirmation modals", async () => {
  const clientDir = path.join(pluginRoot, "client");
  // Keep source-shape assertions identical on Git's LF and CRLF checkouts.
  const readClient = async (file: string) => (await readFile(path.join(clientDir, file), "utf8")).replace(/\r\n/g, "\n");
  const [common, screen, overview, projects, settings, controls, core, ruleSettings, ruleActions, ruleCredentials, syncRoles] = await Promise.all([
    readClient(path.join("sections", "common.tsx")),
    readClient("settings-screen.tsx"),
    readClient(path.join("sections", "overview.tsx")),
    readClient(path.join("sections", "projects.tsx")),
    readClient(path.join("sections", "plugin-settings.tsx")),
    readClient(path.join("sections", "core-lifecycle.tsx")),
    readClient(path.join("sections", "core-settings.tsx")),
    readClient(path.join("sections", "rule-settings.tsx")),
    readClient(path.join("sections", "rule-actions.tsx")),
    readClient(path.join("sections", "rule-credentials.tsx")),
    readClient(path.join("sections", "sync-roles.tsx")),
  ]);
  assert.deepEqual([...screen.matchAll(/\{ id: "(\w+)", title: "([^"]+)" \}/g)].map(([, id, title]) => [id, title]), [
    ["overview", "概览"], ["generation", "规则生成"], ["subscription", "订阅与应用"], ["maintenance", "核心与维护"],
  ]);
  assert.doesNotMatch(screen, /title:\s*"设置"/);

  // Stages are single scrolling pages: no second-level tab bars inside them.
  assert.doesNotMatch(settings, /<TabBar\b/);

  const schedule = await readClient(path.join("sections", "schedule-logs.tsx"));
  const clientSources = [common, screen, overview, projects, settings, controls, core, schedule, ruleSettings, ruleActions, ruleCredentials, syncRoles];
  for (const source of clientSources) {
    // Other devices pull from the rules repository on their own schedule; the plugin never broadcasts.
    assert.doesNotMatch(source, /pushOnlineHosts|pushHosts|hostReport|通知其他/);
    // Save is always visible in a section header, never inside a collapsible advanced group.
    for (const match of source.matchAll(/<SaveButton\b/g)) {
      assert.match(source.slice(Math.max(0, match.index! - 40), match.index!), /trailing=\{\s*$/, "SaveButton must be a section trailing action");
    }
    for (const group of source.matchAll(/<MoreOptions\b[\s\S]*?<\/MoreOptions>/g)) {
      assert.doesNotMatch(group[0], /SaveButton|保存/, "advanced groups must not contain save actions");
    }
  }
  assert.doesNotMatch(common, /AdvancedCollapsible|SaveBar/);
  // Folding a single setting only adds a click, so MoreOptions shows a lone row in place.
  assert.match(common, /if \(settingRows\(children\)\.length <= 1\) return <>\{children\}<\/>;/);
  // The rules repository is edited in 核心与维护; status and rollback don't repeat it with a jump button.
  assert.doesNotMatch(overview + ruleActions, /label="(当前)?来源"|前往核心/);

  // Confirm dialogs: fields in a card, buttons in their own row outside the card.
  const confirmBody = /export function Confirm\([\s\S]*?\n}\n/.exec(common)?.[0] ?? "";
  assert.ok(confirmBody.indexOf("</SettingsCard>}") > 0 && confirmBody.indexOf('label="取消"') > confirmBody.indexOf("</SettingsCard>}"));

  // Project card: the four actions share one row.
  const projectRow = /<ButtonRow>([\s\S]*?)<\/ButtonRow>/.exec(projects)?.[1] ?? "";
  assert.equal(projectRow.match(/<ActionButton\b/g)?.length, 4);
  for (const label of ["详情", "回滚", "卸载"]) assert.match(projectRow, new RegExp(`label="${label}"`));
  assert.match(projectRow, /<ActionButton[^>]*label=\{project\.enabled \? "停用" : "启用"\}/);
  assert.doesNotMatch(projectRow, /generationDisabled/);
  assert.match(projects, /trailing=\{<ActionButton[^>]*label="添加项目"/);
  assert.match(projects, /\{addOpen && <Confirm/);
  assert.match(projects, /\{generationDisabled && <SettingsRow label="生成已关闭，项目规则不会自动进化；项目设置会保留"/);
  assert.match(projects, /const showScope = !generationDisabled && defaultScope === "global" && enabledCount > 0/);
  assert.equal(projects.match(/\bgenerationDisabled\b/g)?.length, 5, "generation only changes project notices, not project actions");

  // Core lifecycle lives in one section: install/upgrade, health check, uninstall in one row.
  const coreSection = /export function CoreSection\([\s\S]*$/.exec(controls)?.[0] ?? "";
  const coreRow = /<ButtonRow>([\s\S]*?)<\/ButtonRow>/.exec(coreSection)?.[1] ?? "";
  assert.match(coreRow, /安装/);
  assert.match(coreRow, /体检/);
  assert.match(coreRow, /卸载/);

  // One-off action options live only inside their confirmation dialogs.
  const uninstallConfirm = /\{uninstallOpen && <Confirm\b[\s\S]*?<\/Confirm>\}/.exec(controls)?.[0];
  assert.ok(uninstallConfirm, "uninstall switches must live inside Confirm");
  assert.match(uninstallConfirm, /value=\{deleteConfig\}/);
  assert.match(uninstallConfirm, /value=\{deleteData\}/);
  assert.doesNotMatch(controls.replace(uninstallConfirm, ""), /value=\{delete(?:Config|Data)\}/);
  assert.match(controls, /\[deleteConfig, setDeleteConfig\] = useState\(false\)/);
  assert.match(controls, /\[deleteData, setDeleteData\] = useState\(false\)/);
  const installDialog = /function InstallDialog\([\s\S]*?<\/Confirm>;/.exec(controls)?.[0] ?? "";
  assert.match(installDialog, /value=\{installScheduler\}/);
  assert.doesNotMatch(controls.replace(installDialog, ""), /value=\{installScheduler\}/);
  assert.match(installDialog, /mode === "setup" && <SettingsSwitch label="启用定时任务"/);
  assert.match(installDialog, /onConfirm\(mode === "setup" \? \{[^}]*installScheduler \} : \{\}\)/);

  assert.match(overview, /if \(!cliReady\)/);
  assert.doesNotMatch(overview, /installModeFor\(status\) === "upgrade"|核心有新版本/);
  assert.match(overview, /upgrade\?\.state === "running" \|\| upgrade\?\.state === "failed"/);
  assert.match(overview, /actionLabel="重试升级"[\s\S]*retryAutoUpgrade: true/);
  assert.match(overview, /<Confirm[\s\S]*title="运行进化"/);
  assert.match(ruleActions, /<Confirm\s+title=\{advanced \? "整体恢复到指定版本" : "撤销一次发布"\}/);
  assert.match(ruleActions, /value=\{accepted\}/);
  assert.match(ruleSettings, /<Confirm[^>]*title="确认更换规则来源"/);
  assert.match(ruleSettings, /<Confirm[^>]*title="确认更换规则来源"[\s\S]*?save\.mutate\(\{ source, confirmation: preview\.confirmation \}\)/);
  assert.match(syncRoles, /<Confirm[^>]*title="转为只订阅"/);
  assert.match(syncRoles, /preview\?\.data\.choices\.includes\(roleChoice\)[\s\S]*change: preview\.change, accepted: \{ roleChoice, confirmation: preview\.data\.confirmation \}/);
  assert.match(ruleCredentials, /经 Paseo 中继或 VPN 连接时传输是加密的；未加密的直连局域网请勿在此录入令牌，可改在本机终端配置或使用 SSH/);
  assert.match(ruleCredentials, /<InputRow label="访问令牌" secure /);
  assert.doesNotMatch([controls, core, overview, ruleActions].join("\n"), /<InputRow label="仓库地址"/);
  assert.match(settings, /让对话中的 AI 使用进化工具/);

  // Scheduled tasks: each stage owns its times; the shared switch and timezone live in maintenance.
  const stageBody = (name: string) => new RegExp(`export function ${name}\\([\\s\\S]*?\\n}\\n`).exec(settings)?.[0] ?? "";
  const assertOrder = (source: string, markers: string[]) => {
    let previous = -1;
    for (const marker of markers) {
      const index = source.indexOf(marker);
      assert.ok(index > previous, marker + " must occur in order");
      previous = index;
    }
  };
  const generation = stageBody("GenerationTab");
  // Generation flow first (what to collect, who analyzes, when, how results apply, whether to share), then projects and results.
  assertOrder(generation, ['role="evolve"', "<CollectSection", "<ModelSection", "<EvolveScheduleSection", "<PublishSection",
    'role="push"', "<Projects", "<ReportsSection", "<RecentRuns"]);
  assert.match(generation, /config && generationEnabled && <>[\s\S]*?<PublishSection[^>]*\/>\s*<\/>}/);
  assert.match(generation, /!generationEnabled && <SettingsRow label="生成已关闭，不会扫描会话或生成规则"/);
  assert.match(generation, /\n    <Projects[\s\S]*?generationDisabled=\{roles\.model\?\.evolve\.enabled === false\}/);
  assert.match(generation, /\{roles\.model\?\.evolve\.enabled && <SyncRoleControl role="push"/);
  // 仓库访问 in the repository box already checks push permission while push is on; no second check here.
  assert.doesNotMatch(generation + syncRoles, /PushPermissionCheck|evolverPushCheckRpc/);
  assert.doesNotMatch(generation, /"scheduler"/);
  const subscription = stageBody("SubscriptionTab");
  assertOrder(subscription, ['role="pull"', "<SubscriptionSettings", "<RuleActions", "<DeploySection", "<RecentRuns"]);
  assert.match(subscription, /config && model\?\.pull\.enabled && <SubscriptionSettings/);
  assert.doesNotMatch(subscription, /<RuleSettingsSection\b|<UpdateScheduleSection\b/);
  const maintenance = stageBody("MaintenanceTab");
  // Paths belong to the core: they sit in the 核心 card, and scheduler runs are listed with the scheduler.
  assertOrder(maintenance, ["<CoreWithPaths", "<RuleSettingsSection", "<SchedulerSection", 'title="对话 AI 工具"', "<RecentRuns"]);
  assert.match(settings, /const maintenanceRunCommands = \["scheduler"\] as const;/);
  assert.match(settings, /function CoreWithPaths[\s\S]*?<CoreSection[\s\S]*?trailing=\{<SaveButton[\s\S]*?title="自定义路径"[\s\S]*?<\/CoreSection>/);
  assert.doesNotMatch(settings, /PathsSection/);
  assert.doesNotMatch(controls, /自动升级来源/);
  assert.match(controls, /<SettingsSection title="核心" trailing=\{trailing\}>[\s\S]*?label="位置"[^\n]*\n\s*\{children\}/);
  assert.doesNotMatch(maintenance + ruleSettings, /<SyncRoleControl\b|<SubscriptionSettings\b/);
  assert.match(ruleSettings, /title="规则仓库"[\s\S]*?<SettingsCard>[\s\S]*?label="仓库地址"[\s\S]*?label="仓库分支"[\s\S]*?<RepositoryCredentials[\s\S]*?<\/SettingsCard>/);
  assert.doesNotMatch(ruleCredentials, /<SettingsSection\b|<SettingsCard\b/);
  assert.match(ruleCredentials, /managedSsh \? <SshCredentials[\s\S]*?\/> : <>[\s\S]*?<ActionRow label="仓库访问"/);
  assert.match(ruleCredentials, /const secret = token\.current;[\s\S]*?close\(\);[\s\S]*?await write\(\{ source, username: username\.trim\(\), token: secret \}\)/);
  assert.doesNotMatch(ruleCredentials, /useAction\(write\b/);
  assert.match(syncRoles, /const plan = planSyncSwitch[\s\S]*?plan.kind === "save"\) submit[\s\S]*?plan.kind === "choose-generation"\) setGeneration/);
  assert.match(syncRoles, /value=\{model\[role\]\.enabled\}/);
  assert.match(syncRoles, /const saved = result\.config;[\s\S]*?cache\.setQueryData/);
  assert.match(syncRoles, /legacy && repository && <ActionRow[^>]*actionLabel="开启推送"/);
  // A missing repository is explained in the switch hint; no jump button to 核心与维护.
  assert.match(syncRoles, /missing && repositoryHint/);
  assert.doesNotMatch(syncRoles, /前往核心|openMaintenance/);
  assert.doesNotMatch(syncRoles, /<SaveButton\b|checkOnOpen|syncCron/);
  assert.match(schedule, /scheduleSection\("自动进化时间", evolveFields\)/);
  assert.match(ruleActions, /label="同步频率"/);
  assert.match(ruleActions, /syncCron: cron\.trim\(\)/);
  assert.match(/const timezoneFields[\s\S]*?\];/.exec(schedule)?.[0] ?? "", /key: "timezone"/);
  const schedulerForm = /function SchedulerForm\([\s\S]*?\n}\n/.exec(schedule)?.[0] ?? "";
  assert.match(schedulerForm, /action: "uninstall"/);
  assert.equal(schedule.match(/action: "uninstall"/g)?.length, 1, "only the maintenance switch pauses scheduled tasks");
  // Saving cannot wake stopped tasks or create missing ones.
  assert.match(schedule, /save: \(\) => saveConfig\.mutate\(\{ patch: \{ schedule: trimmed \} \}\)/);
  assert.match(ruleActions, /label="打开软件时同步"/);
  // Version and sync times live in 概览 only; the undo section holds just the undo actions.
  assert.match(ruleActions, /title="撤销与恢复"/);
  assert.doesNotMatch(ruleActions, /label="(本机版本|上次远端检查|上次拉取|上次完整部署)"/);
  // Core records lastPulledAt only when a pull brings new content, so the label says exactly that.
  assert.match(overview, /label="上次收到新规则" hint=\{status\?\.lastPulledAt \? formatTime\(status\.lastPulledAt\) : "暂无"\}/);
  assert.doesNotMatch(overview, /本机规则状态|检查更新/);
  // One name per concept across the UI.
  for (const source of [overview, ruleActions, schedule, core, projects, syncRoles]) {
    assert.doesNotMatch(source, /检查更新|审核/);
  }
  // Run titles show Chinese action names, per command.
  assert.match(schedule, /scheduler: \{ install: "启用", uninstall: "暂停", "refresh-existing": "刷新已有任务" \}/);
  assert.match(schedule, /actionLabels\[entry\.command\]\?\.\[entry\.action\] \?\? entry\.action/);
  assert.match(ruleActions, /config\.pack\.syncTtlHours/);
  assert.match(ruleActions, /label="立即同步"[\s\S]*?sync\.mutate\(\{\}\)/);
  assert.match(core, /targets\.includes\("claude"\) && <SelectRow<ClaudeMode> label="Claude Code 写入位置"/);
});

test("getEvolverLogs merges multiple stage commands without sync drowning evolve entries", async (t) => {
  const opts = await makeCliFixture(t, "");
  const logTrace = path.join(opts.evolverHome, "trace.log");
  await writeFile(opts.cliPath, `
    import fs from "node:fs";
    const cmdFlag = process.argv.slice(2).find((a) => a.startsWith("--command="))?.slice(10) ?? "all";
    fs.appendFileSync(${JSON.stringify(logTrace)}, cmdFlag + "\\n");
    const byCmd = {
      collect: [{ id: "1", startedAt: "2026-12-02T01:00:00Z", finishedAt: "2026-12-02T01:00:01Z", durationMs: 1000, command: "collect", trigger: "scheduler", status: "ok", summary: "c1" }],
      evolve: [
        { id: "2", startedAt: "2026-12-02T03:00:00Z", finishedAt: "2026-12-02T03:01:00Z", durationMs: 60000, command: "evolve", trigger: "scheduler", status: "ok", summary: "e1" },
        { id: "3", startedAt: "2026-12-01T03:00:00Z", finishedAt: "2026-12-01T03:01:00Z", durationMs: 60000, command: "evolve", trigger: "paseo", status: "ok", summary: "e2" },
      ],
      review: [{ id: "4", startedAt: "2026-12-02T02:00:00Z", finishedAt: "2026-12-02T02:00:05Z", durationMs: 5000, command: "review", trigger: "paseo", status: "ok", summary: "r1" }],
      sync: [{ id: "5", startedAt: "2026-12-02T04:00:00Z", finishedAt: "2026-12-02T04:00:01Z", durationMs: 500, command: "sync", trigger: "hook", status: "skipped", summary: "s1" }],
    };
    const entries = byCmd[cmdFlag] ?? [];
    console.log(JSON.stringify({ ok: true, logFile: "/tmp/runs.jsonl", total: entries.length + (cmdFlag === "evolve" ? 5 : 0), entries }));
  `);
  const stage = await getEvolverLogs({ commands: ["collect", "evolve", "review"], limit: 3 }, opts);
  assert.equal(stage.ok, true, stage.error ?? undefined);
  assert.equal(stage.total, 9);
  assert.deepEqual(stage.entries.map((entry) => entry.id), ["2", "4", "1"]);
  const traced = (await readFile(logTrace, "utf8")).trim().split("\n").sort();
  assert.deepEqual(traced, ["collect", "evolve", "review"]);
  const mismatched = await getEvolverLogs({ command: "sync", commands: ["collect", "evolve"] }, opts);
  assert.equal(mismatched.ok, true);
  assert.deepEqual(mismatched.entries, []);
});

test("runEvolverRollback surfaces incomplete targets in summary", async (t) => {
  const opts = await makeCliFixture(t,
    'console.log(JSON.stringify({ rollback: { restoredFromTag: "v1.2.3", newVersion: "1.2.5" }, ' +
    'synced: { skipped: false, incompleteTargets: ["shared-agents", "claude"] } }));');
  const res = await runEvolverRollback({ toTag: "v1.2.3", reason: "fixture partial" }, opts);
  assert.equal(res.ok, true);
  assert.equal(res.rolledBackTo, "v1.2.3");
  assert.match(res.summary, /部分目标未完全同步：shared-agents, claude/);
});

test("Task B report RPC lists metadata, opens the exact report, and prevents path traversal", async (t) => {
  const { evolverReportsRpc } = await import("../shared/reports.ts");
  const { advanceReportState, manageEvolverReports, readReportState } = await import("../server/reports.ts");
  const sample = { id: "2026-12-03-121212-013-daily", createdAt: "2026-12-03T12:12:12.013Z", mode: "daily",
    scope: "global", trigger: "paseo", outcome: "review_pending", headline: "有新版本待审批",
    autoHandling: "现有规则照常生效。", needsAction: "有 1 个版本等你审批。", version: "1.0.0", important: true };
  const opts = await makeCliFixture(t, `
    const args = process.argv.slice(2);
    if (args[0] !== "report" || !args.includes("--json")) process.exit(2);
    const sample = ${JSON.stringify(sample)};
    if (args.includes("--list") && (args.length === 3 || args.includes("--limit=1"))) console.log(JSON.stringify([sample]));
    else if (args.includes("--id=" + sample.id)) console.log(JSON.stringify({report: sample, markdown: "# 中文报告"}));
    else process.exit(3);
  `);
  await writeFile(path.join(opts.evolverHome, "package.json"), JSON.stringify({ version: "0.10.0" }));
  const directory = path.join(opts.evolverHome, "private", "reports");
  for (const exists of [false, true]) {
    if (exists) await mkdir(directory, { recursive: true });
    assert.deepEqual(await manageEvolverReports({ action: "list", limit: 1 }, opts), {
      ok: true, action: "list", reports: [], lastSeenReportId: null,
    });
  }
  await writeFile(path.join(directory, sample.id + ".json"), "{}");
  for (const id of ["..\\\\config", "../config", "2026-02-30-120000-daily", "2026-12-03-999999-daily"]) {
    assert.equal(evolverReportsRpc.input.safeParse({ action: "read", id }).success, false);
    assert.equal((await manageEvolverReports({ action: "read", id }, opts)).ok, false);
  }
  assert.equal(evolverReportsRpc.input.safeParse({ action: "list", limit: 0 }).success, false);
  const list = await manageEvolverReports({ action: "list", limit: 1 }, opts);
  const read = await manageEvolverReports({ action: "read", id: sample.id }, opts);
  assert.deepEqual(list, { ok: true, action: "list", reports: [sample], lastSeenReportId: null });
  assert.deepEqual(read, { ok: true, action: "read", report: sample, markdown: "# 中文报告" });
  const failure = { ok: false, error: "无法读取进化报告" };
  for (const result of [list, read, failure]) assert.deepEqual(evolverReportsRpc.output.parse(result), result);
  assert.equal(evolverReportsRpc.output.safeParse({ ok: true, action: "read", report: sample }).success, false);
  assert.equal(evolverReportsRpc.output.safeParse({ ok: true, action: "unknown" }).success, false);
  assert.equal(evolverReportsRpc.output.safeParse({ ok: false, error: 123 }).success, false);
  const newer = "2026-12-03-121212-014-daily";
  advanceReportState(opts, { lastNotifiedReportId: newer }, null);
  advanceReportState(opts, { lastSeenReportId: "2026-12-03-121212-daily" }, null);
  assert.deepEqual(readReportState(opts), { lastSeenReportId: sample.id, lastNotifiedReportId: newer });
});

test("all exported RPC schemas inspect empty input and output without lazy parse exceptions", async () => {
  const modules = await Promise.all([import("../shared/contracts.ts"), import("../shared/reports.ts")]);
  let count = 0;
  for (const module of modules) {
    for (const exported of Object.values(module)) {
      if (!exported || typeof exported !== "object" || !("input" in exported) || !("output" in exported)) continue;
      const rpc = exported as { name: string; input: { safeParse(input: unknown): unknown }; output: { safeParse(input: unknown): unknown } };
      count++;
      assert.doesNotThrow(() => rpc.input.safeParse({}), rpc.name + " input schema");
      assert.doesNotThrow(() => rpc.output.safeParse({}), rpc.name + " output schema");
    }
  }
  assert.equal(count, 20);
});

test("Task B polls without historical alerts, filters and groups outcomes, and preserves the cursor on rate limit", async () => {
  const { pollReportNotifications } = await import("../server/report-notifications.ts");
  type Meta = import("../shared/reports.ts").ReportMetadata;
  type State = import("../shared/reports.ts").ReportState;
  type Deps = import("../server/report-notifications.ts").ReportNotificationDeps;
  const fixture = (offset: string, outcome: Meta["outcome"]): Meta => ({
    id: "2026-12-03-121212-" + offset + "-daily", createdAt: "2026-12-03T12:12:12." + offset + "Z",
    mode: "daily", scope: "global", trigger: "paseo", outcome, headline: "进化结果",
    autoHandling: "现有规则照常生效。", needsAction: outcome === "review_pending" ? "有 1 个版本等你审批。" : null,
    version: null, important: outcome !== "no_change",
  });
  const historical = fixture("001", "failed");
  const quiet = fixture("002", "no_change");
  const pending = fixture("003", "review_pending");
  const published = fixture("004", "published");
  let reports = [historical];
  let state: State | null = null;
  let next: Awaited<ReturnType<Deps["send"]>> = { status: "sent", notificationId: "fixture" };
  const calls: Array<Parameters<Deps["send"]>[0]> = [];
  const deps: Deps = {
    policy: "important", hostname: "fixture-host", list: async () => reports, readState: () => state,
    advance: (patch, initial) => { state = { ...(state ?? { lastSeenReportId: null, lastNotifiedReportId: initial }), ...patch }; },
    send: async (input) => { calls.push(input); return next; },
  };
  const cursor = () => state?.lastNotifiedReportId;
  await pollReportNotifications(deps);
  assert.equal(calls.length, 0);
  assert.equal(cursor(), historical.id);
  reports = [quiet, historical];
  await pollReportNotifications(deps);
  assert.equal(calls.length, 0);
  assert.equal(cursor(), quiet.id);
  reports = [pending, quiet, published, historical];
  next = { status: "rate_limited" };
  await pollReportNotifications(deps);
  assert.equal(cursor(), quiet.id);
  assert.deepEqual(calls, [{
    title: "【fixture-host】新的进化报告", body: "过去 2 次进化：1 次发布新版本、1 次待审批。\n进化结果。现有规则照常生效。\n进化结果。现有规则照常生效。有 1 个版本等你审批。",
    key: published.id, data: { reportId: published.id, host: "fixture-host" },
  }]);
  next = { status: "deduplicated" };
  await pollReportNotifications(deps);
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(cursor(), published.id);
  const off = fixture("005", "failed");
  reports = [off];
  await pollReportNotifications({ ...deps, policy: "off" });
  assert.equal(calls.length, 2);
  assert.equal(cursor(), off.id);
  const all = fixture("006", "no_change");
  reports = [all];
  await pollReportNotifications({ ...deps, policy: "all" });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2]?.data, { reportId: all.id, host: "fixture-host" });
  assert.ok(Buffer.byteLength(JSON.stringify(calls[2]?.data), "utf8") < 1024);
  const failure = { ...fixture("007", "failed"), headline: "进化失败：执行器未能完成进化",
    autoHandling: "现有规则照常生效；下次定时进化会自动重试。" };
  reports = [failure];
  await pollReportNotifications(deps);
  assert.equal(calls.length, 4);
  assert.equal(calls[3]?.body, "进化失败：执行器未能完成进化。现有规则照常生效；下次定时进化会自动重试。");
  assert.doesNotMatch(calls[3]!.body, /重试$|修正后|请.*重试|在 Paseo 重试/);
});

test("Task B reports watch directories, gate CLI calls and stop from a disposed check", async (t) => {
  const { startReportWatching } = await import("../server/report-notifications.ts");
  const { newestReportFileId } = await import("../server/reports.ts");
  const root = await mkdtemp(path.join(os.tmpdir(), "evolver-watch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "reports");
  const id = "2026-12-03-121212-013-daily";
  const state = { lastSeenReportId: null, lastNotifiedReportId: id };
  const watchers: { directory: string; event(name: string): void; error(e: Error): void; closed: boolean }[] = [];
  const timers: { callback(): void; ms: number; cancelled: boolean }[] = [];
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  let calls = 0;
  let listCalls = 0;
  let release!: (result: []) => void;
  const list = new Promise<[]>((resolve) => { release = resolve; });
  const handle = startReportWatching(async () => ({
    directory,
    notifications: {
      policy: "all", list: () => { listCalls++; return list; }, readState: () => state,
      advance: () => { calls++; }, send: async () => { calls++; return { status: "deduplicated" }; },
    },
  }), {
    watch: (dir, event, error) => {
      const entry = { directory: dir, event, error, closed: false };
      watchers.push(entry);
      return () => { entry.closed = true; };
    },
    after: (callback, ms) => {
      const entry = { callback, ms, cancelled: false };
      timers.push(entry);
      return () => { entry.cancelled = true; };
    },
    error: () => {},
  });
  await tick();
  assert.equal(listCalls, 0);
  assert.equal(watchers[0]?.directory, root);
  await mkdir(directory);
  await writeFile(path.join(directory, id + ".json"), "{}");
  await writeFile(path.join(directory, "invalid.json"), "{}");
  assert.equal(newestReportFileId(directory), id);
  watchers[0]!.event("reports");
  assert.equal(timers[0]?.ms, 2_000);
  timers[0]!.callback();
  await tick();
  assert.equal(listCalls, 0);
  assert.equal(watchers[0]?.closed, true);
  assert.equal(watchers[1]?.directory, directory);
  await writeFile(path.join(directory, "2026-12-03-121212-014-daily.json"), "{}");
  handle.check();
  await tick();
  assert.equal(listCalls, 1);
  watchers[1]!.error(new Error("watch failed"));
  assert.equal(watchers[1]?.closed, true);
  assert.ok(timers[1]);
  handle.dispose();
  release([]);
  timers[1]!.callback();
  handle.check();
  await tick();
  assert.equal(listCalls, 1);
  assert.equal(calls, 0);
  assert.equal(timers[1]?.cancelled, true);
  assert.equal(watchers.length, 2);
  assert.doesNotMatch(await readFile(path.join(pluginRoot, "server", "report-notifications.ts"), "utf8"), /\bsetInterval\b/);
});

test("automatic core upgrade uses a matching sibling or the plugin tag only for an older owned core", async () => {
  const { planCoreAutoUpgrade } = await import("../server/core-lifecycle.ts");
  const ready = { cliFound: true, managed: true, installed: "0.10.0", sourceFound: true, sourceVersion: pluginVersion, target: pluginVersion };
  assert.deepEqual(planCoreAutoUpgrade(ready), { upgrade: true, source: "sibling" });
  assert.deepEqual(planCoreAutoUpgrade({ ...ready, sourceFound: false, sourceVersion: null }),
    { upgrade: true, source: "tag" });
  assert.deepEqual(planCoreAutoUpgrade({ ...ready, sourceVersion: "0.10.0" }),
    { upgrade: true, source: "tag" });
  for (const [patch, reason] of [
    [{ cliFound: false }, "not-installed"], [{ managed: false }, "unmanaged"], [{ installed: null }, "unknown-version"],
    [{ installed: "unknown" }, "unknown-version"], [{ installed: pluginVersion }, "current"],
    [{ installed: "99.0.0" }, "newer"],
  ] as const) {
    assert.deepEqual(planCoreAutoUpgrade({ ...ready, ...patch }), { upgrade: false, reason });
  }
});

async function taggedCoreFixture(t: TestContext) {
  const f = await lifecycleFixture(t);
  const core = path.join(f.opts.evolverHome, "core");
  const cli = path.join(core, "dist", "cli.js");
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(cli, "throw new Error('the old CLI must not run');");
  await writeFile(path.join(core, "package.json"), JSON.stringify({ version: "0.10.0" }));
  await writeFile(path.join(core, "install-meta.json"), JSON.stringify({
    schemaVersion: 1, installId: "owned-fixture", cliEntryPath: cli, coreDir: core,
  }));
  return { ...f, core, cli };
}

async function taggedInstaller(source: string, core: string, cli: string, automated: boolean) {
  await fakeInstaller(source, [
    "import assert from 'node:assert/strict';",
    "const args = process.argv.slice(2);",
    ...(automated ? [
      "assert.equal(args[args.indexOf('--upgrade-version') + 1], " + JSON.stringify(pluginVersion) + ");",
      "assert.equal(args[args.indexOf('--upgrade-install-id') + 1], 'owned-fixture');",
      "assert.ok(!args.includes('--no-scheduler'));",
      "const fs = await import('node:fs');",
      "fs.writeFileSync(" + JSON.stringify(path.join(core, "package.json")) + ", " +
        JSON.stringify(JSON.stringify({ version: pluginVersion })) + ");",
    ] : []),
    "console.log(" + JSON.stringify(JSON.stringify({
      ok: true, packageVersion: pluginVersion, cliEntryPath: cli, coreDir: core, doctor: { ok: true, checks: [] },
    })) + ");",
  ].join("\n"));
  await writeFile(path.join(source, "package.json"), JSON.stringify({ version: pluginVersion }));
}

async function fakeTaggedCheckout(source: string, core: string, cli: string) {
  await taggedInstaller(source, core, cli, true);
  await mkdir(path.join(source, ".git"), { recursive: true });
  await writeFile(path.join(source, ".git", "HEAD"), "a".repeat(40) + "\n");
}

test("automatic upgrade pins the official tag without sourceModuleDirs even beside a matching checkout", async (t) => {
  const f = await taggedCoreFixture(t);
  const { autoUpgradeManagedCore } = await standaloneLifecycle(f.root);
  const adjacentRan = path.join(f.root, "adjacent installer ran");
  await fakeInstaller(f.root,
    "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(adjacentRan) + ", 'ran');");
  await mkdir(path.join(f.root, "src"));
  await writeFile(path.join(f.root, "src", "cli.ts"), "");
  await mkdir(path.join(f.root, "assets", "starter-pack"), { recursive: true });
  await writeFile(path.join(f.root, "assets", "starter-pack", "CORE.md"), "");
  await writeFile(path.join(f.root, "package.json"), JSON.stringify({ version: pluginVersion }));
  const all: string[][] = [];
  const states: string[] = [];
  const result = await autoUpgradeManagedCore({
    ...f.opts,
    runSourceGit: async (args) => { all.push(args); await fakeTaggedCheckout(args.at(-1)!, f.core, f.cli); },
  }, (state) => { states.push(state.state); });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.installedVersion, pluginVersion);
  assert.deepEqual(states, ["running", "succeeded"]);
  assert.equal(all.length, 1);
  assert.deepEqual(all[0]!.slice(0, -1), ["clone", "--depth", "1", "--branch", "v" + pluginVersion, "--",
    "https://github.com/mshuyan-paseo/agent-evolver.git"]);
  assert.equal(fs.existsSync(adjacentRan), false);
  assert.equal(fs.existsSync(path.dirname(all[0]!.at(-1)!)), false);
});

test("a tagged auto upgrade reports sanitized TLS errors, cleans both checkouts and retries only once", async (t) => {
  const f = await taggedCoreFixture(t);
  const { autoUpgradeManagedCore } = await standaloneLifecycle(f.root);
  const all: string[][] = [];
  const states: { state: string; reason?: string; error?: string }[] = [];
  const opts = {
    ...f.opts,
    runSourceGit: async (args: string[]) => {
      all.push(args);
      const destination = args.at(-1)!;
      if (all.length === 1) {
        await mkdir(destination, { recursive: true });
        await writeFile(path.join(destination, "partial"), "partial clone");
        throw new Error("fatal: unable to access 'https://hidden-user:hidden-secret@example.test/private?token=hidden-query': " +
          "SSL certificate problem: unable to get local issuer certificate (" + destination + ")");
      }
      await fakeTaggedCheckout(destination, f.core, f.cli);
    },
  };
  const failed = await autoUpgradeManagedCore(opts, (state) => { states.push(state); });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /无法获取核心 v[\d.]+ 源码.*SSL certificate problem: unable to get local issuer certificate/s);
  assert.doesNotMatch(failed.error ?? "", /hidden|evolver-plugin-source-/);
  assert.equal(states[1]?.error, failed.error);
  assert.equal(all.length, 1, "automatic upgrade must not fall back to the default branch");
  assert.equal(fs.existsSync(path.dirname(all[0]!.at(-1)!)), false);
  assert.equal(JSON.parse(await readFile(path.join(f.core, "package.json"), "utf8")).version, "0.10.0");

  const retried = await autoUpgradeManagedCore(opts, (state) => { states.push(state); });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.installedVersion, pluginVersion);
  assert.equal(fs.existsSync(path.dirname(all[1]!.at(-1)!)), false);
  assert.equal(JSON.parse(await readFile(path.join(f.core, "package.json"), "utf8")).version, pluginVersion);

  await autoUpgradeManagedCore(opts, (state) => { states.push(state); });
  assert.equal(states.at(-1)?.reason, "current");
  assert.deepEqual(states.map((state) => state.state), ["running", "failed", "running", "succeeded", "skipped"]);
  assert.deepEqual(all.map((args) => args[4]), ["v" + pluginVersion, "v" + pluginVersion]);
});

test("automatic upgrade reports missing tags and accepts the exact tag, never a same-name branch, from a local bare origin", async (t) => {
  const f = await taggedCoreFixture(t);
  const { autoUpgradeManagedCore } = await standaloneLifecycle(f.root);
  const fixture = path.join(f.root, "fixture checkout");
  const origin = path.join(f.root, "fixture origin.git");
  await taggedInstaller(fixture, f.core, f.cli, true);
  writeGitFixtureHead(fixture, "scripts/install.mjs", "package.json");
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: fixture, encoding: "utf8", windowsHide: true, timeout: 10_000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  };
  git("clone", "--bare", ".", origin);
  patchEnvironment(t, {
    GIT_CONFIG_COUNT: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_KEY_0: "url." + pathToFileURL(origin).href + ".insteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/mshuyan-paseo/agent-evolver.git",
  });
  const failed = await autoUpgradeManagedCore(f.opts, () => {});
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /Remote branch v[\d.]+ not found in upstream origin/i);
  assert.doesNotMatch(failed.error ?? "", /evolver-plugin-source-|fixture origin/);

  const branch = "refs/heads/v" + pluginVersion;
  git("--git-dir", origin, "update-ref", branch, "HEAD");
  const notTag = await autoUpgradeManagedCore(f.opts, () => {});
  assert.equal(notTag.ok, false);
  assert.match(notTag.error ?? "", /未检出为发布标签/);
  assert.equal(JSON.parse(await readFile(path.join(f.core, "package.json"), "utf8")).version, "0.10.0");

  git("--git-dir", origin, "update-ref", "-d", branch);
  git("--git-dir", origin, "update-ref", "refs/tags/v" + pluginVersion, "HEAD");
  const result = await autoUpgradeManagedCore(f.opts, () => {});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.installedVersion, pluginVersion);
});

test("manual installation only falls back after Git confirms the release tag is absent", async (t) => {
  const f = await taggedCoreFixture(t);
  for (const probeExit of [2, 128]) {
    const all: string[][] = [];
    const result = await installOrUpdateCore({ installScheduler: false }, {
      ...f.opts, sourceModuleDirs: [],
      runSourceGit: async (args) => {
        all.push(args);
        if (args[0] === "ls-remote") throw Object.assign(new Error("fixture"), { exitCode: probeExit });
        if (args.includes("--branch")) throw Object.assign(new Error("fixture"), { exitCode: 128 });
        await taggedInstaller(args.at(-1)!, f.core, f.cli, false);
      },
    });
    assert.equal(result.ok, probeExit === 2, JSON.stringify(result));
    assert.deepEqual(all[0]?.slice(0, 5), ["clone", "--depth", "1", "--branch", "v" + pluginVersion]);
    assert.deepEqual(all[1], ["ls-remote", "--exit-code", "--refs", "--", "https://github.com/mshuyan-paseo/agent-evolver.git",
      "refs/tags/v" + pluginVersion]);
    if (probeExit === 2) assert.deepEqual(all[2]?.slice(0, -1), ["clone", "--depth", "1", "--", "https://github.com/mshuyan-paseo/agent-evolver.git"]);
    else assert.equal(all.length, 2, "network failures must not use the default branch");
    assert.equal(fs.existsSync(path.dirname(all[0]!.at(-1)!)), false);
  }
});

test("automatically upgrades an isolated managed core without reinitializing schedule or pack", { timeout: 180_000 }, async (t) => {
  const { autoUpgradeManagedCore } = await import("../server/core-lifecycle.ts");
  const f = await lifecycleFixture(t);
  const first = await installOrUpdateCore({ installScheduler: false }, f.sourceOpts);
  assert.equal(first.ok, true, JSON.stringify(first));
  const pkgFile = path.join(first.coreDir!, "package.json");
  const metaFile = path.join(first.coreDir!, "install-meta.json");
  const runtimeFile = path.join(f.privateDir, "runtime.json");
  for (const [file, key] of [[pkgFile, "version"], [metaFile, "packageVersion"], [runtimeFile, "packageVersion"]]) {
    const manifest = JSON.parse(await readFile(file!, "utf8"));
    await writeFile(file!, JSON.stringify({ ...manifest, [key!]: "0.10.0" }));
  }
  const config = JSON.parse(await readFile(f.config, "utf8"));
  config.schedule.dailyEvolveCron = "17 4 * * *";
  await writeFile(f.config, JSON.stringify(config, null, 4) + "\n\n");
  const keep = path.join(f.pack, "keep.txt");
  await writeFile(keep, "keep existing pack");
  const configBefore = await readFile(f.config);
  const states: string[] = [];
  const opts = { ...f.sourceOpts, signal: new AbortController().signal };
  const skipped = await autoUpgradeManagedCore({ ...opts, cliPath: path.resolve(pluginRoot, "..", "package.json") },
    (state) => { states.push(state.reason ?? state.state); });
  assert.equal(skipped.ok, false);
  assert.deepEqual(states, ["unmanaged"]);
  const result = await autoUpgradeManagedCore(opts, (state) => { states.push(state.state); });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(states, ["unmanaged", "running", "succeeded"]);
  assert.equal(result.installedVersion, pluginVersion);
  assert.equal(result.scheduler, "未发现已有定时任务");
  assert.deepEqual(await readFile(f.config), configBefore);
  assert.equal(await readFile(keep, "utf8"), "keep existing pack");
  assert.equal((await getEvolverStatus(f.opts)).coreVersion, pluginVersion);
});

test("reports require core 0.10.0 and do not spawn on an unsupported CLI", async (t) => {
  const { supportsReports } = await import("../shared/version.ts");
  const { manageEvolverReports, REPORTS_UNAVAILABLE } = await import("../server/reports.ts");
  assert.equal(supportsReports("0.9.9"), false);
  assert.equal(supportsReports("0.10.0-rc.1"), false);
  assert.equal(supportsReports("0.10.0"), true);
  assert.equal(supportsReports(pluginVersion), true);
  assert.equal(supportsReports(null), false);
  const opts = await makeCliFixture(t, "throw new Error('must not run');");
  await writeFile(path.join(opts.evolverHome, "package.json"), JSON.stringify({ version: "0.9.0" }));
  assert.deepEqual(await manageEvolverReports({ action: "list" }, opts), { ok: false, error: REPORTS_UNAVAILABLE });
});

test("cron next handles steps, lists, DOM/DOW OR, time zones and DST", async () => {
  const { createCronSchedule } = await import("../server/cron-next.ts");
  const check = (cron: string, zone: string, after: string, expected: string) =>
    assert.equal(new Date(createCronSchedule(cron, zone)(Date.parse(after))!).toISOString(), expected);
  check("0,15,45 1-5/2 * * *", "UTC", "2026-01-09T01:15:00Z", "2026-01-09T01:45:00.000Z");
  check("*/20 1-5/2 * * *", "UTC", "2026-01-09T01:41:00Z", "2026-01-09T03:00:00.000Z");
  check("0 0 10 * mon", "UTC", "2026-01-09T00:00:00Z", "2026-01-10T00:00:00.000Z");
  check("0 0 10 * mon", "UTC", "2026-01-10T00:00:00Z", "2026-01-12T00:00:00.000Z");
  check("0 3 * * *", "Asia/Shanghai", "2026-01-09T17:00:00Z", "2026-01-09T19:00:00.000Z");
  check("30 2 * * *", "America/New_York", "2026-03-07T15:00:00Z", "2026-03-09T06:30:00.000Z");
  check("30 1 * * *", "America/New_York", "2026-11-01T04:00:00Z", "2026-11-01T05:30:00.000Z");
  check("30 1 * * *", "America/New_York", "2026-11-01T05:30:00Z", "2026-11-01T06:30:00.000Z");
  assert.throws(() => createCronSchedule("0 0 * *", "UTC"), /5 段/);
  assert.throws(() => createCronSchedule("*/0 * * * *", "UTC"), /无效/);
  assert.throws(() => createCronSchedule("* * * * *", "not-a-zone"), /时区/);
});

function testFallbackClock(start: string) {
  let now = Date.parse(start);
  let timer: { fn(): void; delay: number } | undefined;
  return {
    now: () => now,
    get timer() { return timer; },
    currentCallback: () => timer?.fn,
    after(fn: () => void, delay: number) {
      assert.equal(timer, undefined, "only one armed timer");
      const current = timer = { fn, delay };
      return () => { if (timer === current) timer = undefined; };
    },
    async wake(at: number) {
      const current = timer;
      assert.ok(current);
      timer = undefined;
      now = at;
      current.fn();
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

test("fallback records runs, rechecks OS availability, and disposes its single timer", async () => {
  const { createFallbackScheduler } = await import("../server/fallback-scheduler.ts");
  const clock = testFallbackClock("2026-01-01T00:00:10Z");
  const schedule = { timezone: "UTC", syncCron: "* * * * *", dailyEvolveCron: "0 3 * * *", weeklyEvolveCron: "0 4 * * 0" };
  let available = false;
  let installed = false;
  const ran: string[] = [];
  const fallback = createFallbackScheduler(async () => ({ enabled: true, available, installed, schedule,
    run: async (task) => { ran.push(task); return { ok: true, message: "done" }; },
  }), clock);
  await fallback.refresh();
  assert.equal(clock.timer?.delay, 50_000);
  assert.deepEqual(fallback.status().jobs.map((job) => job.nextAt), [
    "2026-01-01T00:01:00.000Z", "2026-01-01T03:00:00.000Z", "2026-01-04T04:00:00.000Z",
  ]);
  await clock.wake(Date.parse("2026-01-01T00:01:00Z"));
  assert.deepEqual(ran, ["sync"]);
  assert.deepEqual(fallback.status().jobs[0]?.last, { at: "2026-01-01T00:01:00.000Z", ok: true, message: "done" });
  available = installed = true;
  await clock.wake(Date.parse("2026-01-01T00:02:00Z"));
  assert.deepEqual(ran, ["sync"]);
  assert.equal(fallback.status().active, false);
  assert.match(fallback.status().reason ?? "", /系统定时任务.*兜底已停用/);
  assert.equal(clock.timer, undefined);
  available = installed = false;
  await fallback.refresh();
  const obsolete = clock.currentCallback();
  assert.ok(obsolete);
  fallback.dispose();
  assert.equal(clock.timer, undefined);
  obsolete();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(ran, ["sync"]);
  assert.doesNotMatch(await readFile(path.join(pluginRoot, "server", "fallback-scheduler.ts"), "utf8"), /\bsetInterval\b/);
});

test("fallback splits long timers without probing again and does not catch up missed minutes", async () => {
  const { createFallbackScheduler } = await import("../server/fallback-scheduler.ts");
  const start = Date.parse("2026-01-01T00:00:10Z");
  const clock = testFallbackClock(new Date(start).toISOString());
  const schedule = { timezone: "UTC", syncCron: "0 0 1 12 *", dailyEvolveCron: "0 3 1 12 *", weeklyEvolveCron: "0 4 1 12 *" };
  let reads = 0;
  let runs = 0;
  const scheduler = createFallbackScheduler(async () => {
    reads++;
    return { enabled: true, available: false, schedule, run: async () => { runs++; return { ok: true, message: "done" }; } };
  }, clock);
  await scheduler.refresh();
  assert.equal(clock.timer?.delay, 2_147_483_647);
  await clock.wake(start + 2_147_483_647);
  assert.equal(reads, 1);
  assert.equal(clock.timer?.delay, 2_147_483_647);
  await clock.wake(Date.parse("2026-12-01T05:00:00Z"));
  assert.equal(reads, 2);
  assert.equal(runs, 0);
  assert.equal(scheduler.status().jobs[0]?.nextAt, "2027-12-01T00:00:00.000Z");
  scheduler.dispose();
});

test("scheduled bridge passes scheduler trigger and accepts successful quiet sync without JSON", async (t) => {
  const { runCliQuiet } = await import("../server/cli-process.ts");
  const opts = await makeCliFixture(t, `
    const args = process.argv.slice(2).join(" ");
    if (process.env.AGENT_EVOLVER_TRIGGER !== "scheduler") process.exit(2);
    if (args === "sync --quiet --trigger scheduler") process.exit(0);
    if (args === "evolve --mode weekly --trigger scheduler") console.log(JSON.stringify({action:"no_change"}));
    else process.exit(3);
  `);
  await runCliQuiet(["sync", "--quiet", "--trigger", "scheduler"], { ...opts, trigger: "scheduler" });
  assert.equal((await runEvolverEvolve({ mode: "weekly" }, { ...opts, trigger: "scheduler" })).ok, true);
});

test("report-open host guidance and command-center sync feedback use validated one-shot stores", async () => {
  const { requestReportOpen, pendingReport, consumeReportOpen, reportHostHint } = await import("../client/report-navigation.ts");
  const { pendingSyncFeedback, requestSyncFeedback, syncFeedback, consumeSyncFeedback } = await import("../client/sync-navigation.ts");
  const id = "2026-12-03-121212-013-daily";
  requestReportOpen("../invalid", "office");
  assert.equal(pendingReport(), null);
  requestReportOpen(id, "office");
  const request = pendingReport();
  assert.deepEqual(request, { id, host: "office" });
  assert.equal(consumeReportOpen(request!), true);
  assert.equal(pendingReport(), null);
  assert.match(reportHostHint("未找到该报告，或报告已过期", "office", "laptop") ?? "", /来自 office.*切换到该主机/);
  assert.equal(reportHostHint("未找到该报告", "office", "OFFICE"), undefined);
  assert.equal(reportHostHint("连接中断", "office", "laptop"), undefined);
  assert.equal(reportHostHint("未找到该报告", "office"), undefined);
  const raw = { ok: true, skipped: true, reason: null, version: "1.2.3", syncedTargets: [], warnings: [], error: null };
  const feedback = syncFeedback(raw);
  assert.deepEqual(feedback, { ok: true, message: "已是最新 1.2.3" });
  assert.deepEqual(syncFeedback({ ...raw, skipped: false }), { ok: true, message: "已更新到 1.2.3" });
  assert.deepEqual(syncFeedback({ ...raw, ok: false, error: "无法连接" }), { ok: false, message: "无法连接" });
  requestSyncFeedback(feedback);
  assert.equal(pendingSyncFeedback(), feedback);
  assert.equal(consumeSyncFeedback(feedback), true);
  assert.equal(pendingSyncFeedback(), null);
  assert.match(await readFile(path.join(pluginRoot, "index.client.tsx"), "utf8"), /requestSyncFeedback\(syncFeedback\(await rpc\(evolverSyncRpc/);
  assert.match(await readFile(path.join(pluginRoot, "client", "settings-screen.tsx"), "utf8"), /consumeSyncFeedback\(requestedSync\)[\s\S]*title="方法论同步"/);
});

test("Task B displays report entry points and removes machine retros from the client", async () => {
  const load = (file: string) => readFile(path.join(pluginRoot, "client", "sections", file + ".tsx"), "utf8");
  const [overview, workflow, rules, reports, common] = await Promise.all(
    ["overview", "plugin-settings", "methodology-modal", "reports", "common"].map(load));
  assert.match(overview!, /title="最新进化报告"/);
  assert.doesNotMatch(overview!, /核心有新版本/);
  assert.doesNotMatch(reports!, /refetchInterval/);
  assert.match(workflow!, /<PublishSection[^\n]*\s*<\/>}[\s\S]*?<SyncRoleControl role="push"[^\n]*\/>}\s*<Projects[\s\S]*?\/>\s*<ReportsSection/);
  assert.match(reports!, /<SettingsSection title="进化报告">\s*<SettingsCard>\s*<SelectRow(?:<Policy>)? label="新报告通知"/);
  assert.doesNotMatch(reports!, /<SettingsSection title="进化报告"\s+trailing=/);
  assert.match(reports!, /label: "仅重要结果"/);
  assert.match(reports!, /<FieldRow theme=\{theme\} label=\{item.headline\}/);
  assert.match(reports!, /<View style=\{\{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 \}\}>\s*\{isNew[\s\S]*?<ActionButton label="查看" size="sm" theme=\{theme\} onPress=\{open\} \/>\s*<\/View>/);
  assert.match(reports!, /<View style=\{\{ padding: 16 \}\}><Markdown>\{data.markdown\}<\/Markdown><\/View>/);
  assert.match(reports!, /<Pill label="新"/);
  assert.match(reports!, /<Markdown>/);
  assert.match(reports!, /formatTime\(item.createdAt\), item.autoHandling, item.needsAction/);
  assert.doesNotMatch(reports!, /actionLabel="重试"|修正后|请.*重试|在 Paseo 重试/);
  assert.doesNotMatch(overview! + rules!, /最近复盘/);
  const shared = ts.createSourceFile("common.tsx", common!, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const fieldRow = shared.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "FieldRow");
  assert.ok(fieldRow, "FieldRow must be shared by all settings controls");
  assert.doesNotMatch(fieldRow.getText(shared), /\bflexWrap\b/, "FieldRow must not wrap its control to the next line");
  const selectRow = shared.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "SelectRow");
  assert.ok(selectRow);
  assert.doesNotMatch(selectRow.getText(shared), /<Modal\b/, "SelectRow must also work inside an existing modal");

  const client = path.join(pluginRoot, "client");
  const files = (await readdir(client, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".tsx"));
  assert.ok(files.length > 0);
  for (const entry of files) {
    const file = path.join(entry.parentPath, entry.name);
    const ast = ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function inspectTrailing(node: ts.Node): void {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          /^(?:Settings(?:Select|Row|Switch|Input|Action)|SelectRow|InputRow|ActionRow|FieldRow)$/.test(node.tagName.getText(ast))) {
        assert.fail(path.relative(client, file) + " puts a complete settings row in trailing");
      }
      ts.forEachChild(node, inspectTrailing);
    }
    function visit(node: ts.Node): void {
      const legacyRow = /^Settings(?:Select|Input|Action)$/;
      if (ts.isImportSpecifier(node)) {
        assert.doesNotMatch((node.propertyName ?? node.name).text, legacyRow, path.relative(client, file) + " imports a wrapping settings control");
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        assert.doesNotMatch(node.tagName.getText(ast).split(".").at(-1)!, legacyRow,
          path.relative(client, file) + " renders a wrapping settings control");
      }
      if (ts.isJsxAttribute(node) && node.name.getText(ast) === "trailing" && node.initializer) {
        inspectTrailing(node.initializer);
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
});

test("Task B plugin reads the exact retro for each mode and still reads the legacy file", async (t) => {
  const date = "2026-12-03";
  const entries = [
    { date, summary: "旧复盘" },
    { date, mode: "daily", summary: "日常复盘" },
    { date, mode: "weekly", summary: "周度复盘" },
  ];
  const opts = await makeCliFixture(t, "console.log(" +
    JSON.stringify(JSON.stringify({ ...fixtureInspection, recentRetros: entries })) + ");");
  const dir = path.join(opts.evolverHome, "private", "retros");
  await mkdir(dir, { recursive: true });
  const document = (summary: string) => "## Analysis Summary\n\n" + summary + "\n";
  for (const entry of entries) {
    await writeFile(path.join(dir, entry.date + (entry.mode ? "-" + entry.mode : "") + ".md"), document(entry.summary));
  }
  const read = await inspectEvolverMethodology(opts);
  assert.equal(read.ok, true);
  assert.deepEqual(read.recentRetros, entries.map((entry) => ({ ...entry, markdown: document(entry.summary) })));
  const status = await getEvolverStatus(opts);
  assert.deepEqual(status.recentRetros, [...entries].reverse());
});
