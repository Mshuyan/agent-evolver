import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { setImmediate as yieldThread } from "node:timers/promises";
import { resolveStandaloneNode, standaloneNodeEnvironment } from "../../src/utils/standalone-node.mjs";

const REPOSITORY = "https://github.com/mshuyan-paseo/agent-evolver.git";
const PLUGIN_ID = "agent-evolver";
const SHIM_MARKER = "agent-evolver-managed-shim";
const IS_WINDOWS = process.platform === "win32";
const SHIM_NAME = IS_WINDOWS ? "agent-evolver.cmd" : "agent-evolver";
const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CLI_REL = path.join("dist", "cli.js");
const REMOTE_URL = /^(?:https?|ssh|git|file):\/\//i;
const SCP_SOURCE = /^[^/\\\s]+@[^/\\:\s]+:[^\s]+$/;
const LOCK_WAIT_MS = 15_000;

const entry = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const isFile = (file) => entry(file)?.isFile() === true;
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const errorMessage = (error) => error instanceof Error ? error.message : String(error);

function inside(dir, file) {
  const relative = path.relative(dir, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function realChildDirectory(root, dir) {
  if (!isRealDirectory(root) || !isRealDirectory(dir)) return false;
  const stat = entry(dir);
  const realRoot = fs.realpathSync(root);
  return inside(realRoot, fs.realpathSync(dir)) && stat.dev === fs.statSync(realRoot).dev;
}

function isRealDirectory(dir) {
  const stat = entry(dir);
  return Boolean(stat?.isDirectory() && !stat.isSymbolicLink());
}

function samePath(a, b) {
  const normalized = (file) => IS_WINDOWS ? path.resolve(file).toLowerCase() : path.resolve(file);
  if (normalized(a) === normalized(b)) return true;
  try { return normalized(fs.realpathSync(a)) === normalized(fs.realpathSync(b)); }
  catch { return false; }
}

function expandHomePath(file, homeDir) {
  return file === "~" ? homeDir : /^~[/\\]/.test(file) ? path.join(homeDir, file.slice(2)) : path.resolve(file);
}

function overlaps(a, b) {
  const resolve = (file) => {
    const real = prospectiveRealPath(path.resolve(file));
    return IS_WINDOWS ? real.toLowerCase() : real;
  };
  const left = resolve(a);
  const right = resolve(b);
  return samePath(left, right) || inside(left, right) || inside(right, left);
}

function assertPackOutsideCore(pack, core) {
  if (pack && overlaps(pack, core)) throw new Error("Refusing operation: pack.localRepo overlaps the core directory: " + pack);
}

function unsafeHomeWarning(home) {
  return "Refusing to clean up a linked or non-directory evolver home: " + home;
}

function configuredPack(layout) {
  try {
    const localRepo = readJson(path.join(layout.evolverHome, "config.json"))?.pack?.localRepo;
    if (typeof localRepo !== "string" || !localRepo.trim()) return;
    return expandHomePath(localRepo, layout.homeDir);
  } catch { /* An unreadable configuration never broadens cleanup. */ }
}

function prospectiveRealPath(file) {
  if (entry(file)) return fs.realpathSync(file);
  const parent = path.dirname(file);
  if (parent === file) throw new Error("Installation drive or filesystem root not found: " + file);
  return path.join(prospectiveRealPath(parent), path.basename(file));
}

function readLock(lockPath) {
  try {
    if (!isFile(lockPath)) return null;
    const owner = readJson(lockPath);
    return Number.isInteger(owner?.pid) && owner.pid > 0 && owner.pid <= 0x7fffffff &&
      typeof owner.token === "string" && owner.token.length > 0 && Number.isFinite(owner.createdAt) ? owner : null;
  } catch (error) {
    if (error instanceof SyntaxError || error.code === "ENOENT") return null;
    throw error;
  }
}

function deadOwner(owner) {
  try { process.kill(owner.pid, 0); return false; }
  catch (error) { return error.code === "ESRCH"; }
}

function sameLockEntry(before, after) {
  return after?.isFile() && before.dev === after.dev && before.ino === after.ino &&
    before.birthtimeMs === after.birthtimeMs && before.mtimeMs === after.mtimeMs;
}

function unlinkIfPresent(file) {
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Keep the on-disk lock protocol in sync with the standalone Paseo plugin.
function reapStaleLock(lockPath) {
  const stat = entry(lockPath);
  if (!stat?.isFile()) return;
  const owner = readLock(lockPath);
  if (owner ? !deadOwner(owner) : Date.now() - stat.mtimeMs < 250) return;

  // Serialize stale-lock removals. A delayed reaper must not unlink a
  // replacement published by another process after the stale lock was removed.
  const reapPath = lockPath + ".reap";
  const reapToken = randomUUID();
  let fd;
  try { fd = fs.openSync(reapPath, "wx", 0o600); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    const stat = entry(reapPath);
    if (!stat?.isFile()) return;
    const owner = readLock(reapPath);
    if (owner ? !deadOwner(owner) : Date.now() - stat.mtimeMs < 250) return;
    if (sameLockEntry(stat, entry(reapPath)) && (readLock(reapPath)?.token ?? null) === (owner?.token ?? null)) {
      try { unlinkIfPresent(reapPath); }
      catch (error) { if (!["EBUSY", "EPERM"].includes(error.code)) throw error; }
    }
    return;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: reapToken, createdAt: Date.now() }) + "\n");
    if (!sameLockEntry(stat, entry(lockPath))) return;
    const currentOwner = readLock(lockPath);
    if ((owner ? currentOwner?.token === owner.token && deadOwner(currentOwner) : currentOwner === null) &&
        readLock(reapPath)?.token === reapToken) {
      unlinkIfPresent(lockPath);
    }
  } finally {
    try { fs.closeSync(fd); }
    finally { if (readLock(reapPath)?.token === reapToken) unlinkIfPresent(reapPath); }
  }
}

function publishLock(lockPath, body) {
  const pending = lockPath + ".tmp-" + randomUUID();
  let tmpCreated = false;
  try {
    const fd = fs.openSync(pending, "wx", 0o600);
    tmpCreated = true;
    try { fs.writeFileSync(fd, body); }
    finally { fs.closeSync(fd); }
    try {
      fs.linkSync(pending, lockPath);
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      if (!["EPERM", "ENOTSUP", "EXDEV", "ENOSYS"].includes(error.code)) throw error;
    }
  } finally {
    if (tmpCreated) unlinkIfPresent(pending);
  }
  try {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try { fs.writeFileSync(fd, body); }
    finally { fs.closeSync(fd); }
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

async function withLifecycleFileLock(evolverHome, fn) {
  const lockPath = path.join(evolverHome, ".lifecycle.lock");
  const owner = { pid: process.pid, token: randomUUID(), createdAt: Date.now() };
  const body = JSON.stringify(owner) + "\n";
  const deadline = Date.now() + LOCK_WAIT_MS;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    if (publishLock(lockPath, body)) {
      if (readLock(lockPath)?.token === owner.token) break;
      if (Date.now() >= deadline) throw new Error("Another agent-evolver lifecycle operation is in progress for " + evolverHome);
      continue;
    }
    reapStaleLock(lockPath);
    if (Date.now() >= deadline) throw new Error("Another agent-evolver lifecycle operation is in progress for " + evolverHome);
    Atomics.wait(wait, 0, 0, 50);
    await yieldThread();
  }
  try { return await fn(); }
  finally {
    if (readLock(lockPath)?.token === owner.token) unlinkIfPresent(lockPath);
  }
}

function tryRemoveEmpty(dir) {
  if (!isRealDirectory(dir)) return false;
  try {
    fs.rmdirSync(dir);
    return true;
  } catch (error) {
    if (["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) return false;
    throw error;
  }
}

function resolveLayout(options) {
  const testHome = process.env.AGENT_EVOLVER_TEST_HOME;
  const homeDir = path.resolve(testHome ?? os.homedir());
  const evolverHome = path.resolve(options["evolver-home"] ?? process.env.AGENT_EVOLVER_HOME ?? path.join(homeDir, ".agent-evolver"));
  let localAppData = process.env.LOCALAPPDATA;
  if (!localAppData || (testHome && !inside(homeDir, path.resolve(localAppData)))) {
    localAppData = path.join(homeDir, "AppData", "Local");
  }
  const binDir = path.resolve(options["bin-dir"] ?? (IS_WINDOWS
    ? path.join(localAppData, "agent-evolver", "bin") : path.join(homeDir, ".local", "bin")));
  const coreDir = path.join(evolverHome, "core");
  return {
    homeDir, evolverHome, coreDir, binDir,
    cliEntryPath: path.join(coreDir, CLI_REL),
    metaPath: path.join(coreDir, "install-meta.json"),
    shimPath: path.join(binDir, SHIM_NAME),
  };
}

function pathExecutable(name) {
  const suffixes = IS_WINDOWS ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const parent = dir.replace(/^"(.*)"$/, "$1");
    for (const suffix of suffixes) {
      const candidate = path.resolve(parent, name + suffix);
      const stat = fs.statSync(candidate, { throwIfNoEntry: false });
      if (stat?.isFile() && (IS_WINDOWS || (stat.mode & 0o111) !== 0)) return candidate;
    }
  }
  return null;
}

function spawn(command, args, cwd, env) {
  const options = { cwd, env, encoding: "utf8", windowsHide: true, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 };
  if (IS_WINDOWS && /\.(?:cmd|bat)$/i.test(command)) {
    // Quote for both cmd.exe and the Windows executable argument parser.
    const meta = /[()[\]%!^"\x60<>&|;, *?\t]/g;
    if ([command, ...args].some((arg) => /[\0\r\n]/.test(arg))) throw new Error("Invalid batch argument");
    const quote = (arg) => ('"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1") + '"').replace(meta, "^$&");
    const line = [command.replace(meta, "^$&"), ...args.map(quote)].join(" ");
    if (line.length > 8000) throw new Error("Arguments exceed the Windows batch command-line limit");
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/v:off", "/s", "/c", '"' + line + '"'],
      { ...options, windowsVerbatimArguments: true });
  }
  return spawnSync(command, args, options);
}

function commandFailure(label, result) {
  const reason = result.error?.message || result.stderr?.trim() || result.signal || "exit " + result.status;
  return new Error(label + " failed: " + reason);
}

function run(command, args, cwd, label = path.basename(command)) {
  const result = spawn(command, args, cwd);
  if (result.status !== 0) throw commandFailure(label, result);
  return result.stdout.trim();
}

function invokeCore(layout, nodeExecPath, action, args) {
  const result = spawn(nodeExecPath, [layout.cliEntryPath, action, "--evolver-home", layout.evolverHome, ...args],
    undefined, standaloneNodeEnvironment());
  let output;
  try { output = JSON.parse(result.stdout); } catch { /* Core failures may have no JSON. */ }
  if (result.status !== 0 && !(action === "init" && output?.ok === false && output.doctor?.ok === false)) {
    throw commandFailure("agent-evolver " + action, result);
  }
  if (typeof output?.ok !== "boolean") throw new Error("Invalid " + action + " response from the installed core");
  if (action === "init" && (typeof output.doctor?.ok !== "boolean" || output.doctor.ok !== output.ok)) {
    throw new Error("Installed core did not return a matching --verify doctor report");
  }
  return { output, warnings: result.stderr.trim().split(/\r?\n/).filter(Boolean) };
}

function openSource(requested) {
  const local = isFile(path.join(PACKAGE_ROOT, "src", "cli.ts")) ||
    (isFile(path.join(PACKAGE_ROOT, CLI_REL)) && isFile(path.join(PACKAGE_ROOT, "assets", "starter-pack", "CORE.md")));
  const source = requested ?? (local ? PACKAGE_ROOT : REPOSITORY);
  // The piped wrappers already cloned the official repository to load this engine.
  const bootstrapped = !requested && process.env.AGENT_EVOLVER_BOOTSTRAP === PACKAGE_ROOT;
  const remote = REMOTE_URL.test(source) || SCP_SOURCE.test(source);
  if (!remote && fs.statSync(path.resolve(source), { throwIfNoEntry: false })?.isDirectory()) {
    return { sourceDir: fs.realpathSync(source), source: bootstrapped ? REPOSITORY : path.resolve(source), remote: bootstrapped };
  }
  if (!remote) throw new Error("Source directory not found: " + source);
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-clone-"));
  try {
    run("git", ["clone", "--depth", "1", "--", source, clone], undefined, "Source clone");
    return { source, sourceDir: clone, clone, remote };
  } catch (error) {
    fs.rmSync(clone, { recursive: true, force: true });
    throw error;
  }
}

function sourceLabel(source) {
  if (!source.includes("://")) return source;
  const url = new URL(source);
  if (!url.username && !url.password && !url.search && !url.hash) return source;
  url.username = url.password = url.search = url.hash = "";
  return url.href;
}

function transpileTree(src, dist) {
  fs.mkdirSync(dist, { recursive: true });
  for (const item of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, item.name);
    if (item.isDirectory()) transpileTree(from, path.join(dist, item.name));
    else if (item.isFile() && item.name.endsWith(".ts") && !item.name.endsWith(".d.ts")) {
      const code = nodeModule.stripTypeScriptTypes(fs.readFileSync(from, "utf8"), { mode: "transform" });
      fs.writeFileSync(path.join(dist, item.name.replace(/\.ts$/, ".js")), code);
    } else if (item.isFile() && item.name.endsWith(".mjs")) {
      fs.copyFileSync(from, path.join(dist, item.name));
    }
  }
}

// Keep the ordering in sync with paseo-plugin/shared/version.ts, which is standalone.
function compareSemver(a, b) {
  const parse = (value) => {
    const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value.trim());
    if (!match) return null;
    const pre = match[4]?.split(".") ?? [];
    return pre.some((id) => /^0\d+$/.test(id)) ? null : { core: match.slice(1, 4), pre };
  };
  const lexical = (x, y) => x === y ? 0 : x < y ? -1 : 1;
  const numeric = (x, y) => lexical(x.length, y.length) || lexical(x, y);
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) {
    const order = numeric(left.core[i], right.core[i]);
    if (order) return order;
  }
  if (!left.pre.length || !right.pre.length) return lexical(Number(!left.pre.length), Number(!right.pre.length));
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    const order = nx !== ny ? (nx ? -1 : 1) : nx ? numeric(x, y) : lexical(x, y);
    if (order) return order;
  }
  return lexical(left.pre.length, right.pre.length);
}

function buildCore(source, staging, nodeExecPath) {
  const assets = path.join(source, "assets");
  for (const file of ["CORE.md", "manifest.json"]) {
    if (!isFile(path.join(assets, "starter-pack", file))) throw new Error("Bundled starter-pack file missing: " + file);
  }
  const pkgPath = path.join(source, "package.json");
  const pkg = readJson(pkgPath);
  if (pkg.name !== "agent-evolver" || typeof pkg.version !== "string") throw new Error("Not an agent-evolver package");

  const dist = path.join(staging, "dist");
  const tsc = path.join(source, "node_modules", "typescript", "bin", "tsc");
  let installMethod;
  if (!entry(path.join(source, "src", "cli.ts")) && isFile(path.join(source, CLI_REL))) {
    fs.cpSync(path.join(source, "dist"), dist, { recursive: true });
    installMethod = "prebuilt";
  } else if (isFile(tsc)) {
    run(nodeExecPath, [tsc, "-p", path.join(source, "tsconfig.json"), "--outDir", dist], source, "TypeScript build");
    installMethod = "tsc";
  } else {
    try {
      transpileTree(path.join(source, "src"), dist);
      installMethod = "stripTypeScriptTypes";
    } catch (stripError) {
      // A transform syntax failure can be repaired by the full compiler.
      // Install only in a disposable copy, never into the checkout.
      const copy = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-build-"));
      try {
        for (const file of ["package.json", "package-lock.json", "tsconfig.json", "src"]) {
          fs.cpSync(path.join(source, file), path.join(copy, file), { recursive: true });
        }
        const npm = pathExecutable("npm");
        if (!npm) throw new Error("npm is not available on PATH");
        run(npm, ["ci", "--ignore-scripts"], copy, "npm ci");
        run(npm, ["run", "build"], copy, "npm build");
        fs.cpSync(path.join(copy, "dist"), dist, { recursive: true });
        installMethod = "npm";
      } catch (error) {
        throw new Error("Offline TypeScript transform failed (" + errorMessage(stripError) +
          ") and the isolated npm build failed (" + errorMessage(error) + ")");
      } finally {
        fs.rmSync(copy, { recursive: true, force: true });
      }
    }
  }

  if (!isFile(path.join(staging, CLI_REL))) throw new Error("Build did not produce dist/cli.js");
  fs.copyFileSync(pkgPath, path.join(staging, "package.json"));
  fs.cpSync(assets, path.join(staging, "assets"), { recursive: true });
  if (!IS_WINDOWS) fs.chmodSync(path.join(staging, CLI_REL), 0o755);
  return { packageVersion: pkg.version, installMethod };
}

function readInstallMeta(layout) {
  if (!realChildDirectory(layout.evolverHome, layout.coreDir) || !isFile(layout.metaPath)) return null;
  try {
    const meta = readJson(layout.metaPath);
    return meta?.schemaVersion === 1 && typeof meta.coreDir === "string" && samePath(meta.coreDir, layout.coreDir) &&
      typeof meta.cliEntryPath === "string" && samePath(meta.cliEntryPath, layout.cliEntryPath) ? meta : null;
  } catch { return null; }
}

function readManagedShims(layout, meta = readInstallMeta(layout)) {
  return Array.isArray(meta?.managedShims) ? meta.managedShims.filter((file) =>
    typeof file === "string" && path.isAbsolute(file) && path.basename(file) === SHIM_NAME) : [];
}

function isManagedShim(file, layout) {
  if (!isFile(file)) return false;
  const lines = fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/);
  if (lines.length !== 3) return false;
  const [header, marker, invocation] = lines;
  let target;
  if (IS_WINDOWS && header.toLowerCase() === "@echo off" && marker.toLowerCase() === "rem " + SHIM_MARKER) {
    target = /^"[^"\r\n]+" "([^"\r\n]+)" %\*$/.exec(invocation)?.[1]?.replaceAll("%%", "%");
  } else if (!IS_WINDOWS && header === "#!/bin/sh" && marker === "# " + SHIM_MARKER) {
    target = /^exec '((?:[^'\r\n]|'\\'')*)' '((?:[^'\r\n]|'\\'')*)' "\$@"$/.exec(invocation)?.[2]?.replaceAll("'\\''", "'");
  }
  return Boolean(target && path.isAbsolute(target) && samePath(target, layout.cliEntryPath));
}

function writeAtomic(file, body, mode) {
  const pending = path.join(path.dirname(file), "." + path.basename(file) + "." + randomUUID());
  try {
    fs.writeFileSync(pending, body, { flag: "wx", mode });
    fs.renameSync(pending, file);
  } finally {
    if (isFile(pending)) fs.unlinkSync(pending);
  }
}

function createShim(layout, nodeExecPath, warnings) {
  const { shimPath, cliEntryPath, binDir } = layout;
  fs.mkdirSync(binDir, { recursive: true });
  const quotePosix = (value) => "'" + value.replace(/'/g, "'\\''") + "'";
  // The batch file itself retains cmd.exe's native line endings.
  const quoteCmd = (value) => '"' + value.replace(/%/g, "%%") + '"';
  const body = IS_WINDOWS
    ? "@echo off\r\nrem " + SHIM_MARKER + "\r\n" + quoteCmd(nodeExecPath) + " " + quoteCmd(cliEntryPath) + " %*\r\n"
    : "#!/bin/sh\n# " + SHIM_MARKER + "\nexec " + quotePosix(nodeExecPath) + " " + quotePosix(cliEntryPath) + ' "$@"\n';
  const pending = path.join(binDir, "." + SHIM_NAME + "." + randomUUID());
  try {
    fs.writeFileSync(pending, body, { flag: "wx", mode: 0o755 });
    if (entry(shimPath)) {
      if (!isManagedShim(shimPath, layout)) {
        warnings.push("Existing unmanaged shim left untouched: " + shimPath);
        return false;
      }
      fs.renameSync(pending, shimPath);
    } else {
      // Publish without overwriting a user's file created in the meantime.
      try { fs.linkSync(pending, shimPath); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        warnings.push("Shim appeared during installation and was left untouched: " + shimPath);
        return false;
      }
    }
    return true;
  } finally {
    if (isFile(pending)) fs.unlinkSync(pending);
  }
}

function requirePaseo(options) {
  if (!options["with-paseo"]) return null;
  const executable = pathExecutable("paseo");
  if (!executable) throw new Error("--with-paseo requires the paseo executable on PATH");
  return executable;
}

function hasPaseoPlugin(executable) {
  return run(executable, ["plugin", "ls", "--quiet"], undefined, "Paseo plugin list")
    .split(/\r?\n/).some((line) => line.trim() === PLUGIN_ID);
}

function installPaseo(executable, source) {
  const local = path.join(source.sourceDir, "paseo-plugin");
  const remoteSource = (source.source.startsWith("git:") ? source.source : "git:" + source.source) + ":paseo-plugin";
  const sourceArgs = source.remote ? [remoteSource] : [local];
  if (!source.remote && !isFile(path.join(local, "paseo-plugin.json"))) throw new Error("Paseo plugin not found in source: " + local);
  if (!hasPaseoPlugin(executable)) run(executable, ["plugin", "install", "--id", PLUGIN_ID, ...sourceArgs], undefined, "Paseo plugin install");
  else if (source.remote) run(executable, ["plugin", "update", PLUGIN_ID, "--yes"], undefined, "Paseo plugin update");
  run(executable, ["plugin", "reload", PLUGIN_ID], undefined, "Paseo plugin reload");
  if (!hasPaseoPlugin(executable)) throw new Error("Paseo did not list the agent-evolver plugin after installation");
}

export async function installCore(options = {}) {
  if (options.pack && options["seed-pack"] === true) throw new Error("--pack cannot be combined with --seed-pack");
  const layout = resolveLayout(options);
  const { evolverHome } = layout;
  if (options["upgrade-install-id"] && (!options["upgrade-version"] || !isRealDirectory(evolverHome))) {
    throw new Error("Managed core upgrade requires an existing installation and target version");
  }
  if (entry(evolverHome) && !isRealDirectory(evolverHome)) {
    throw new Error("Refusing to install into a linked or non-directory evolver home: " + evolverHome);
  }
  const nodeExecPath = resolveStandaloneNode(evolverHome);
  const paseo = requirePaseo(options);
  const source = openSource(options.source);
  try {
    const realHome = prospectiveRealPath(evolverHome);
    const realCore = path.join(realHome, "core");
    const willWrite = [realHome, prospectiveRealPath(layout.homeDir), prospectiveRealPath(path.join(realHome, "pack"))];
    if (options.shim !== false) willWrite.push(prospectiveRealPath(layout.binDir));
    if (willWrite.some((dir) => path.relative(source.sourceDir, dir) === "" || inside(source.sourceDir, dir)) ||
      path.relative(realCore, source.sourceDir) === "" || inside(realCore, source.sourceDir)) {
      throw new Error("Installation must not replace or write inside the source checkout");
    }
    fs.mkdirSync(evolverHome, { recursive: true });
    return await withLifecycleFileLock(evolverHome, () => installFromSource(layout, source, paseo, options, nodeExecPath));
  } finally {
    if (source.clone) fs.rmSync(source.clone, { recursive: true, force: true });
  }
}

function installFromSource(layout, source, paseo, options, nodeExecPath) {
  const { evolverHome, coreDir, cliEntryPath, metaPath, shimPath } = layout;
  if (!isRealDirectory(evolverHome)) throw new Error("Refusing to install into a linked or non-directory evolver home: " + evolverHome);
  const configured = configuredPack(layout);
  const requested = options.pack && !REMOTE_URL.test(options.pack) && !SCP_SOURCE.test(options.pack)
    ? expandHomePath(options.pack, layout.homeDir) : undefined;
  const realCore = path.join(fs.realpathSync(evolverHome), "core");
  for (const pack of [configured, requested]) assertPackOutsideCore(pack, realCore);
  if (configured) {
    const realPack = prospectiveRealPath(configured);
    if (samePath(source.sourceDir, realPack) || inside(source.sourceDir, realPack)) {
      throw new Error("Installation must not replace or write inside the source checkout");
    }
  }
  const hadCore = Boolean(entry(coreDir));
  const previousMeta = readInstallMeta(layout);
  if (hadCore && !previousMeta) throw new Error("Refusing to replace unowned core directory: " + coreDir);
  const upgradeInstallId = options["upgrade-install-id"];
  const upgradeVersion = options["upgrade-version"];
  if (upgradeInstallId || upgradeVersion) {
    const manifest = path.join(coreDir, "package.json");
    const installed = isFile(manifest) ? readJson(manifest)?.version : undefined;
    if (!upgradeInstallId || !upgradeVersion || previousMeta?.installId !== upgradeInstallId ||
        !isFile(path.join(evolverHome, "config.json")) ||
        typeof installed !== "string" || compareSemver(installed, upgradeVersion) !== -1) {
      throw new Error("Managed core changed or is no longer eligible for automatic upgrade");
    }
  }
  let work;
  let keepBackup = false;
  try {
    work = fs.mkdtempSync(path.join(evolverHome, ".core-install-"));
    const staging = path.join(work, "staging");
    const backup = path.join(work, "backup");
    fs.mkdirSync(staging);
    const built = buildCore(source.sourceDir, staging, nodeExecPath);
    if (upgradeVersion && built.packageVersion !== upgradeVersion) {
      throw new Error("Core source version does not match the automatic upgrade target");
    }
    if (hadCore && !options["allow-downgrade"]) {
      const manifest = path.join(coreDir, "package.json");
      const installedVersion = previousMeta.packageVersion ?? (isFile(manifest) ? readJson(manifest)?.version : undefined);
      if (typeof installedVersion === "string" && compareSemver(installedVersion, built.packageVersion) === 1) {
        throw new Error("Refusing to downgrade agent-evolver from " + installedVersion + " to " + built.packageVersion +
          ". Pass --allow-downgrade to allow downgrading without resetting configuration.");
      }
    }
    const meta = {
      schemaVersion: 1, installId: randomUUID(), installedAt: new Date().toISOString(), ...built,
      source: sourceLabel(source.source), coreDir, cliEntryPath, nodeExecPath,
      managedShims: readManagedShims(layout, previousMeta).filter((file) => isManagedShim(file, layout)),
    };
    fs.writeFileSync(path.join(staging, path.basename(metaPath)), JSON.stringify(meta, null, 2) + "\n");
    const prevShimStat = options.shim !== false ? entry(shimPath) : undefined;
    const prevShimBody = options.shim !== false && isManagedShim(shimPath, layout) ? fs.readFileSync(shimPath) : null;
    const configFile = path.join(evolverHome, "config.json");
    const hadConfigBefore = Boolean(entry(configFile));
    const prevConfig = isFile(configFile) ? { body: fs.readFileSync(configFile), mode: entry(configFile).mode } : null;
    const runtimeFile = path.join(evolverHome, "private", "runtime.json");
    const hadRuntimeBefore = Boolean(entry(runtimeFile));
    const prevRuntime = hadCore && realChildDirectory(evolverHome, path.dirname(runtimeFile)) && isFile(runtimeFile)
      ? { body: fs.readFileSync(runtimeFile), mode: entry(runtimeFile).mode } : null;
    const packTarget = hadCore && options.pack ? (options.force ? path.join(evolverHome, "pack") : configured ?? path.join(evolverHome, "pack")) : undefined;
    const hadPackBefore = Boolean(packTarget && entry(packTarget));
    let packBackup;
    let packRealPath;
    if (packTarget) {
      assertPackOutsideCore(packTarget, realCore);
      if (overlaps(packTarget, source.sourceDir)) throw new Error("Installation must not replace or write inside the source checkout");
      if (hadPackBefore && isRealDirectory(packTarget)) {
        packRealPath = prospectiveRealPath(packTarget);
        packBackup = path.join(work, "pack-backup");
        fs.cpSync(packTarget, packBackup, { recursive: true, verbatimSymlinks: true });
      }
    }
    if (!isRealDirectory(evolverHome) || Boolean(entry(coreDir)) !== hadCore || (hadCore && !readInstallMeta(layout))) {
      throw new Error("Installation ownership changed while building; refusing to replace core directory: " + coreDir);
    }
    if (hadCore) fs.renameSync(coreDir, backup);
    try {
      fs.renameSync(staging, coreDir);
    } catch (error) {
      if (hadCore) {
        try { fs.renameSync(backup, coreDir); }
        catch { keepBackup = true; throw new Error("Core swap and restore failed; previous core remains at " + backup, { cause: error }); }
      }
      throw error;
    }

    const warnings = [];
    let shimInstalled = false;
    function rollbackCoreAndShim() {
      if (readInstallMeta(layout)?.installId !== meta.installId) {
        keepBackup = hadCore;
        throw new Error("Installation rollback refused: core ownership changed; left untouched: " + coreDir +
          (hadCore ? "; previous core remains at " + backup : ""));
      }
      const failures = [];
      try {
        if (entry(coreDir)) fs.rmSync(coreDir, { recursive: true });
        if (hadCore) fs.renameSync(backup, coreDir);
      } catch (error) {
        keepBackup = hadCore;
        failures.push(hadCore ? "previous core remains at " + backup : errorMessage(error));
      }
      try {
        if (prevShimBody !== null) writeAtomic(shimPath, prevShimBody, prevShimStat.mode);
        else if (!prevShimStat && shimInstalled && isManagedShim(shimPath, layout)) fs.unlinkSync(shimPath);
      } catch (error) { failures.push("shim restore: " + errorMessage(error)); }
      try {
        if (prevRuntime !== null) {
          if (!realChildDirectory(evolverHome, path.dirname(runtimeFile))) throw new Error("runtime directory is no longer safe");
          writeAtomic(runtimeFile, prevRuntime.body, prevRuntime.mode);
        } else if (!hadRuntimeBefore && realChildDirectory(evolverHome, path.dirname(runtimeFile)) && isFile(runtimeFile)) {
          fs.unlinkSync(runtimeFile);
        }
      } catch (error) { failures.push("runtime restore: " + errorMessage(error)); }
      try {
        if (hadCore) {
          if (!isRealDirectory(evolverHome)) throw new Error("configuration directory is no longer safe");
          if (prevConfig !== null) writeAtomic(configFile, prevConfig.body, prevConfig.mode);
          else if (!hadConfigBefore && isFile(configFile)) fs.unlinkSync(configFile);
        }
      } catch (error) { failures.push("config restore: " + errorMessage(error)); }
      if (packTarget) {
        try {
          if (packBackup) {
            if ((entry(packTarget) && !isRealDirectory(packTarget)) ||
                path.relative(packRealPath, prospectiveRealPath(packTarget)) !== "") {
              throw new Error("pack location changed; previous pack remains at " + packBackup);
            }
            if (isRealDirectory(packTarget)) fs.rmSync(packTarget, { recursive: true, force: true });
            fs.mkdirSync(path.dirname(packTarget), { recursive: true });
            fs.cpSync(packBackup, packTarget, { recursive: true, verbatimSymlinks: true });
          } else if (!hadPackBefore && realChildDirectory(evolverHome, packTarget)) {
            fs.rmSync(packTarget, { recursive: true, force: true });
          }
        } catch (error) {
          if (packBackup) keepBackup = true;
          failures.push("pack restore: " + errorMessage(error));
        }
      }
      if (failures.length) throw new Error("Installation rollback incomplete: " + failures.join("; "));
      if (packBackup && isFile(cliEntryPath)) {
        const repair = spawn(nodeExecPath, [cliEntryPath, "sync", "--evolver-home", evolverHome, "--no-pull", "--force"],
          undefined, standaloneNodeEnvironment());
        if (repair.status !== 0) warnings.push("Restored the previous pack, but syncing it to deployed targets failed.");
      }
    }
    const initArgs = ["--verify"];
    if (options.force) initArgs.push("--force");
    if (options.pack) initArgs.push("--pack", options.pack);
    else if (options["seed-pack"] !== false) initArgs.push("--seed-pack");
    if (options.sync === false) initArgs.push("--no-sync");
    // An upgrade must pass Doctor before changing tasks. Refresh existing entries separately below.
    if (hadCore || options.scheduler === false) initArgs.push("--no-scheduler");
    let init;
    try {
      shimInstalled = options.shim !== false && createShim(layout, nodeExecPath, warnings);
      if (shimInstalled && !meta.managedShims.some((file) => samePath(file, shimPath))) {
        meta.managedShims.push(shimPath);
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
      }
      const outcome = invokeCore(layout, nodeExecPath, "init", initArgs);
      init = outcome.output;
      warnings.push(...outcome.warnings);
    } catch (error) {
      try { rollbackCoreAndShim(); }
      catch (rollbackError) { throw new Error(errorMessage(error) + "; " + errorMessage(rollbackError), { cause: error }); }
      if (warnings.length) throw Object.assign(new Error(errorMessage(error), { cause: error }), { warnings });
      throw error;
    }
    if (hadCore && !init.ok) {
      rollbackCoreAndShim();
      warnings.push("Upgrade verification failed; restored previous core.");
      return { ok: false, ...meta, rolledBack: true, shimPath: prevShimBody !== null ? shimPath : null, doctor: init.doctor, init, warnings };
    }
    if (hadCore && init.ok && options.scheduler !== false) {
      try {
        const refresh = invokeCore(layout, nodeExecPath, "scheduler", ["refresh-existing"]);
        if (refresh.output.ok !== true || typeof refresh.output.backend !== "string") {
          throw new Error("未收到有效的定时任务刷新结果");
        }
        warnings.push(...refresh.warnings, ...(Array.isArray(refresh.output.warnings) ? refresh.output.warnings : []));
        init.scheduler = refresh.output.backend !== "none" ? "已刷新已有定时任务，保留启停状态" :
          refresh.output.warnings?.length ? "未更新定时任务，详见警告" : "未发现已有定时任务";
      } catch (error) {
        init.scheduler = "未能确认定时任务刷新，详见警告";
        warnings.push("核心已升级，但定时任务刷新未完成。详情：" + errorMessage(error));
      }
    }
    if (paseo && init.ok) installPaseo(paseo, source);
    return { ok: init.ok, ...meta, shimPath: shimInstalled ? shimPath : null, doctor: init.doctor, init, warnings };
  } finally {
    if (work && !keepBackup) fs.rmSync(work, { recursive: true, force: true });
  }
}

function requestedDeletion(options) {
  const purge = options.purge === true;
  for (const item of ["config", "data"]) {
    if (options["keep-" + item] && options["delete-" + item]) {
      throw new Error("--keep-" + item + " cannot be combined with --delete-" + item);
    }
    if (purge && options["keep-" + item]) throw new Error("--purge cannot be combined with --keep-" + item);
  }
  return {
    deleteConfig: purge || options["delete-config"] === true,
    deleteData: purge || options["delete-data"] === true,
    explicit: ["purge", "keep-config", "keep-data", "delete-config", "delete-data"].some((key) => Object.hasOwn(options, key)),
  };
}

async function promptDeletion() {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const yes = (value, defaultYes) => value.trim() === "" ? defaultYes : /^y(?:es)?$/i.test(value.trim());
    // Only explicitly declining "keep" authorizes configuration removal.
    const keep = await prompt.question("Keep configuration? [Y/n] ");
    const data = await prompt.question("Delete private data and the default pack? [y/N] ");
    return { deleteConfig: /^n(?:o)?$/i.test(keep.trim()), deleteData: yes(data, false) };
  } finally {
    prompt.close();
  }
}

function fallbackCleanup(layout, { deleteConfig, deleteData }) {
  const { evolverHome } = layout;
  const warnings = [];
  if (entry(evolverHome) && !isRealDirectory(evolverHome)) {
    const error = unsafeHomeWarning(evolverHome);
    return { ok: false, error, configRemoved: false, dataRemoved: false, removedDataPaths: [], preservedPaths: [evolverHome], warnings: [error] };
  }
  const configFile = path.join(layout.evolverHome, "config.json");
  const dataDirs = ["private", "pack"].map((name) => path.join(layout.evolverHome, name));
  const customPack = isFile(configFile) ? configuredPack(layout) : undefined;

  let configRemoved = false;
  const config = entry(configFile);
  if (deleteConfig && isRealDirectory(evolverHome) && (config?.isFile() || config?.isSymbolicLink())) {
    fs.unlinkSync(configFile);
    configRemoved = true;
  }
  const removedDataPaths = [];
  if (deleteData) {
    for (const dir of dataDirs) {
      if (!realChildDirectory(layout.evolverHome, dir)) continue;
      fs.rmSync(dir, { recursive: true });
      removedDataPaths.push(dir);
    }
  }
  const preservedPaths = [...new Set([configFile, ...dataDirs, customPack].filter(Boolean))].filter(entry);
  return { ok: true, configRemoved, dataRemoved: removedDataPaths.length > 0, removedDataPaths, preservedPaths, warnings };
}

export async function uninstallCore(options = {}) {
  let deletion = requestedDeletion(options);
  const paseo = requirePaseo(options);
  if (!deletion.explicit && !options.yes && !options.json && process.stdin.isTTY && process.stdout.isTTY) {
    deletion = await promptDeletion();
  }
  const layout = resolveLayout(options);
  const { coreDir, evolverHome } = layout;
  if (entry(evolverHome) && !isRealDirectory(evolverHome)) {
    return { ...fallbackCleanup(layout, deletion), coreDir, coreRemoved: false, removedShims: [], fallback: true };
  }
  if (!isRealDirectory(evolverHome)) return uninstallInstalledCore(layout, deletion, paseo, options);
  const result = await withLifecycleFileLock(evolverHome, () => uninstallInstalledCore(layout, deletion, paseo, options));
  if (result.ok && deletion.deleteConfig && deletion.deleteData) tryRemoveEmpty(evolverHome);
  return result;
}

const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");

function uninstallInstalledCore(layout, deletion, paseo, options) {
  const { coreDir, evolverHome, cliEntryPath, shimPath } = layout;
  if (entry(evolverHome) && !isRealDirectory(evolverHome)) {
    return { ...fallbackCleanup(layout, deletion), coreDir, coreRemoved: false, removedShims: [], fallback: true };
  }
  const customPack = configuredPack(layout);
  assertPackOutsideCore(customPack, coreDir);
  const ownedMeta = readInstallMeta(layout);
  const cliAvailable = ownedMeta !== null &&
    realChildDirectory(coreDir, path.dirname(cliEntryPath)) && isFile(cliEntryPath);
  const shims = [...new Set([shimPath, ...readManagedShims(layout, ownedMeta)])];
  const args = options.purge ? ["--purge"] : [
    deletion.deleteConfig ? "--delete-config" : "--keep-config",
    deletion.deleteData ? "--delete-data" : "--keep-data",
  ];
  const warnings = [];
  let fallback = !cliAvailable;
  let output;
  if (cliAvailable) {
    const configFile = path.join(evolverHome, "config.json");
    const configBefore = entry(configFile);
    const hadConfigBefore = Boolean(configBefore);
    const existingData = ["private", "pack"].map((name) => path.join(evolverHome, name))
      .filter((dir) => realChildDirectory(evolverHome, dir));
    let result;
    try {
      result = invokeCore(layout, resolveStandaloneNode(layout.evolverHome), "uninstall", args);
    } catch (error) {
      const removed = existingData.filter((dir) => !entry(dir));
      if (hadConfigBefore && !entry(configFile)) removed.unshift(configFile);
      if (removed.length) {
        throw new Error(errorMessage(error) + " (note: observed removed before failure: " + removed.join(", ") + ")", { cause: error });
      }
      throw error;
    }
    if (!result.output.ok) throw new Error("Installed core did not complete uninstall");
    output = result.output;
    warnings.push(...result.warnings, ...(isStringArray(output.warnings) ? output.warnings : []));
    const configGone = hadConfigBefore && !entry(configFile);
    const removedData = existingData.filter((dir) => !entry(dir));
    const reportedData = output.removedDataPaths;
    const dataMatches = isStringArray(reportedData) && output.dataRemoved === (reportedData.length > 0) &&
      removedData.every((dir) => reportedData.some((reported) => samePath(dir, reported))) &&
      reportedData.every((dir) => removedData.some((removed) => samePath(removed, dir)));
    if (typeof output.configRemoved !== "boolean" || typeof output.dataRemoved !== "boolean" ||
        !isStringArray(output.preservedPaths) || !dataMatches || output.configRemoved !== configGone ||
        (!deletion.deleteConfig && configGone) ||
        (deletion.deleteConfig && (configBefore?.isFile() || configBefore?.isSymbolicLink()) && !configGone) ||
        (deletion.deleteData && existingData.some(entry))) {
      const cleanup = fallbackCleanup(layout, deletion);
      const removedDataPaths = [...new Set([...removedData, ...cleanup.removedDataPaths])];
      output = { ...output, ...cleanup, configRemoved: cleanup.configRemoved || (hadConfigBefore && !entry(configFile)),
        removedDataPaths, dataRemoved: removedDataPaths.length > 0 };
      if (!deletion.deleteConfig && configGone) warnings.push("Installed legacy core removed config.json before reporting retention.");
      warnings.push(...cleanup.warnings, "Installed core did not report config/data retention; applied installer cleanup.");
      fallback = true;
    }
  } else {
    output = fallbackCleanup(layout, deletion);
    warnings.push(...output.warnings, "Installed CLI not available or its ownership could not be verified; target and scheduler cleanup could not run.");
  }

  if (paseo && hasPaseoPlugin(paseo)) {
    run(paseo, ["plugin", "remove", PLUGIN_ID], undefined, "Paseo plugin removal");
    if (hasPaseoPlugin(paseo)) throw new Error("Paseo still lists the agent-evolver plugin after removal");
  }
  const removedShims = [];
  const preservedPaths = new Set(output.preservedPaths);
  if (customPack && entry(customPack)) preservedPaths.add(customPack);
  // A shim can outlive a removed core, but a present unowned core is not ours to manage.
  const canRemoveShims = ownedMeta !== null || !entry(coreDir);
  for (const file of shims) {
    if (!entry(file)) continue;
    if (canRemoveShims && isManagedShim(file, layout)) {
      fs.unlinkSync(file);
      removedShims.push(file);
    } else {
      preservedPaths.add(file);
      warnings.push("Existing unmanaged shim left untouched: " + file);
    }
  }
  for (const dir of new Set(removedShims.map((file) => path.dirname(file)))) tryRemoveEmpty(dir);
  let coreRemoved = false;
  if (entry(coreDir)) {
    if (!options["keep-core"] && ownedMeta !== null && readInstallMeta(layout) !== null) {
      fs.rmSync(coreDir, { recursive: true });
      coreRemoved = true;
    } else {
      preservedPaths.add(coreDir);
      if (!options["keep-core"]) warnings.push("Core ownership could not be verified; left untouched: " + coreDir);
    }
  }
  return { ...output, coreDir, coreRemoved, removedShims, preservedPaths: [...preservedPaths], warnings, fallback };
}

const common = ["json", "yes", "with-paseo", "help"];
const booleans = {
  install: new Set([...common, "force", "allow-downgrade", "seed-pack", "sync", "scheduler", "shim"]),
  uninstall: new Set([...common, "delete-config", "delete-data", "keep-config", "keep-data", "purge", "keep-core"]),
};
const values = {
  install: new Set(["source", "evolver-home", "bin-dir", "pack", "upgrade-install-id", "upgrade-version"]),
  uninstall: new Set(["evolver-home", "bin-dir"]),
};

function parseOptions(action, argv) {
  const options = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] === "-h" ? "--help" : argv[i];
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const key = flag.slice(2);
    if (!flag.startsWith("--")) throw new Error("Unexpected argument: " + flag);
    if (values[action].has(key)) {
      const value = equals < 0 ? argv[++i] : arg.slice(equals + 1);
      if (!value || (equals < 0 && value.startsWith("--"))) throw new Error(flag + " requires a value");
      options[key] = value;
    } else if (equals < 0 && booleans[action].has(key)) options[key] = true;
    else if (equals < 0 && ["no-shim", "no-seed-pack", "no-sync", "no-scheduler"].includes(key) &&
        booleans[action].has(key.slice(3))) options[key.slice(3)] = false;
    else throw new Error("Unknown option: " + flag);
  }
  return options;
}

export async function runInstallerCli(action, argv = process.argv.slice(2)) {
  const jsonRequested = argv.includes("--json");
  try {
    if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Node.js 24 or newer is required");
    const options = parseOptions(action, argv);
    if (options.help) {
      const shared = "  --evolver-home <dir> --bin-dir <dir> --with-paseo --json --yes --help\n";
      const lifecycle = action === "install"
        ? "  --source <dir-or-git-url> --pack <source> | --seed-pack | --no-seed-pack\n  --allow-downgrade --force --no-sync --no-scheduler --no-shim\n"
        : "  --keep-config | --delete-config  --keep-data | --delete-data  --purge  --keep-core\n  Defaults to keeping configuration and data.\n";
      process.stdout.write("Usage: node scripts/" + action + ".mjs [options]\n" + shared + lifecycle);
      return;
    }
    const result = await (action === "install" ? installCore(options) : uninstallCore(options));
    if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    else {
      process.stdout.write((action === "install"
        ? (result.ok ? "Installed and verified " : "Installed but verification failed at ") + result.cliEntryPath
        : (result.ok ? "Uninstalled agent-evolver from " : "Did not uninstall agent-evolver from ") + result.coreDir) + "\n");
      for (const check of result.doctor?.checks ?? []) {
        if (check.status === "fail") process.stderr.write("Verification failed: " + check.name + " - " + check.detail + "\n");
      }
      for (const message of result.warnings) process.stderr.write("Warning: " + message + "\n");
    }
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    const message = errorMessage(error);
    const warnings = isStringArray(error?.warnings) ? error.warnings : [];
    if (jsonRequested) process.stdout.write(JSON.stringify({ ok: false, error: message, ...(warnings.length ? { warnings } : {}) }, null, 2) + "\n");
    else {
      process.stderr.write("Error: " + message + "\n");
      for (const warning of warnings) process.stderr.write("Warning: " + warning + "\n");
    }
    process.exitCode = 1;
  }
}
