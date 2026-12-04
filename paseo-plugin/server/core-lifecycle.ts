import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  evolverCoreInstallRpc, evolverCoreUninstallRpc,
  type CoreAutoUpgrade, type EvolverCoreInstallInput, type EvolverCoreInstallResult,
  type EvolverCoreUninstallInput, type EvolverCoreUninstallResult,
} from "../shared/contracts.ts";
import { compareSemver, pluginVersion } from "../shared/version.ts";
import { asString, asStringArray, capText, errorMessage, expandHome, isFile, isRecord, readLooseConfig, readManifest } from "./bridge-fs.ts";
import { coreVersion, resolveCliEntry, resolveCliInvocation, resolveDataHome, unwrapWindowsCmdShim } from "./cli-process.ts";
import type { EvolverBridgeOptions } from "./types.ts";

export interface EvolverCoreLifecycleOptions extends EvolverBridgeOptions {
  binDir?: string;
  /** Explicit source checkout directories for development and tests only. */
  sourceModuleDirs?: readonly string[];
  runSourceGit?: (args: string[]) => Promise<void>;
}

const REPOSITORY = "https://github.com/mshuyan-paseo/agent-evolver.git";
const TIMEOUT_MS = 180_000;
const LOCK_WAIT_MS = 15_000;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_GIT_STDERR_BYTES = 16 * 1024;
const SHIM_MARKER = "agent-evolver-managed-shim";
const IS_WINDOWS = process.platform === "win32";
const REMOTE_URL = /^(?:https?|ssh|git|file):\/\//i;
const SCP_SOURCE = /^[^/\\\s]+@[^/\\:\s]+:[^\s]+$/;

let lifecycleQueue = Promise.resolve();

class LifecycleStopError extends Error {}

/** Install and uninstall share a queue, including when they resolve to the same home via different paths. */
function withLifecycleLock<T>(work: () => Promise<T>): Promise<T> {
  const operation = lifecycleQueue.then(work);
  lifecycleQueue = operation.then(() => {}, () => {});
  return operation;
}

function siblingScript(action: "install" | "uninstall", directories: readonly string[] | undefined): string | undefined {
  for (const dir of directories ?? []) {
    for (let depth = 0; depth <= 4; depth++) {
      const root = path.resolve(dir, ...Array<string>(depth).fill(".."));
      const script = path.join(root, "scripts", action + ".mjs");
      if (isFile(script) && (action === "uninstall" ||
        (isFile(path.join(root, "src", "cli.ts")) && isFile(path.join(root, "assets", "starter-pack", "CORE.md"))))) {
        return script;
      }
    }
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(-pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

type LockOwner = { pid: number; token: string; createdAt: number };

function readLock(lockPath: string): LockOwner | null {
  try {
    if (!existingEntry(lockPath)?.isFile()) return null;
    const owner: Partial<LockOwner> | null = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    return typeof owner?.pid === "number" && Number.isInteger(owner.pid) && owner.pid > 0 && owner.pid <= 0x7fffffff &&
      typeof owner.token === "string" && owner.token.length > 0 && typeof owner.createdAt === "number" &&
      Number.isFinite(owner.createdAt) ? { pid: owner.pid, token: owner.token, createdAt: owner.createdAt } : null;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function sameLockEntry(before: fs.Stats, after?: fs.Stats): boolean {
  return Boolean(after?.isFile() && before.dev === after.dev && before.ino === after.ino &&
    before.birthtimeMs === after.birthtimeMs && before.mtimeMs === after.mtimeMs);
}

function unlinkIfPresent(file: string): void {
  try { fs.unlinkSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

// Keep the on-disk lock protocol in sync with scripts/lib/installer.mjs.
function reapStaleLock(lockPath: string): void {
  const stat = existingEntry(lockPath);
  if (!stat?.isFile()) return;
  const owner = readLock(lockPath);
  if (owner ? pidAlive(owner.pid) : Date.now() - stat.mtimeMs < 250) return;

  const reapPath = lockPath + ".reap";
  const reapToken = randomUUID();
  let fd: number;
  try { fd = fs.openSync(reapPath, "wx", 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stat = existingEntry(reapPath);
    if (!stat?.isFile()) return;
    const owner = readLock(reapPath);
    if (owner ? pidAlive(owner.pid) : Date.now() - stat.mtimeMs < 250) return;
    if (sameLockEntry(stat, existingEntry(reapPath)) && (readLock(reapPath)?.token ?? null) === (owner?.token ?? null)) {
      try { unlinkIfPresent(reapPath); }
      catch (error) {
        if (!["EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    return;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: reapToken, createdAt: Date.now() }) + "\n");
    if (!sameLockEntry(stat, existingEntry(lockPath))) return;
    const currentOwner = readLock(lockPath);
    if ((owner ? currentOwner?.token === owner.token && !pidAlive(currentOwner.pid) : currentOwner === null) &&
        readLock(reapPath)?.token === reapToken) {
      unlinkIfPresent(lockPath);
    }
  } finally {
    try { fs.closeSync(fd); }
    finally { if (readLock(reapPath)?.token === reapToken) unlinkIfPresent(reapPath); }
  }
}

function publishLock(lockPath: string, body: string): boolean {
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
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV" && code !== "ENOSYS") throw error;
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
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

async function withLifecycleFileLock<T>(evolverHome: string, work: () => Promise<T>): Promise<T> {
  const lockPath = path.join(evolverHome, ".lifecycle.lock");
  const owner = { pid: process.pid, token: randomUUID(), createdAt: Date.now() };
  const body = JSON.stringify(owner) + "\n";
  const deadline = Date.now() + LOCK_WAIT_MS;
  const busy = () => new Error("另一项核心安装或卸载操作正在进行，请稍后重试");
  while (true) {
    const home = existingEntry(evolverHome);
    if (!home?.isDirectory() || home.isSymbolicLink()) throw new Error("等待核心锁期间安装位置发生变化，已停止操作");
    if (publishLock(lockPath, body)) {
      if (readLock(lockPath)?.token === owner.token) break;
      if (Date.now() >= deadline) throw busy();
      continue;
    }
    reapStaleLock(lockPath);
    if (Date.now() >= deadline) throw busy();
    await delay(50);
  }
  try { return await work(); }
  finally {
    if (readLock(lockPath)?.token === owner.token) unlinkIfPresent(lockPath);
  }
}

async function stopTree(pid: number): Promise<void> {
  if (IS_WINDOWS) {
    const systemRoot = process.env.SystemRoot;
    const taskkill = systemRoot ? path.join(systemRoot, "System32", "taskkill.exe") : "taskkill.exe";
    let startError: NodeJS.ErrnoException | undefined;
    let timedOut = false;
    const taskkillFailure = await new Promise<string | undefined>((resolve) => {
      const killer = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      const timer = setTimeout(() => {
        timedOut = true;
        try { killer.kill(); }
        catch { /* The fallback checks the original process independently. */ }
        killer.unref();
        resolve("超时");
      }, 5_000);
      killer.once("error", (error) => { startError = error; });
      killer.once("close", (code) => {
        clearTimeout(timer);
        if (timedOut) return;
        resolve(startError ? (startError.code ?? "无法启动") : code === 0 ? undefined : String(code));
      });
    });
    const unverifiedTree = timedOut || Boolean(startError);
    const waitForExit = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (pidAlive(pid) && Date.now() < deadline) await delay(40);
      return !pidAlive(pid);
    };
    if (await waitForExit(250)) {
      if (unverifiedTree) {
        throw new LifecycleStopError("无法确认核心操作进程树 " + pid + " 已终止（taskkill " + taskkillFailure + "）");
      }
      return;
    }
    try { process.kill(pid, "SIGKILL"); }
    catch { /* Confirm liveness independently, including access denied. */ }
    if (!await waitForExit(1000) || unverifiedTree) {
      throw new LifecycleStopError("无法终止核心操作进程 " + pid + "（taskkill " + (taskkillFailure ?? "退出后进程仍存活") + "）");
    }
    return;
  }
  if (!signalGroup(pid, "SIGTERM")) return;
  const waitForGroupExit = async (ms: number) => {
    const deadline = Date.now() + ms;
    while (signalGroup(pid, 0) && Date.now() < deadline) await delay(40);
    return !signalGroup(pid, 0);
  };
  if (!await waitForGroupExit(1500) && signalGroup(pid, "SIGKILL") && !await waitForGroupExit(1000)) {
    throw new LifecycleStopError("无法确认核心操作进程组 " + pid + " 已终止");
  }
}

function childOutput(
  command: string, args: string[], opts: EvolverCoreLifecycleOptions, label: string, readJson: boolean,
  windowsVerbatimArguments = false,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new Error(label + "已取消，请刷新状态确认实际结果"));
    const env: NodeJS.ProcessEnv = { ...process.env, AGENT_EVOLVER_TRIGGER: "paseo", GIT_TERMINAL_PROMPT: "0" };
    if (!readJson) {
      // Git and credential-manager tracing can print request headers and command lines.
      for (const key of Object.keys(env)) {
        if (/^(?:GIT_TRACE|GIT_CURL_VERBOSE$|GCM_TRACE)/i.test(key)) delete env[key];
      }
      env.LC_ALL = "C";
    }
    const child = spawn(command, args, {
      env: opts.evolverHome ? { ...env, AGENT_EVOLVER_HOME: resolveDataHome(opts.evolverHome) } : env,
      shell: false, windowsHide: true, detached: !IS_WINDOWS, windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let stderr = Buffer.alloc(0);
    let bytes = 0;
    let stopped: "abort" | "timeout" | "overflow" | undefined;
    let stopping: Promise<void> | undefined;
    let stopError: unknown;
    let exited = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let spawnError: NodeJS.ErrnoException | undefined;
    const destroyPipes = () => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(drainTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    const stoppedError = () => {
      if (stopError) return stopError;
      if (opts.signal?.aborted) return new Error(label + "已取消，请刷新状态确认实际结果");
      if (stopped === "timeout") return new Error(label + "超时，请刷新状态确认实际结果");
      if (stopped === "overflow") return new Error(label + "输出超出限制，请刷新状态确认实际结果");
    };
    const reap = () => {
      if (child.pid !== undefined) stopping ??= stopTree(child.pid).catch((error) => {
        stopError = error;
        // A surviving process might never emit close. Surface the stop failure
        // instead of hanging the lifecycle queue indefinitely.
        cleanup();
        destroyPipes();
        child.unref();
        reject(error);
      });
    };
    const guardPipeDrain = () => {
      if (!exited || !stopped || drainTimer) return;
      // Descendants may retain the inherited handles even after the child exits.
      drainTimer = setTimeout(() => {
        destroyPipes();
        void Promise.resolve(stopping).then(() => {
          cleanup();
          reject(stoppedError() ?? new Error(label + "未能确认输出流已关闭"));
        });
      }, 500);
    };
    const stop = (reason: NonNullable<typeof stopped>) => {
      if (stopped) return;
      stopped = reason;
      reap();
      guardPipeDrain();
    };
    const onAbort = () => stop("abort");
    const timer = setTimeout(() => stop("timeout"), opts.timeoutMs ?? TIMEOUT_MS);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopped) return;
      bytes += chunk.length;
      if (bytes > MAX_STDOUT_BYTES) stop("overflow");
      else chunks.push(chunk);
    });
    if (readJson) child.stderr.resume();
    else child.stderr.on("data", (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk.subarray(-MAX_GIT_STDERR_BYTES)]).subarray(-MAX_GIT_STDERR_BYTES);
    });
    child.once("error", (error: NodeJS.ErrnoException) => { spawnError = error; });
    child.once("exit", () => {
      exited = true;
      guardPipeDrain();
    });
    child.once("close", (code, signal) => {
      void (async () => {
        clearTimeout(timer);
        clearTimeout(drainTimer);
        if (!IS_WINDOWS && child.pid !== undefined && signalGroup(child.pid, 0)) reap();
        // On Windows wait for taskkill as well as close. On POSIX close alone
        // does not prove that a descendant which closed its pipes has stopped.
        await stopping;
        const error = stoppedError();
        if (error) throw error;
        if (readJson && !spawnError && !signal && code !== null) {
          try {
            const receipt: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
            if (code === 0 || (isRecord(receipt) && receipt.ok === false)) return receipt;
          } catch { /* Never expose the child command line or unstructured output. */ }
          throw new Error(label + "未返回有效的 JSON 结果");
        }
        if (code === 0 && !spawnError) return;
        const detail = readJson ? "" : spawnError?.code === "ENOENT" ? "找不到 Git 可执行文件" :
          stderr.toString("utf8").split(/\r?\n/).filter((line) => /^(?:fatal|error|ssh):\s/i.test(line))
            .slice(-4).join("\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
        throw Object.assign(new Error(label + "未完成（退出状态 " + String(spawnError?.code ?? code ?? signal ?? "未知") + "）" +
          (detail ? "：" + detail : "")),
          { exitCode: spawnError ? undefined : code });
      })().finally(cleanup).then(resolve, reject);
    });
  });
}

export function cleanDetail(value: string, sources: (string | undefined)[] = []): string {
  const variants = new Set<string>();
  for (const source of sources) {
    if (!source || source.length < 3) continue;
    variants.add(source);
    if (REMOTE_URL.test(source)) {
      try {
        const withoutAuth = new URL(source);
        withoutAuth.username = withoutAuth.password = withoutAuth.search = withoutAuth.hash = "";
        variants.add(withoutAuth.href);
      } catch { /* The literal source is still redacted. */ }
    } else if (!SCP_SOURCE.test(source)) {
      if (path.isAbsolute(source)) variants.add(pathToFileURL(source).href);
      if (IS_WINDOWS) {
        variants.add(source.replaceAll("/", "\\"));
        variants.add(source.replaceAll("\\", "/"));
      }
    }
  }
  const pattern = [...variants].sort((a, b) => b.length - a.length).map((source) => source.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|");
  const known = pattern ? new RegExp(pattern, IS_WINDOWS ? "gi" : "g") : null;
  return capText(value.split(/\r?\n/).map((line) => {
    if (/command failed:|\bspawn(?:sync)?(?:\s+|\s*\()/i.test(line)) return "子进程执行失败";
    const safe = line.replace(/\b(?:https?|ssh|git|file):\/\/(?:(?!(?:https?|ssh|git|file):\/\/)[^\s"<>])+/gi, (address: string, offset: number) => {
      const closingQuote = line[offset - 1] === "'" ? address.lastIndexOf("'") : -1;
      const suffix = closingQuote >= 0 && /^[,;:.)\]]*$/.test(address.slice(closingQuote + 1))
        ? address.slice(closingQuote) : /[,;:.)\]]+$/.exec(address)?.[0] ?? "";
      try {
        const url = new URL(address.slice(0, address.length - suffix.length));
        url.username = url.password = url.search = url.hash = "";
        return url.href + suffix;
      } catch { return "[来源地址]" + suffix; }
    });
    return (known ? safe.replace(known, "[来源地址]") : safe)
      .replace(/[\w.+%-]+@(?:\[[\da-f:%._-]+\]|[\w.-]+):[^\s'"<>]+/gi, "[来源地址]");
  }).join("\n"), 800);
}

function runSourceGit(args: string[], opts: EvolverCoreLifecycleOptions): Promise<void> {
  if (opts.signal?.aborted) return Promise.reject(new Error("已取消获取核心源码"));
  return opts.runSourceGit ? opts.runSourceGit(args) : childOutput("git", args, opts, "获取核心安装源", false).then(() => {});
}

async function cloneReleaseSource(temp: string, opts: EvolverCoreLifecycleOptions, allowDefaultFallback: boolean) {
  const tag = "v" + pluginVersion;
  const tagged = path.join(temp, "release");
  const unavailable = (cause: unknown) => new Error("无法获取核心 " + tag + " 源码：" + errorMessage(cause));
  try {
    await runSourceGit(["clone", "--depth", "1", "--branch", tag, "--", REPOSITORY, tagged], opts);
    // --branch also accepts branch names. A tag checkout must be detached.
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(fs.readFileSync(path.join(tagged, ".git", "HEAD"), "utf8").trim())) {
      throw new Error("核心源码未检出为发布标签");
    }
  } catch (error) {
    if (error instanceof LifecycleStopError) throw error;
    if (!allowDefaultFallback || opts.signal?.aborted) throw unavailable(error);
    // Git uses exit 2 for no matching refs. Network/auth/spawn failures do not prove the tag is missing.
    let missing = false;
    try {
      await runSourceGit(["ls-remote", "--exit-code", "--refs", "--", REPOSITORY, "refs/tags/" + tag], opts);
    } catch (probeError) {
      if (probeError instanceof LifecycleStopError) throw probeError;
      missing = isRecord(probeError) && probeError.exitCode === 2;
      if (!missing) throw unavailable(probeError);
    }
    if (!missing || opts.signal?.aborted) throw unavailable(error);
    const fallback = path.join(temp, "default");
    await runSourceGit(["clone", "--depth", "1", "--", REPOSITORY, fallback], opts);
    return fallback;
  }
  if (readManifest(path.join(tagged, "package.json"))?.version !== pluginVersion) {
    throw new Error("核心 " + tag + " 源码的包版本与插件不一致。");
  }
  return tagged;
}

function installFailure(evolverHome: string, error: string): EvolverCoreInstallResult {
  return {
    ok: false, installedVersion: null, cliPath: null, evolverHome, coreDir: null, shimPath: null,
    packVersion: null, syncedTargets: [], scheduler: null, doctor: null, warnings: [], error,
  };
}

export function installOrUpdateCore(input: EvolverCoreInstallInput, opts: EvolverCoreLifecycleOptions = {}): Promise<EvolverCoreInstallResult> {
  return withLifecycleLock(() => installCoreLocked(input, opts));
}

function upgradeState(state: CoreAutoUpgrade["state"], from: string | null, details: Pick<CoreAutoUpgrade, "reason" | "error"> = {}): CoreAutoUpgrade {
  return { state, from, to: pluginVersion, ...details, at: new Date().toISOString() };
}

export function planCoreAutoUpgrade(facts: {
  cliFound: boolean; managed: boolean; installed: string | null; sourceFound: boolean; sourceVersion: string | null; target: string;
}) {
  const order = facts.installed ? compareSemver(facts.installed, facts.target) : null;
  const reason = !facts.cliFound ? "not-installed" : !facts.managed ? "unmanaged" : order === null ? "unknown-version" :
    order === 0 ? "current" : order === 1 ? "newer" : null;
  const source: "sibling" | "tag" = facts.sourceFound && facts.sourceVersion === facts.target ? "sibling" : "tag";
  return reason ? { upgrade: false as const, reason } : { upgrade: true as const, source };
}

export function autoUpgradeManagedCore(opts: EvolverCoreLifecycleOptions, onState: (state: CoreAutoUpgrade) => void): Promise<EvolverCoreInstallResult> {
  return withLifecycleLock(async () => {
    const home = resolveDataHome(opts.evolverHome);
    let installed: string | null = null;
    try {
      if (opts.signal?.aborted) return installFailure(home, "插件已停止");
      const cli = resolveCliEntry(opts.cliPath, { evolverHome: home });
      const owner = managedInstall(home);
      const managed = Boolean(owner?.installId && cli.ok && isFile(owner.cli) &&
        samePath(fs.realpathSync(unwrapWindowsCmdShim(cli.entry)?.entry ?? cli.entry), fs.realpathSync(owner.cli)) &&
        relativeTo(fs.realpathSync(owner.core), fs.realpathSync(owner.cli)));
      installed = owner && managed ? asString(readManifest(path.join(owner.core, "package.json"))?.version) : coreVersion(home, cli);
      const script = siblingScript("install", opts.sourceModuleDirs);
      const source = script ? path.dirname(path.dirname(script)) : undefined;
      const plan = planCoreAutoUpgrade({
        cliFound: cli.ok, managed, installed, sourceFound: Boolean(source),
        sourceVersion: source ? asString(readManifest(path.join(source, "package.json"))?.version) : null, target: pluginVersion,
      });
      if (!plan.upgrade) {
        onState(upgradeState("skipped", installed, { reason: plan.reason }));
        return installFailure(home, "已跳过自动升级");
      }
      onState(upgradeState("running", installed));
      const result = await installCoreLocked({
        source: plan.source === "sibling" ? source : undefined,
      }, opts, { installId: owner!.installId!, source: plan.source });
      const ok = result.ok && result.installedVersion === pluginVersion;
      const error = ok ? undefined : cleanDetail(result.error ?? "安装结果与插件版本不一致");
      if (!opts.signal?.aborted) onState(upgradeState(ok ? "succeeded" : "failed", installed, { error }));
      return ok ? result : { ...result, ok, error: error ?? null };
    } catch (error) {
      const detail = cleanDetail(errorMessage(error));
      if (!opts.signal?.aborted) onState(upgradeState("failed", installed, { error: detail }));
      return installFailure(home, detail);
    }
  });
}

async function installCoreLocked(
  input: EvolverCoreInstallInput, opts: EvolverCoreLifecycleOptions, upgrade?: { installId: string; source: "sibling" | "tag" },
): Promise<EvolverCoreInstallResult> {
    const evolverHome = resolveDataHome(opts.evolverHome);
    const source = input.source?.trim();
    const packUrl = input.packUrl?.trim();
    const expandedPackUrl = packUrl && !REMOTE_URL.test(packUrl) && !SCP_SOURCE.test(packUrl) ? expandHome(packUrl) : packUrl;
    let remoteUrl: string | undefined;
    let explicitSource: string | undefined;
    let repoSource: string | undefined;
    let clone: string | undefined;
    const details = (value: string) => cleanDetail(value, [source, explicitSource, packUrl, expandedPackUrl, clone, repoSource, remoteUrl ?? undefined]);
    let result = installFailure(evolverHome, "未能确认核心安装成功");
    try {
      if (opts.signal?.aborted) throw new Error("操作已取消");
      remoteUrl = configuredPackRemote(evolverHome);
      const isRemote = source && (REMOTE_URL.test(source) || SCP_SOURCE.test(source));
      explicitSource = source && (isRemote ? source : expandHome(source));
      const explicitScript = explicitSource && !isRemote ? path.join(explicitSource, "scripts", "install.mjs") : undefined;
      let script = source ? (explicitScript && isFile(explicitScript) ? explicitScript : undefined) :
        upgrade?.source === "tag" ? undefined : siblingScript("install", opts.sourceModuleDirs);
      if (!script) {
        if (upgrade?.source === "sibling") throw new Error("当前插件检出目录没有可用的核心安装源");
        clone = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-plugin-source-"));
        if (explicitSource) {
          repoSource = path.join(clone, "source");
          await runSourceGit(["clone", "--depth", "1", "--", explicitSource, repoSource], opts);
        } else {
          repoSource = await cloneReleaseSource(clone, opts, !upgrade);
        }
        script = path.join(repoSource, "scripts", "install.mjs");
        if (!isFile(script)) throw new Error("核心安装源没有 scripts/install.mjs");
      }
      repoSource ??= explicitSource ?? path.dirname(path.dirname(script));
      if (!input.allowDowngrade) {
        const installed = asString(readManifest(path.join(evolverHome, "core", "package.json"))?.version);
        const candidate = asString(readManifest(path.join(repoSource, "package.json"))?.version);
        if (installed && candidate && compareSemver(installed, candidate) === 1) {
          throw new Error("已安装的核心版本（" + installed + "）高于安装源版本（" + candidate + "），拒绝降级。如需降级，请显式设置 allowDowngrade: true。");
        }
      }
      const args = [script, "--json", "--yes", "--source", repoSource, "--evolver-home", evolverHome,
        ...(upgrade ? ["--upgrade-install-id", upgrade.installId, "--upgrade-version", pluginVersion,
          "--no-seed-pack", "--no-sync", "--no-shim"] : []),
        ...(packUrl ? ["--pack", packUrl] : []), ...(input.installScheduler === false ? ["--no-scheduler"] : []),
        ...(input.allowDowngrade === true ? ["--allow-downgrade"] : []),
        ...(input.force === true ? ["--force"] : []), ...(opts.binDir ? ["--bin-dir", opts.binDir] : [])];
      // Use the host to bootstrap the installer. The installer separately resolves
      // and verifies the standalone Node used by core commands and persisted launchers.
      const receipt = await childOutput(process.execPath, args, opts, "安装核心", true);
      if (!isRecord(receipt) || typeof receipt.ok !== "boolean") throw new Error("核心安装结果不符合预期");
      const init = isRecord(receipt.init) ? receipt.init : {};
      const sync = isRecord(init.sync) ? init.sync : {};
      const starterPack = isRecord(init.starterPack) ? init.starterPack : {};
      const parsedDoctor = evolverCoreInstallRpc.output.shape.doctor.safeParse(receipt.doctor);
      const report = parsedDoctor.success ? parsedDoctor.data : null;
      const doctor = report && { ...report, checks: report.checks.map((check) => ({ ...check, detail: details(check.detail) })) };
      const installedVersion = asString(receipt.packageVersion);
      const cliPath = asString(receipt.cliEntryPath);
      const ok = receipt.ok && doctor?.ok === true && installedVersion !== null && cliPath !== null;
      result = evolverCoreInstallRpc.output.parse({
        ok, installedVersion, cliPath, evolverHome,
        coreDir: asString(receipt.coreDir), shimPath: asString(receipt.shimPath),
        packVersion: asString(sync.version) ?? asString(starterPack.version),
        syncedTargets: asStringArray(sync.syncedTargets), scheduler: asString(init.scheduler), doctor,
        warnings: [...new Set([...asStringArray(receipt.warnings), ...asStringArray(sync.warnings)].map(details))],
        error: ok ? null : details(asString(receipt.error) ?? (receipt.rolledBack === true ? "核心升级体检未通过，已恢复上一版核心" :
          doctor?.ok === false ? "核心已安装，但体检未通过" : "未能确认核心安装及体检成功")),
      });
    } catch (error) {
      result = installFailure(evolverHome, opts.signal?.aborted && !(error instanceof LifecycleStopError)
        ? "安装已取消，请刷新状态确认实际结果" : details(errorMessage(error)));
    } finally {
      if (clone) {
        try { fs.rmSync(clone, { recursive: true, force: true }); }
        catch { result.warnings.push("未能清理临时安装源"); }
      }
    }
    return result;
}

function uninstallFailure(error: string): EvolverCoreUninstallResult {
  return {
    ok: false, configRemoved: false, dataRemoved: false, coreRemoved: false, removedDataPaths: [],
    removedShims: [], preservedPaths: [], warnings: [], error,
  };
}

function requireUninstallResult(receipt: unknown): Record<string, unknown> {
  if (!isRecord(receipt) || typeof receipt.ok !== "boolean") throw new Error("核心卸载结果不符合预期");
  if (!receipt.ok) return receipt;
  if (typeof receipt.configRemoved !== "boolean" || typeof receipt.dataRemoved !== "boolean" ||
    !Array.isArray(receipt.removedDataPaths) || !Array.isArray(receipt.preservedPaths)) {
    throw new Error("此 CLI 未返回可信的配置和数据保留结果，已停止进一步清理");
  }
  return receipt;
}

function existingEntry(file: string) {
  try { return fs.lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function configuredPackRemote(home: string): string | undefined {
  const homeEntry = existingEntry(home);
  if (!homeEntry?.isDirectory() || homeEntry.isSymbolicLink()) return;
  return asString(readLooseConfig(home).config?.pack?.remoteUrl) ?? undefined;
}

function relativeTo(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function samePath(a: string, b: string): boolean {
  const normalized = (file: string) => IS_WINDOWS ? path.resolve(file).toLowerCase() : path.resolve(file);
  if (normalized(a) === normalized(b)) return true;
  try { return normalized(fs.realpathSync(a)) === normalized(fs.realpathSync(b)); }
  catch { return false; }
}

function prospectiveRealPath(file: string): string {
  if (existingEntry(file)) return fs.realpathSync(file);
  const parent = path.dirname(file);
  if (parent === file) throw new Error("找不到安装所在的文件系统根目录");
  return path.join(prospectiveRealPath(parent), path.basename(file));
}

function overlaps(a: string, b: string): boolean {
  const resolve = (file: string) => {
    const real = prospectiveRealPath(path.resolve(file));
    return IS_WINDOWS ? real.toLowerCase() : real;
  };
  const left = resolve(a);
  const right = resolve(b);
  return left === right || relativeTo(left, right) || relativeTo(right, left);
}

function belongsToCore(core: string, file: string): boolean {
  if (samePath(core, file) || relativeTo(path.resolve(core), path.resolve(file))) return true;
  try { return relativeTo(fs.realpathSync(core), fs.realpathSync(file)); }
  catch { return false; }
}

function extractManagedShimTarget(file: string): string | null {
  if (!existingEntry(file)?.isFile()) return null;
  const lines = fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/);
  if (lines.length !== 3) return null;
  const header = lines[0]!;
  const marker = lines[1]!;
  const invocation = lines[2]!;
  let target: string | undefined;
  if (header.toLowerCase() === "@echo off" && marker.toLowerCase() === "rem " + SHIM_MARKER) {
    target = /^"[^"\r\n]+" "([^"\r\n]+)" %\*$/.exec(invocation)?.[1]?.replaceAll("%%", "%");
  } else if (header === "#!/bin/sh" && marker === "# " + SHIM_MARKER) {
    target = /^exec '((?:[^'\r\n]|'\\'')*)' '((?:[^'\r\n]|'\\'')*)' "\$@"$/.exec(invocation)?.[2]?.replaceAll("'\\''", "'");
  }
  return target && path.isAbsolute(target) ? target : null;
}

function isManagedShim(shim: string, cli: string): boolean {
  const target = extractManagedShimTarget(shim);
  return target !== null && samePath(target, cli);
}

/** Read ownership before running uninstall, which may remove the runtime record. */
function managedInstall(home: string) {
  const homeStat = existingEntry(home);
  if (!homeStat?.isDirectory() || homeStat.isSymbolicLink()) return null;
  const core = path.join(home, "core");
  const stat = existingEntry(core);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return null;
  const realHome = fs.realpathSync(home);
  if (!relativeTo(realHome, fs.realpathSync(core)) || stat.dev !== fs.statSync(realHome).dev) return null;
  const cli = path.join(core, "dist", "cli.js");
  const metaPath = path.join(core, "install-meta.json");
  if (!existingEntry(metaPath)?.isFile()) return null;
  const meta = readManifest(metaPath);
  const recordedCore = asString(meta?.coreDir);
  const recordedCli = asString(meta?.cliEntryPath);
  if (meta?.schemaVersion !== 1 || !recordedCore || !recordedCli ||
    !samePath(core, recordedCore) || !samePath(cli, recordedCli)) return null;
  return { core, cli, shims: asStringArray(meta.managedShims), installId: asString(meta.installId), ino: stat.ino, dev: stat.dev };
}

export function uninstallCoreFromPlugin(input: EvolverCoreUninstallInput, opts: EvolverCoreLifecycleOptions = {}): Promise<EvolverCoreUninstallResult> {
  return withLifecycleLock(async () => {
    const evolverHome = resolveDataHome(opts.evolverHome);
    const deleteConfig = input.deleteConfig === true;
    const deleteData = input.deleteData === true;
    const keepCore = input.keepCore === true;
    let remoteUrl: string | undefined;
    const details = (value: string) => cleanDetail(value, [remoteUrl ?? undefined]);
    const flags = [deleteConfig ? "--delete-config" : "--keep-config", deleteData ? "--delete-data" : "--keep-data"];
    let result = uninstallFailure("核心未确认卸载成功");
    try {
      if (opts.signal?.aborted) throw new Error("操作已取消");
      const script = siblingScript("uninstall", opts.sourceModuleDirs);
      const unsafeHome = () => {
        const stat = existingEntry(evolverHome);
        return stat && (!stat.isDirectory() || stat.isSymbolicLink());
      };
      const refusedHome = () => ({
        ...uninstallFailure("已拒绝清理链接或非目录的安装位置"), preservedPaths: [evolverHome],
        warnings: ["已保留链接或非目录的安装位置"],
      });
      if (!script && unsafeHome()) return refusedHome();
      const args = ["--json", "--yes", "--evolver-home", evolverHome, ...flags,
        ...(keepCore ? ["--keep-core"] : []), ...(opts.binDir ? ["--bin-dir", opts.binDir] : [])];
      const runUninstall = async () => {
        if (!script && unsafeHome()) return refusedHome();
        if (opts.signal?.aborted) throw new Error("操作已取消");
        remoteUrl = configuredPackRemote(evolverHome);
        const core = path.join(evolverHome, "core");
        if (!script) {
          const localRepo = asString(readLooseConfig(evolverHome).config?.pack?.localRepo);
          if (localRepo && overlaps(expandHome(localRepo), core)) {
            return { ...uninstallFailure("已拒绝卸载：配置的方法论包路径与托管核心目录重叠"), preservedPaths: [core] };
          }
        }
        const installation = !script ? managedInstall(evolverHome) : null;
        const invocation = script ? { command: process.execPath, argv: [script, ...args], entry: script, launchedEntry: script, windowsVerbatimArguments: false } :
          resolveCliInvocation(["uninstall", ...flags], { ...opts, evolverHome });
        if (!script && !installation && existingEntry(core)) {
          const resolvedEntry = (() => {
            try { return fs.realpathSync(invocation.entry); }
            catch { return invocation.entry; }
          })();
          const shimTarget = extractManagedShimTarget(invocation.entry) ?? extractManagedShimTarget(resolvedEntry);
          if (belongsToCore(core, invocation.entry) || belongsToCore(core, resolvedEntry) ||
              belongsToCore(core, invocation.launchedEntry) || (shimTarget && belongsToCore(core, shimTarget))) {
            return { ...uninstallFailure("无法确认托管核心归属，已停止执行并保留现有核心目录"), preservedPaths: [core],
              warnings: ["无法安全确认托管核心的归属，已保留：" + core] };
          }
        }
        const receipt = requireUninstallResult(await childOutput(
          invocation.command, invocation.argv, { ...opts, evolverHome }, "卸载核心", true, invocation.windowsVerbatimArguments,
        ));
        if (!receipt.ok) {
          return { ...uninstallFailure(details(asString(receipt.error) ?? "核心未确认卸载成功")),
            preservedPaths: [...new Set(asStringArray(receipt.preservedPaths).map(details))],
            warnings: asStringArray(receipt.warnings).map(details) };
        }
        result = {
          ok: true, configRemoved: receipt.configRemoved === true, dataRemoved: receipt.dataRemoved === true,
          coreRemoved: Boolean(script && receipt.coreRemoved === true), removedDataPaths: asStringArray(receipt.removedDataPaths),
          removedShims: asStringArray(receipt.removedShims), preservedPaths: asStringArray(receipt.preservedPaths),
          warnings: asStringArray(receipt.warnings).map(details), error: null,
        };
        if (!script) {
          const stillOwned = () => {
            const current = managedInstall(evolverHome);
            return installation && current && (installation.installId !== null ? current.installId === installation.installId
              : current.ino === installation.ino && current.dev === installation.dev);
          };
          if (installation && stillOwned()) {
            const shimName = IS_WINDOWS ? "agent-evolver.cmd" : "agent-evolver";
            const shims = new Set(installation.shims);
            if (opts.binDir) shims.add(path.resolve(opts.binDir, shimName));
            for (const shim of shims) {
              if (!path.isAbsolute(shim) || path.basename(shim) !== shimName || !existingEntry(shim)) continue;
              if (isManagedShim(shim, installation.cli)) {
                fs.unlinkSync(shim);
                result.removedShims.push(shim);
              } else {
                result.preservedPaths.push(shim);
                result.warnings.push("未移除归属不明的启动器：" + shim);
              }
            }
            if (!keepCore && stillOwned()) {
              fs.rmSync(installation.core, { recursive: true });
              result.coreRemoved = true;
            }
          }
          if (!result.coreRemoved && (installation || existingEntry(core))) {
            result.preservedPaths.push(core);
            if (!keepCore || (installation && !stillOwned())) {
              result.warnings.push("无法安全确认托管核心的归属，已保留：" + core);
            }
          }
        }
        result.preservedPaths = [...new Set(result.preservedPaths)];
        return result;
      };
      result = !script && existingEntry(evolverHome) ? await withLifecycleFileLock(evolverHome, runUninstall) : await runUninstall();
    } catch (error) {
      result.ok = false;
      result.error = opts.signal?.aborted && !(error instanceof LifecycleStopError)
        ? "卸载已取消，请刷新状态确认实际结果" : details(errorMessage(error));
    }
    return evolverCoreUninstallRpc.output.parse(result);
  });
}
