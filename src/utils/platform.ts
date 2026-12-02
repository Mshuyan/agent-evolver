import fs from "node:fs";
import path from "node:path";

export function isWindows(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}

export function getEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!isWindows(platform)) return env[key];
  const actual = Object.keys(env).sort().find((name) => name.toUpperCase() === key.toUpperCase());
  return actual === undefined ? undefined : env[actual];
}

export function resolveWindowsLocalAppData(homeDir: string, env?: NodeJS.ProcessEnv): string {
  // Keep the native process.env lookup when no environment was supplied.
  const localAppData = env === undefined
    ? process.env.LOCALAPPDATA
    : getEnvCaseInsensitive(env, "LOCALAPPDATA", "win32");
  return localAppData || path.join(homeDir, "AppData", "Local");
}

export function toPosixSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

export function hasWindowsDrivePrefix(value: string): boolean {
  return /^[a-z]:/i.test(value);
}

export function isCaseInsensitivePath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  return isWindows(platform) || hasWindowsDrivePrefix(value);
}

export function toComparablePathKey(value: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = toPosixSlashes(value).replace(/\/+$/, "");
  return isCaseInsensitivePath(normalized, platform) ? normalized.toLowerCase() : normalized;
}

/** Compare lexically, including absolute paths recorded on another platform. */
export function isPathWithin(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const childKey = toComparablePathKey(child, platform);
  const parentKey = toComparablePathKey(parent, platform);
  return childKey === parentKey || childKey.startsWith(parentKey + "/");
}

export function isSamePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return toComparablePathKey(a, platform) === toComparablePathKey(b, platform);
}

export function resolveCrossPlatformPath(value: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = toPosixSlashes(value);
  if (!isWindows(platform) && hasWindowsDrivePrefix(normalized) && path.win32.isAbsolute(normalized)) {
    return path.win32.normalize(normalized);
  }
  if (!isWindows(platform) && isWindows(process.platform) && normalized.startsWith("/")) {
    return path.posix.resolve(normalized);
  }
  return isWindows(platform) ? path.win32.resolve(normalized) : path.resolve(normalized);
}

export function isInvalidWindowsRelativePath(rel: string, platform: NodeJS.Platform = process.platform): boolean {
  return isWindows(platform) && /[\\:]/.test(rel);
}

export function applyPosixModeIfSupported(filePath: string, mode: number): void {
  if (!isWindows()) fs.chmodSync(filePath, mode);
}

export function isPosixExecutableFile(filePath: string): boolean {
  return !isWindows() && (fs.statSync(filePath).mode & 0o100) !== 0;
}

export function createPortableSymlink(source: string, target: string, dest: string): void {
  if (!isWindows()) {
    fs.symlinkSync(target, dest);
    return;
  }
  let directory = false;
  try { directory = fs.statSync(source, { throwIfNoEntry: false })?.isDirectory() ?? false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
  }
  try { fs.symlinkSync(target, dest, directory ? "dir" : "file"); }
  catch (error) {
    if (!directory || !path.isAbsolute(target) ||
        !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    fs.symlinkSync(target, dest, "junction");
  }
}

export function quoteHookCommandArg(value: string, platform: NodeJS.Platform = process.platform): string {
  return isWindows(platform) ? '"' + value + '"' : "'" + value.replaceAll("'", "'\\''") + "'";
}
