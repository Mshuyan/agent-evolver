import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asString, readManifest } from "./bridge-fs.ts";
import type { EvolverBridgeOptions } from "./types.ts";

const JS = /\.[cm]?js$/i;
const BATCH = /\.(cmd|bat)$/i;
export const DEFAULT_TIMEOUT_MS = 30_000;

export function cliFlag(flag: string, value: string | number | boolean): string {
  return flag + "=" + String(value);
}

function file(candidate: string, executable = false): boolean {
  try {
    const stat = fs.statSync(candidate);
    return stat.isFile() && (!executable || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

function expand(candidate: string): string {
  return /^~(?:[\\/]|$)/.test(candidate)
    ? path.resolve(os.homedir(), candidate.slice(2))
    : path.resolve(candidate);
}

export function resolveEvolverHome(override?: string): string {
  return override?.trim() || process.env.AGENT_EVOLVER_HOME || path.join(os.homedir(), ".agent-evolver");
}

export function resolveDataHome(override?: string): string {
  return expand(resolveEvolverHome(override));
}

export type CliResolution =
  | { ok: true; entry: string; kind: "js" | "bin"; nodeExecPath?: string }
  | { ok: false; error: string };

/** Resolve the selected CLI's version from disk without starting a process. */
export function coreVersion(home: string, cli: CliResolution): string | null {
  if (!cli.ok) return null;
  const cliEntry = unwrapWindowsCmdShim(cli.entry)?.entry ?? cli.entry;
  let entry = cliEntry;
  try { entry = fs.realpathSync(cliEntry); } catch { /* The CLI may have disappeared. */ }
  const runtime = readRuntime(home);
  if (runtime?.packageVersion) {
    let recordedEntry = path.resolve(runtime.cliEntryPath);
    try { recordedEntry = fs.realpathSync(recordedEntry); } catch { /* Stale runtime metadata. */ }
    if (!path.relative(recordedEntry, entry)) return runtime.packageVersion;
  }
  const dir = path.dirname(entry);
  return asString(readManifest(path.join(dir, "package.json"))?.version) ??
    asString(readManifest(path.join(dir, "..", "package.json"))?.version);
}

export function detectCoreVersion(opts: EvolverBridgeOptions): string | null {
  const home = resolveDataHome(opts.evolverHome);
  return coreVersion(home, resolveCliEntry(opts.cliPath, { evolverHome: home }));
}

function env(key: string, windows: boolean): string | undefined {
  if (!windows) return process.env[key];
  const name = Object.keys(process.env).sort().find((k) => k.toUpperCase() === key.toUpperCase());
  return name ? process.env[name] : undefined;
}

export function moduleDirs(): string[] {
  const dirs = new Set<string>();
  try {
    if (import.meta.url) dirs.add(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    // Bundled daemon entries can omit or rewrite import.meta.
  }
  if (typeof __dirname === "string") dirs.add(__dirname);
  if (typeof __filename === "string") dirs.add(path.dirname(__filename));
  for (const dir of [...dirs]) {
    try { dirs.add(fs.realpathSync(dir)); } catch { /* keep the literal directory */ }
  }
  return [...dirs];
}

export interface CliDiscoveryOptions {
  evolverHome?: string;
  moduleDirs?: string[];
  pathEnv?: string;
  platform?: NodeJS.Platform;
  extraCandidates?: string[];
}

export function readRuntime(home: string): { cliEntryPath: string; nodeExecPath?: string; packageVersion?: string } | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, "private", "runtime.json"), "utf8"));
    if (data?.schemaVersion === 1 && typeof data.cliEntryPath === "string") {
      const nodeExecPath = typeof data.nodeExecPath === "string" ? expand(data.nodeExecPath) : undefined;
      return {
        cliEntryPath: data.cliEntryPath,
        nodeExecPath: nodeExecPath && file(nodeExecPath) ? nodeExecPath : undefined,
        packageVersion: typeof data.packageVersion === "string" ? data.packageVersion : undefined,
      };
    }
  } catch { /* absent or corrupt metadata */ }
}

function readHook(home: string): string | undefined {
  try {
    const hook = fs.readFileSync(path.join(home, "hooks", "agent-evolver-session-sync.mjs"), "utf8");
    const match = /^\s*const CLI_ENTRY\s*=\s*("(?:[^"\\\r\n]|\\.)*")\s*;?/m.exec(hook);
    if (match?.[1]) return JSON.parse(match[1]) as string;
  } catch { /* legacy hook is optional */ }
}

export function resolveCliEntry(overrideCliPath?: string, opts: CliDiscoveryOptions = {}): CliResolution {
  const home = resolveDataHome(opts.evolverHome);
  const windows = (opts.platform ?? process.platform) === "win32";
  const hit = (candidate?: string, executable = false): CliResolution | undefined => {
    if (!candidate?.trim()) return;
    const entry = expand(candidate);
    if (file(entry, executable)) return { ok: true, entry, kind: JS.test(entry) ? "js" : "bin" };
  };
  const explicit = overrideCliPath?.trim();
  if (explicit) return hit(explicit) ?? { ok: false, error: "Configured cliPath does not exist or is not a file: " + expand(explicit) };
  const runtime = readRuntime(home);
  const entry = hit(runtime?.cliEntryPath);
  if (entry?.ok) return entry.kind === "js" && runtime?.nodeExecPath ? { ...entry, nodeExecPath: runtime.nodeExecPath } : entry;
  const hook = hit(readHook(home));
  if (hook) return hook;
  const managed = hit(path.join(home, "core", "dist", "cli.js"));
  if (managed?.ok) return runtime?.nodeExecPath ? { ...managed, nodeExecPath: runtime.nodeExecPath } : managed;

  for (const dir of opts.moduleDirs ?? moduleDirs()) {
    for (const depth of [1, 2, 3]) {
      const found = hit(path.resolve(dir, ...Array<string>(depth).fill(".."), "dist", "cli.js"));
      if (found) return found;
    }
  }

  const pathEnv = opts.pathEnv ?? env("PATH", windows) ?? "";
  const delimiter = windows && pathEnv.includes(";") ? ";" : path.delimiter;
  const extensions = windows
    ? (env("PATHEXT", true) ?? ".COM;.EXE;.BAT;.CMD").split(";").map((ext) => ext.trim()).filter(Boolean)
    : [];
  const suffixes = [...new Set([...extensions.flatMap((ext) => [ext.toLowerCase(), ext]), ""])];
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const found = hit(path.join(dir.replace(/^"(.*)"$/, "$1"), "agent-evolver" + suffix), !windows);
      if (found) return found;
    }
  }
  const appData = env("APPDATA", true);
  const localAppData = env("LOCALAPPDATA", true);
  const fallback = windows
    ? [
      appData && path.join(appData, "npm", "agent-evolver.cmd"),
      localAppData && path.join(localAppData, "agent-evolver", "bin", "agent-evolver.cmd"),
      localAppData && path.join(localAppData, "agent-evolver", "dist", "cli.js"),
    ]
    : [path.join(os.homedir(), ".local", "bin", "agent-evolver"), "/usr/local/bin/agent-evolver"];
  for (const candidate of fallback) {
    const found = hit(candidate, !windows);
    if (found) return found;
  }
  for (const candidate of opts.extraCandidates ?? []) {
    const found = hit(candidate);
    if (found) return found;
  }
  return {
    ok: false,
    error: "未找到 agent-evolver CLI（已探测：显式路径、运行时元数据、旧版钩子、托管核心、模块目录、PATH 与用户安装目录）。请初始化独立核心或在插件设置中指定存在的 CLI 路径。",
  };
}

/** Resolve known Windows Node launchers without passing arguments through cmd.exe. */
export function unwrapWindowsCmdShim(shim: string): { entry: string; command: string } | null {
  if (!BATCH.test(shim)) return null;
  try {
    const source = fs.readFileSync(shim, "utf8");
    const invocation = /(?:^|[&|])\s*@?"?(?:node(?:\.exe)?|%_prog%|(?:%~dp0|%dp0%)[\\/]?node(?:\.exe)?)"?\s+"(?:%~dp0|%dp0%)[\\/]?((?:node_modules|\.\.)[\\/][^"\r\n]+\.[cm]?js)"\s+%\*/gim;
    if (/^rem agent-evolver-managed-shim\r?$/im.test(source)) {
      const launch = /^"([^"\r\n]+)" "([^"\r\n]+)" %\*\r?$/m.exec(source);
      if (launch) {
        const [, rawCommand, rawEntry] = launch;
        const command = rawCommand!.replaceAll("%%", "%");
        const entry = rawEntry!.replaceAll("%%", "%");
        if (path.isAbsolute(command) && path.isAbsolute(entry) && JS.test(entry) && file(command) && file(entry)) {
          return { entry, command };
        }
      }
    }
    const dir = path.dirname(shim);
    for (const match of source.matchAll(invocation)) {
      const entry = path.resolve(dir, match[1]!.replace(/\\/g, "/"));
      if (file(entry)) {
        const localNode = path.join(dir, "node.exe");
        return { entry, command: file(localNode) ? localNode : process.execPath };
      }
    }
  } catch { /* a non-npm wrapper goes through cmd.exe */ }
  return null;
}

const CMD_META = /[()[\]%!^"\x60<>&|;, *?\t]/g;

function quoteNative(arg: string): string {
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1") + '"';
}

function batchLine(script: string, args: string[]): string {
  if ([script, ...args].some((arg) => /[\0\r\n]/.test(arg))) {
    throw new Error("Windows 批处理参数不能包含换行或空字符");
  }
  // Protect argv both from cmd.exe /c and from a batch wrapper forwarding %*.
  const escape = (arg: string) => arg.replace(CMD_META, "^$&");
  const line = [escape(script), ...args.map((arg) => escape(escape(quoteNative(arg))))].join(" ");
  if (line.length > 8000) throw new Error("Windows 批处理参数过长，请直接配置 JavaScript CLI 路径");
  return '"' + line + '"';
}

export function resolveCliInvocation(args: string[], opts: EvolverBridgeOptions) {
  const resolution = resolveCliEntry(opts.cliPath, { evolverHome: opts.evolverHome });
  if (!resolution.ok) throw new Error(resolution.error);
  const { entry, kind } = resolution;
  const batch = process.platform === "win32" && BATCH.test(entry);
  const shim = batch ? unwrapWindowsCmdShim(entry) : null;
  const useCmd = batch && !shim;
  const command = shim?.command ?? (useCmd ? env("ComSpec", true) || "cmd.exe" : kind === "js" ? (resolution.nodeExecPath ?? process.execPath) : entry);
  const argv = shim
    ? [shim.entry, ...args]
    : useCmd ? ["/d", "/s", "/v:off", "/c", batchLine(entry, args)]
    : kind === "js" ? [entry, ...args] : args;
  return { command, argv, entry: resolution.entry, launchedEntry: shim?.entry ?? resolution.entry, windowsVerbatimArguments: useCmd };
}

export function runCliJson<T = unknown>(args: string[], opts: EvolverBridgeOptions = {}): Promise<T> {
  return runCli(args, opts, (stdout) => JSON.parse(stdout) as T);
}

export function runCliQuiet(args: string[], opts: EvolverBridgeOptions = {}): Promise<void> {
  return runCli(args, { ...opts, allowNonZeroJson: false }, () => {});
}

async function runCli<T>(args: string[], opts: EvolverBridgeOptions, decode: (stdout: string) => T): Promise<T> {
  const { command, argv, windowsVerbatimArguments } = resolveCliInvocation(args, opts);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, AGENT_EVOLVER_TRIGGER: opts.trigger ?? "paseo" };
  if (opts.evolverHome?.trim() || process.env.AGENT_EVOLVER_HOME) childEnv.AGENT_EVOLVER_HOME = resolveDataHome(opts.evolverHome);
  return new Promise<T>((resolve, reject) => {
    execFile(command, argv, {
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      env: childEnv,
      signal: opts.signal,
      maxBuffer: 16 * 1024 * 1024,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments,
    }, (error, stdout, stderr) => {
      const mayParse = !error || (opts.allowNonZeroJson && typeof error.code === "number" && !error.killed && !error.signal);
      if (mayParse) {
        try {
          resolve(decode(stdout));
          return;
        } catch {
          if (!error) {
            reject(new Error("无法解析 agent-evolver " + (args[0] ?? "") + " 的 JSON 输出"));
            return;
          }
        }
      }
      // Node's default message includes the complete argv (configuration can be private).
      const detail = opts.signal?.aborted ? "执行已取消" : stderr.trim() || (error?.killed ? "执行超时" : "退出码 " + String(error?.code ?? "未知"));
      reject(new Error("agent-evolver " + (args[0] ?? "") + " 执行失败：" + detail));
    });
  });
}
