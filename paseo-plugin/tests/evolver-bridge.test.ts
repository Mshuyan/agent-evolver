import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentToolContext, AgentToolDefinition, PluginHandlerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import {
  evolverConfigGetRpc, evolverConfigSaveRpc, evolverConfigSchema, evolverCoreInstallRpc, evolverCoreUninstallRpc, evolverInspectRpc, evolverLookupResultSchema,
  evolverProjectRpc, evolverReviewApplyRpc, evolverStatusRpc, projectDetailsSchema,
} from "../shared/contracts.ts";
import { compareSemver, isOlderSemver } from "../shared/version.ts";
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
  syncMethodology,
} from "../server/evolver-bridge.ts";

type PaseoApi = PluginHandlerContext["paseo"];

test("registers all 17 RPCs including core lifecycle on the server entry", () => {
  const names: string[] = [];
  let disposed = false;
  const cleanup = contribute({
    registerSettings: () => ({}),
    addHook: () => () => { disposed = true; },
    handle: (contract: { name: string }) => names.push(contract.name),
  } as unknown as Parameters<typeof contribute>[0]);
  assert.deepEqual(names.sort(), [
    "config-get", "config-save", "core-install", "core-uninstall", "doctor", "evolve", "evolve-dry-run", "inspect", "logs", "project",
    "record-mistake", "review-apply", "rollback", "scheduler", "status", "subscribe", "sync",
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
  const opts = { evolverHome: home, moduleDirs: [], pathEnv: path.dirname(shim), platform: "win32" as const };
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
  const opts = { evolverHome: home, moduleDirs: [], pathEnv: "", platform: "win32" as const };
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
  return { root, claude, opts, config, privateDir, pack };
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
  const f = await lifecycleFixture(t);
  const result = await installOrUpdateCore({ installScheduler: false }, f.opts);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(evolverCoreInstallRpc.output.parse(result), result);
  assert.equal(result.installedVersion, "0.9.0");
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
  assert.equal(status.coreVersion, "0.9.0");
  assert.equal(status.managedCorePath, result.cliPath);
  if (process.platform === "win32") {
    assert.equal(unwrapWindowsCmdShim(result.shimPath)?.entry, result.cliPath);
    assert.equal((await getEvolverStatus({ ...f.opts, cliPath: result.shimPath })).coreVersion, "0.9.0");
  }
  const configBefore = await readFile(f.config);
  const preserve = path.join(f.privateDir, "user-state.txt");
  await writeFile(preserve, "retain");
  const upgrade = await installOrUpdateCore({ source: path.resolve(import.meta.dirname, "..", ".."), installScheduler: false }, f.opts);
  assert.equal(upgrade.ok, true, JSON.stringify(upgrade));
  assert.equal(upgrade.installedVersion, "0.9.0");
  assert.deepEqual(await readFile(f.config), configBefore);
  assert.equal(await readFile(preserve, "utf8"), "retain");
});

test("guided uninstall keeps config and data by default, then purges only requested default paths", { timeout: 180_000 }, async (t) => {
  const f = await lifecycleFixture(t);
  const installed = await installOrUpdateCore({ installScheduler: false }, f.opts);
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

  const reinstall = await installOrUpdateCore({ installScheduler: false }, f.opts);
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
    installOrUpdateCore({ installScheduler: false }, f.opts),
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
  const first = await installOrUpdateCore({ installScheduler: false }, f.opts);
  assert.equal(first.ok, true, JSON.stringify(first));
  const pkgPath = path.join(f.opts.evolverHome, "core", "package.json");
  const metaPath = path.join(f.opts.evolverHome, "core", "install-meta.json");
  const newer = JSON.stringify({ ...JSON.parse(await readFile(pkgPath, "utf8")), version: "0.10.0" });
  await writeFile(pkgPath, newer);
  await writeFile(metaPath, JSON.stringify({ ...JSON.parse(await readFile(metaPath, "utf8")), packageVersion: "0.10.0" }));
  const config = JSON.parse(await readFile(f.config, "utf8"));
  config.pack.syncTtlHours = 23;
  const original = Buffer.from(JSON.stringify(config, null, 4) + "\n\n");
  await writeFile(f.config, original);
  const ran = path.join(f.root, "unexpected installer execution");
  const candidate = await fakeInstaller(path.join(f.root, "downgrade candidate"),
    "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(ran) + ", 'ran');");
  await writeFile(path.join(candidate, "package.json"), '{"version":"0.9.0"}\n');
  writeGitFixtureHead(candidate, "package.json", "scripts/install.mjs");
  for (const input of [{ force: true }, { source: candidate }, { source: pathToFileURL(candidate).href }]) {
    const blocked = await installOrUpdateCore({ ...input, installScheduler: false }, f.opts);
    assert.equal(blocked.ok, false);
    assert.match(blocked.error ?? "", /0\.10\.0.*0\.9\.0.*拒绝降级.*allowDowngrade: true/);
    assert.equal(await readFile(pkgPath, "utf8"), newer);
    assert.deepEqual(await readFile(f.config), original);
    assert.equal(fs.existsSync(ran), false);
  }
  const allowed = await installOrUpdateCore({ allowDowngrade: true, installScheduler: false }, f.opts);
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.installedVersion, "0.9.0");
  assert.equal(JSON.parse(await readFile(pkgPath, "utf8")).version, "0.9.0");
  assert.deepEqual(await readFile(f.config), original);
});

async function standaloneLifecycle(root: string) {
  const plugin = path.resolve(import.meta.dirname, "..");
  const copy = path.join(root, "plugin only");
  for (const dir of ["server", "shared"]) await mkdir(path.join(copy, dir), { recursive: true });
  for (const file of ["server/core-lifecycle.ts", "server/cli-process.ts", "server/bridge-fs.ts", "shared/contracts.ts", "shared/version.ts", "package.json"]) {
    await copyFile(path.join(plugin, file), path.join(copy, file));
  }
  await symlink(path.join(plugin, "node_modules"), path.join(copy, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const standalone: typeof import("../server/core-lifecycle.ts") = await import(pathToFileURL(path.join(copy, "server", "core-lifecycle.ts")).href);
  return standalone;
}

test("plugin-only uninstall never executes a core without valid install ownership metadata", async (t) => {
  const f = await lifecycleFixture(t);
  const standalone = await standaloneLifecycle(f.root);
  const core = path.join(f.opts.evolverHome, "core");
  const cli = path.join(core, "dist", "cli.js");
  const meta = path.join(core, "install-meta.json");
  const ran = path.join(f.root, "unowned core executed");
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
  const result = await uninstallCoreFromPlugin({ deleteConfig: true, deleteData: true }, f.opts);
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
  const uninstall = await standalone.uninstallCoreFromPlugin({}, f.opts);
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
  const installed = await installOrUpdateCore({ installScheduler: false }, { ...f.opts, binDir: exactPath });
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
  const saved = evolverConfigSaveRpc.output.parse(await saveEvolverConfig(evolverConfigSaveRpc.input.parse({ patch: redactionPatch }), opts));
  assert.equal(saved.ok, true, saved.error ?? undefined);
  assert.deepEqual(saved.config?.patch, redactionPatch);
  assert.deepEqual(saved.config?.redaction, redaction);

  const scopePatch = { projects: { defaultScope: "all" } };
  const scope = await saveEvolverConfig(evolverConfigSaveRpc.input.parse({ patch: scopePatch }), opts);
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
  type Outcome = Awaited<ReturnType<typeof runEvolverEvolve>>;
  let settle!: (value: Outcome) => void;
  const completion = new Promise<Outcome>((resolve) => { settle = resolve; });
  const handle = createEvolutionSession(() => { runs++; return completion; });
  const start = { mode: "weekly", scope: "all", background: true } as const;
  assert.equal((await handle.invoke({ operation: "status" }, {})).pending, false);
  const pending = await handle.invoke(start, {});
  assert.ok(pending.runId);
  assert.equal(pending.pending, true);
  assert.equal((await handle.invoke({ operation: "status" }, {})).runId, pending.runId);
  assert.equal((await handle.invoke(start, {})).ok, false);
  assert.equal(runs, 1);
  settle({ ok: false, action: "lint_rejected", summary: "fixture", raw: { action: "lint_rejected" }, error: "fixture" });
  await completion;
  await Promise.resolve();
  const finished = await handle.invoke({ operation: "status" }, {});
  assert.equal(finished.runId, pending.runId);
  assert.equal(finished.pending, false);
  assert.equal(finished.ok, false);
  assert.equal(finished.action, "lint_rejected");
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
  "    skipped: false, pulled: false, version: '1.2.0',",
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

function hostEntry(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    registrationId: "reg",
    serverId: "srv",
    label: "Host",
    source: { id: "s", key: "k" },
    metadata: {},
    enabled: true,
    status: "online",
    targetDescription: "host",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
    ...overrides,
  };
}

interface FakePaseoOptions {
  hosts?: Array<Record<string, unknown>>;
  listError?: Error;
  clientError?: (serverId: string) => Error | null;
  captureLines?: string[];
  noWorkspaces?: boolean;
  created?: Array<Record<string, unknown>>;
  killed?: string[];
}

/** Minimal fake of the verified SDK chain: hosts.list / hosts.client / workspaces.list / terminals.create. */
function makeFakePaseo(opts: FakePaseoOptions = {}): PaseoApi {
  return {
    hosts: {
      list: async () => {
        if (opts.listError) throw opts.listError;
        return { self: { serverId: "self", label: "本机" }, hosts: opts.hosts ?? [] };
      },
      client: async (serverId: string) => {
        const err = opts.clientError?.(serverId);
        if (err) throw err;
        return {
          workspaces: {
            list: async () => ({
              entries: opts.noWorkspaces ? [] : [{ id: "ws-remote", archivingAt: null }],
              requestId: "r",
              pageInfo: { hasMore: false },
            }),
          },
          terminals: {
            create: async (createOpts: Record<string, unknown>) => {
              opts.created?.push(createOpts);
              return {
                id: "term-1",
                capture: async () => ({
                  terminalId: "term-1",
                  lines: opts.captureLines ?? [
                    JSON.stringify({ skipped: false, pulled: false, version: "1.2.0", syncedTargets: ["dsh"] }),
                  ],
                  totalLines: 1,
                  requestId: "r",
                }),
                kill: async () => {
                  opts.killed?.push("term-1");
                },
              };
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;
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
    const bundled = resolveCliEntry(undefined, { evolverHome: root, moduleDirs: [moduleDir], pathEnv: "" });
    assert.equal(bundled.ok, true);
    if (bundled.ok) {
      assert.equal(bundled.entry, bundleEntry);
      assert.equal(bundled.kind, "js");
    }

    // 3. PATH probe when no bundled candidate exists (empty module dirs).
    const binDir = path.join(root, "bin");
    await mkdir(binDir, { recursive: true });
    const binEntry = path.join(binDir, "agent-evolver");
    await writeFile(binEntry, "#!/bin/sh\necho '{}'\n", "utf8");
    await chmod(binEntry, 0o755);
    const fromPath = resolveCliEntry(undefined, { evolverHome: root, moduleDirs: [], pathEnv: binDir });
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
    const missing = resolveCliEntry(undefined, { evolverHome: root, moduleDirs: [], pathEnv: emptyBin, platform: "win32" });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.error, /未找到 agent-evolver CLI/);

    // An invalid explicit override is authoritative even with a bundle present.
    const invalid = resolveCliEntry(path.join(root, "does-not-exist.mjs"), { evolverHome: root, moduleDirs: [moduleDir], pathEnv: "" });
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
    assert.equal(plain.hostReport, null);
    assert.equal(plain.error, null);

    const forced = await runCliJson<{ force: boolean }>(["sync", "--force"], opts);
    assert.equal(forced.force, true);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("syncMethodology pushes only to online hosts and never fails on offline hosts", async () => {
  const sandbox = await makeSandbox();
  const created: Array<Record<string, unknown>> = [];
  const killed: string[] = [];
  try {
    const paseo = makeFakePaseo({
      hosts: [
        hostEntry({ registrationId: "r1", serverId: "srv-online", label: "在线主机", status: "online" }),
        hostEntry({ registrationId: "r2", serverId: null, label: "离线主机", status: "offline" }),
        hostEntry({ registrationId: "r3", serverId: "srv-disabled", label: "禁用主机", status: "disabled", enabled: false }),
      ],
      created,
      killed,
    });
    const result = await syncMethodology(
      { cliPath: sandbox.cli, evolverHome: sandbox.home, force: true, pushHosts: true, pollIntervalMs: 5 },
      paseo,
    );
    assert.equal(result.ok, true);
    assert.ok(result.hostReport);
    assert.equal(result.hostReport.supported, true);
    assert.equal(result.hostReport.onlineCount, 1);
    assert.equal(result.hostReport.offlineCount, 2);
    const online = result.hostReport.hosts.find((host) => host.label === "在线主机");
    const offline = result.hostReport.hosts.find((host) => host.label === "离线主机");
    assert.ok(online);
    assert.ok(offline);
    assert.equal(online.dispatched, true);
    assert.equal(online.ok, true);
    assert.match(online.detail ?? "", /远端同步完成/);
    assert.equal(offline.dispatched, false);
    assert.equal(offline.ok, null);
    assert.match(offline.detail ?? "", /offline/);
    // The remote terminal ran the forced sync and was cleaned up afterwards.
    assert.equal(created.length, 1);
    assert.equal(created[0]!.command, "agent-evolver");
    assert.deepEqual(created[0]!.args, ["sync", "--force"]);
    assert.equal(created[0]!.workspaceId, "ws-remote");
    assert.deepEqual(killed, ["term-1"]);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("syncMethodology reports unsupported SDK, list errors, and isolates per-host failures", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home, pushHosts: true, pollIntervalMs: 5 };

    // SDK without any hosts API: honest unsupported report, local sync stays ok.
    const unsupported = await syncMethodology(opts, {} as unknown as PaseoApi);
    assert.equal(unsupported.ok, true);
    assert.ok(unsupported.hostReport);
    assert.equal(unsupported.hostReport.supported, false);
    assert.match(unsupported.hostReport.note ?? "", /hosts\.list/);

    // hosts.list rejects: reported, not thrown.
    const listBroken = await syncMethodology(opts, makeFakePaseo({ listError: new Error("directory unavailable") }));
    assert.equal(listBroken.ok, true);
    assert.match(listBroken.hostReport?.note ?? "", /directory unavailable/);

    // One online host fails at hosts.client, another succeeds: no interruption.
    const mixed = await syncMethodology(
      opts,
      makeFakePaseo({
        hosts: [
          hostEntry({ registrationId: "bad", serverId: "srv-bad", label: "坏主机", status: "online" }),
          hostEntry({ registrationId: "good", serverId: "srv-good", label: "好主机", status: "online" }),
        ],
        clientError: (serverId) => (serverId === "srv-bad" ? new Error("route closed") : null),
      }),
    );
    assert.equal(mixed.ok, true);
    assert.ok(mixed.hostReport);
    assert.equal(mixed.hostReport.onlineCount, 2);
    const bad = mixed.hostReport.hosts.find((host) => host.label === "坏主机");
    const good = mixed.hostReport.hosts.find((host) => host.label === "好主机");
    assert.equal(bad?.ok, false);
    assert.match(bad?.detail ?? "", /route closed/);
    assert.equal(good?.ok, true);

    // Online host without any workspace: honest no-dispatch report.
    const noWorkspace = await syncMethodology(
      opts,
      makeFakePaseo({ hosts: [hostEntry({ serverId: "srv-empty", label: "空主机" })], noWorkspaces: true }),
    );
    const emptyHost = noWorkspace.hostReport?.hosts[0];
    assert.equal(emptyHost?.dispatched, false);
    assert.match(emptyHost?.detail ?? "", /没有可用工作区/);

    // Remote CLI missing on the host: error text captured from the terminal.
    const remoteMissing = await syncMethodology(
      opts,
      makeFakePaseo({
        hosts: [hostEntry({ serverId: "srv-nocli", label: "无CLI主机" })],
        captureLines: ["sh: agent-evolver: command not found"],
      }),
    );
    const noCliHost = remoteMissing.hostReport?.hosts[0];
    assert.equal(noCliHost?.dispatched, true);
    assert.equal(noCliHost?.ok, false);
    assert.match(noCliHost?.detail ?? "", /command not found/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("createEvolverTools executes callbacks and returns structured errors", async () => {
  const sandbox = await makeSandbox();
  try {
    const paseo = makeFakePaseo({ hosts: [hostEntry({ serverId: "srv-1", label: "主机A" })] });
    const tools = createEvolverTools({
      cliPath: sandbox.cli,
      evolverHome: sandbox.home,
      pushOnlineHosts: true,
      pollIntervalMs: 5,
    });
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

    // sync: pushHosts defaults to the plugin setting and reaches the fake host.
    const synced = (await syncTool!.execute({}, context)) as {
      structuredContent: { ok: boolean; hostReport: { onlineCount: number } | null };
    };
    assert.equal(synced.structuredContent.ok, true);
    assert.equal(synced.structuredContent.hostReport?.onlineCount, 1);

    // sync: explicit pushHosts false overrides the setting.
    const localOnly = (await syncTool!.execute({ pushHosts: false }, context)) as {
      structuredContent: { hostReport: unknown };
    };
    assert.equal(localOnly.structuredContent.hostReport, null);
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
  const options = { evolverHome: opts.evolverHome, moduleDirs: [], pathEnv: "" };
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
    ["subscribe", { remoteUrl: "fixture", installScheduler: false }],
    ["evolve", { action: "start", mode: "daily", scope: "global" }],
    ["rollback", { reason: "Fixture" }], ["scheduler", { action: "uninstall" }],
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

test("online hosts share the deadline including discovery, without blocking a fast host", async (t) => {
  const opts = await makeCliFixture(t, "console.log(JSON.stringify({ skipped:false,version:'1.0.0',syncedTargets:[] }));");
  const closed: string[] = [];
  const result = await syncMethodology({ ...opts, pushHosts: true, timeoutMs: 650, pollIntervalMs: 1 }, {
    hosts: {
      list: async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { hosts: ["slow-a", "fast", "slow-b"].map((serverId) => hostEntry({ serverId })) };
      },
      client: async (id: string) => ({
        workspaces: { list: async () => ({ entries: [{ id: "fixture" }] }) },
        terminals: { create: async () => ({
          capture: async () => {
            if (id !== "fast") await new Promise((resolve) => setTimeout(resolve, 400));
            return { lines: [JSON.stringify({ skipped: false, pulled: false, version: "1.0.0", syncedTargets: [] })] };
          },
          kill: async () => { closed.push(id); },
        }) },
      }),
    },
  } as unknown as PaseoApi);
  assert.equal(result.ok, true, result.error ?? undefined);
  assert.deepEqual(result.hostReport?.hosts.map((host) => [host.serverId, host.dispatched, host.ok]),
    [["slow-a", true, false], ["fast", true, true], ["slow-b", true, false]]);
  assert.match(result.hostReport?.hosts[0]?.detail ?? "", /共享时限/);
  assert.deepEqual(closed.sort(), ["fast", "slow-a", "slow-b"]);
});

test("AbortSignal stops in-flight fan-out and reaps a terminal that arrives after cancellation", async (t) => {
  const opts = await makeCliFixture(t, "console.log(JSON.stringify({ skipped:false,version:'1.0.0',syncedTargets:[] }));");
  const controller = new AbortController();
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let closed!: () => void;
  const cleanedUp = new Promise<void>((resolve) => { closed = resolve; });
  let captures = 0;
  let unexpected = 0;
  const running = syncMethodology({ ...opts, signal: controller.signal, pushHosts: true, timeoutMs: 2_000 }, {
    hosts: {
      list: async () => ({ hosts: ["late-terminal", "late-list"].map((serverId) => hostEntry({ serverId })) }),
      client: async (id: string) => ({
        workspaces: { list: async () => {
          if (id === "late-list") await released;
          return { entries: [{ id: "fixture" }] };
        } },
        terminals: { create: async () => {
          if (id === "late-list") unexpected++;
          start();
          await released;
          return { capture: async () => { captures++; return { lines: [] }; }, kill: async () => { closed(); } };
        } },
      }),
    },
  } as unknown as PaseoApi);
  await Promise.race([started, running.then(() => assert.fail("Remote terminal was not requested"))]);
  controller.abort();
  const result = await running;
  assert.equal(result.ok, true);
  assert.deepEqual(result.hostReport?.hosts.map((host) => host.ok), [false, false]);
  assert.ok(result.hostReport?.hosts.every((host) => host.detail?.includes("已取消")));
  release();
  await cleanedUp;
  assert.equal(captures, 0);
  assert.equal(unexpected, 0);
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

test("Wave 11B remote sync selects the last balanced JSON result, with nested fields and quoted braces", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const output = JSON.stringify({ skipped: false, version: "1.4.0", syncedTargets: ["shared-agents"],
    warnings: ['warning { includes a "quote" and } brace'], nested: { result: { ok: true } } }, null, 2);
  const paseo = makeFakePaseo({
    hosts: [hostEntry({ serverId: "fixture", label: "Fixture" })],
    captureLines: ['{"version":"0.0.0","syncedTargets":[]}', "Warning: {initial quote \"}", ...output.split("\n"), "Warning: {trailing {text}}"],
  });
  const result = await syncMethodology({ cliPath: sandbox.cli, evolverHome: sandbox.home, pushHosts: true,
    pollIntervalMs: 5, timeoutMs: 2_000 }, paseo);
  assert.equal(result.hostReport?.hosts[0]?.ok, true);
  assert.match(result.hostReport?.hosts[0]?.detail ?? "", /1\.4\.0.*shared-agents/);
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
      return { status: "ready", values: { cliPath, evolverHome: sandbox.home, injectTools: enabled, pushOnlineHosts: false } };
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
  const readSection = (name: string) => readFile(path.join(pluginRoot, "client", "sections", name + ".tsx"), "utf8");
  const [overview, projects, settings, core] = await Promise.all(
    ["overview", "projects", "plugin-settings", "core-settings"].map(readSection));
  for (const jsx of [overview, projects, settings, core]) {
    assert.doesNotMatch(jsx!, /<(?:div|span|p|button|input|label|section|form)\b/);
  }
  assert.match(overview!, /review\.contentSha256 === selectedReview\.contentSha256/);
  assert.match(overview!, /expectedDigest: selectedReview\.contentSha256/);
  assert.match(projects!, /item\.contentSha256 === review\.digest/);
  assert.match(projects!, /expectedDigest: review\.digest/);
  assert.match(projects!, /value=\{keepDefaultScope\}/);
  assert.match(settings!, /ok === false/);
  assert.match(settings!, /toast\.error\(settings\.saveError\)/);
  assert.match(settings!, /<SettingsRow[^>]*error=\{settings\.saveError\}/);
  assert.match(core!, /仅项目（全部已启用）/);
});

test("guided lifecycle UI shows version, verification and safe uninstall choices", async () => {
  const readSection = (file: string) => readFile(path.join(import.meta.dirname, "..", "client", "sections", file), "utf8");
  const [overview, settings, controls] = await Promise.all([
    readSection("overview.tsx"), readSection("plugin-settings.tsx"), readSection("core-lifecycle.tsx"),
  ]);
  assert.match(overview, /label="核心版本" hint=\{status\?\.coreVersion/);
  assert.match(overview, /isOlderSemver\(status\.coreVersion, pluginVersion\)/);
  assert.match(overview, /核心版本高于当前插件.*无需降级/);
  assert.match(controls, /useRpc\(evolverCoreInstallRpc\)/);
  assert.match(controls, /doctor\?\.checks\.map/);
  assert.match(settings, /\[deleteConfig, setDeleteConfig\] = useState\(false\)/);
  assert.match(settings, /\[deleteData, setDeleteData\] = useState\(false\)/);
  assert.match(settings, /<Confirm title="确认卸载独立核心"/);
  assert.match(settings, /useRpc\(evolverCoreUninstallRpc\)/);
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
