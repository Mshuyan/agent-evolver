import { execFileSync, type ExecFileSyncOptions, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

interface ExecutableOptions {
  pathEnv?: string;
  platform?: NodeJS.Platform;
  pathExt?: string;
}

const BATCH_EXTENSION = /\.(?:cmd|bat)$/i;
const JS_EXTENSION = /\.[cm]?js$/i;

function isFile(candidate: string, executable = false): boolean {
  try {
    const stat = fs.statSync(candidate);
    return stat.isFile() && (!executable || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

function envValue(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[key];
  const actual = Object.keys(env).sort().find((name) => name.toUpperCase() === key.toUpperCase());
  return actual === undefined ? undefined : env[actual];
}

export function findExecutable(cmd: string, opts?: ExecutableOptions): string | null {
  if (!cmd) return null;
  const platform = opts?.platform ?? process.platform;
  const windows = platform === "win32";
  const extensions = windows
    ? (opts?.pathExt ?? envValue(process.env, "PATHEXT", platform) ?? ".COM;.EXE;.BAT;.CMD")
      .split(";").map((ext) => ext.trim()).filter(Boolean)
    : [];
  const hasExtension = extensions.some((ext) => cmd.toLowerCase().endsWith(ext.toLowerCase()));
  const direct = /[/\\]/.test(cmd);
  const variants = windows && !hasExtension
    ? extensions.flatMap((ext) => process.platform === "win32" ? [ext] : [ext, ext.toLowerCase()])
    : [];
  const suffixes = direct ? ["", ...variants] : [...variants, ""];
  const pathEnv = opts?.pathEnv ?? envValue(process.env, "PATH", platform);
  // Accept a Windows PATH on non-Windows hosts when testing lookup.
  const delimiter = windows && pathEnv?.includes(";") ? ";" : path.delimiter;
  const directories = direct ? [""] : pathEnv?.split(delimiter) ?? [];
  for (const dir of directories) {
    const base = path.resolve(dir.replace(/^"(.*)"$/, "$1"), cmd);
    for (const ext of suffixes) {
      const candidate = base + ext;
      if (isFile(candidate, !windows && !direct)) return candidate;
    }
  }
  return null;
}

export function commandExists(cmd: string): boolean {
  return findExecutable(cmd) !== null;
}

interface CliInvocation {
  command: string;
  prefixArgs: string[];
  viaShell: boolean;
}

export function unwrapWindowsCmdShim(cmdPath: string): CliInvocation {
  if (BATCH_EXTENSION.test(cmdPath)) {
    try {
      const script = fs.readFileSync(cmdPath, "utf8");
      // npm cmd-shim uses %~dp0 or a local %dp0% variable. Match the
      // actual Node call, not paths found in comments or echoes.
      const entry = /(?:^|[&|])\s*@?"?(?:node(?:\.exe)?|%_prog%|(?:%~dp0|%dp0%)[\\/]?node(?:\.exe)?)"?\s+"(?:%~dp0|%dp0%)[\\/]?(node_modules[\\/][^"\r\n]+\.[cm]?js)"\s+%\*/gim;
      for (const match of script.matchAll(entry)) {
        const js = path.resolve(path.dirname(cmdPath), match[1]!.replace(/\\/g, "/"));
        if (isFile(js)) return { command: process.execPath, prefixArgs: [js], viaShell: false };
      }
    } catch {
      // Non-npm batch wrappers (including unreadable shims) go through cmd.exe.
    }
    return {
      command: process.env.ComSpec || "cmd.exe",
      prefixArgs: ["/d", "/s", "/c", cmdPath],
      viaShell: true,
    };
  }
  if (JS_EXTENSION.test(cmdPath)) {
    return { command: process.execPath, prefixArgs: [cmdPath], viaShell: false };
  }
  return { command: cmdPath, prefixArgs: [], viaShell: false };
}

const CMD_META = /[()[\]%!^"\x60<>&|;, *?\t]/g;

function quoteWindowsNativeArg(arg: string): string {
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1") + '"';
}

/** Quote for the Windows executable argument parser, then escape the cmd.exe layer. */
export function quoteWindowsCmdArg(arg: string): string {
  if (/[\0\r\n]/.test(arg)) throw new Error("A Windows batch argument cannot contain NUL or line breaks");
  return quoteWindowsNativeArg(arg).replace(CMD_META, "^$&");
}

export interface ExecCliSyncOptions extends ExecFileSyncOptions, ExecutableOptions {
  /** Use these stdin arguments for a batch shim, long prompt, or option-like prompt. */
  windowsPrompt?: { text: string; stdinArgs?: string[] };
}

/**
 * Plan the actual transport without executing it. The audit and the runner
 * use exactly the same argument quoting, stdin routing and Windows limits.
 */
export function planCliInvocation(
  executable: string,
  args: string[],
  windowsPrompt?: ExecCliSyncOptions["windowsPrompt"],
  platform = process.platform,
): { command: string; args: string[]; viaShell: boolean; input?: string } {
  const { command, prefixArgs, viaShell } = unwrapWindowsCmdShim(executable);
  let input: string | undefined;
  if (windowsPrompt?.stdinArgs &&
      (viaShell || windowsPrompt.text.length > 6000 || windowsPrompt.text.startsWith("-"))) {
    args = windowsPrompt.stdinArgs;
    input = windowsPrompt.text;
  }

  if (viaShell) {
    const script = prefixArgs.at(-1)!;
    if (/[\0\r\n]/.test(script)) throw new Error("Invalid Windows batch path");
    const line = [script.replace(CMD_META, "^$&"), ...args.map(quoteWindowsCmdArg)].join(" ");
    // cmd.exe has a smaller limit than CreateProcess. Fail before any truncation.
    if (line.length > 8000) throw new Error("Arguments exceed the Windows batch command-line limit");
    return { command, args: [...prefixArgs.slice(0, -1), '"' + line + '"'], viaShell, input };
  }
  const fullArgs = [...prefixArgs, ...args];
  if (platform === "win32" &&
      [command, ...fullArgs].map(quoteWindowsNativeArg).join(" ").length >= 32767) {
    throw new Error("Arguments exceed the Windows native command-line limit");
  }
  return { command, args: fullArgs, viaShell, input };
}

export function execCliSync(cmd: string, args: string[], opts?: ExecCliSyncOptions): string {
  const { platform = process.platform, pathEnv, pathExt, windowsPrompt, ...execOpts } = opts ?? {};
  const env = execOpts.env ?? process.env;
  const executable = findExecutable(cmd, {
    platform,
    pathEnv: pathEnv ?? envValue(env, "PATH", platform),
    pathExt: pathExt ?? envValue(env, "PATHEXT", platform),
  });
  if (!executable) throw new Error("Executable not found: " + cmd);
  const plan = planCliInvocation(executable, args, windowsPrompt, platform);
  if (plan.input !== undefined) {
    execOpts.input = plan.input;
    execOpts.stdio = ["pipe", "pipe", "pipe"];
  }
  const fileOptions: ExecFileSyncOptionsWithStringEncoding & { windowsVerbatimArguments: boolean } = {
    windowsHide: true, ...execOpts, encoding: "utf8", shell: false, windowsVerbatimArguments: plan.viaShell,
  };
  return execFileSync(plan.command, plan.args, fileOptions);
}
