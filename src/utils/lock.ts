/** Cross-process advisory lock with atomic publication and token-scoped release. */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface FileLockOptions {
  /** Minimum age to reclaim a malformed legacy lock. Live PIDs never expire. */
  staleMs?: number;
  /** Maximum time to wait for a live lock before throwing. Default: 30 seconds. */
  timeoutMs?: number;
  /** Poll interval while waiting for a live lock. Default: 100 ms. */
  pollMs?: number;
}

interface LockInfo {
  pid: number;
  createdAt: number;
  token?: string;
}

const DEFAULT_STALE_MS = 15 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_MS = 100;

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException)?.code;
}

function parseLockInfo(raw: string): LockInfo | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LockInfo>;
    if (Number.isSafeInteger(parsed.pid) && parsed.pid! > 0) {
      return {
        pid: parsed.pid!,
        createdAt: typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt) ? parsed.createdAt : 0,
        token: typeof parsed.token === "string" ? parsed.token : undefined,
      };
    }
  } catch { /* Old or incomplete metadata. */ }
  return null;
}

function readLockInfo(lockPath: string): LockInfo | null {
  try { return parseLockInfo(fs.readFileSync(lockPath, "utf8")); } catch { return null; }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH: no such process (dead). EPERM: exists but owned by another user.
    return errno(err) !== "ESRCH";
  }
}

function isStaleLock(info: LockInfo | null, mtimeMs: number, staleMs: number): boolean {
  return info ? !pidAlive(info.pid) : Date.now() - mtimeMs > staleMs;
}

function tryAcquire(lockPath: string): string | null {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const pending = lockPath + "." + token + ".pending";
  const fd = fs.openSync(pending, "wx", 0o600);
  let acquired = false;
  try {
    try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token })); }
    finally { fs.closeSync(fd); }
    try { fs.linkSync(pending, lockPath); }
    catch (error) {
      if (errno(error) === "EEXIST") return null;
      throw error;
    }
    acquired = true;
    return token;
  } finally {
    try { fs.unlinkSync(pending); }
    catch (error) {
      if (errno(error) !== "ENOENT") {
        if (acquired) releaseIfOwned(lockPath, token);
        throw error;
      }
    }
  }
}

function tryReclaimStale(lockPath: string, staleMs: number): boolean {
  const snapshot = () => {
    try {
      const raw = fs.readFileSync(lockPath, "utf8");
      return isStaleLock(parseLockInfo(raw), fs.statSync(lockPath).mtimeMs, staleMs) ? raw : null;
    } catch { return null; }
  };
  const stale = snapshot();
  if (stale === null) return false;

  // Reap guards are normally held for only a few synchronous filesystem calls.
  const guard = lockPath + ".reap";
  const reapStaleMs = Math.min(staleMs, 30_000);
  let reapToken = tryAcquire(guard);
  if (reapToken === null) {
    try {
      const stat = fs.lstatSync(guard);
      if (!stat.isFile() && !stat.isDirectory()) return false;
      const info = stat.isFile() ? readLockInfo(guard) : null;
      if (!(info && !pidAlive(info.pid)) && Date.now() - (info?.createdAt || stat.mtimeMs) <= reapStaleMs) return false;
      const current = fs.lstatSync(guard);
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs ||
          (stat.isFile() && readLockInfo(guard)?.token !== info?.token)) return false;
      if (stat.isDirectory()) fs.rmdirSync(guard); // Only an empty legacy guard is ours to retire.
      else fs.unlinkSync(guard);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errno(error) ?? "")) throw error;
    }
    reapToken = tryAcquire(guard);
    if (reapToken === null) return false;
  }
  try {
    if (snapshot() !== stale || readLockInfo(guard)?.token !== reapToken) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    if (errno(error) === "ENOENT") return false;
    throw error;
  } finally {
    releaseIfOwned(guard, reapToken);
  }
}

function releaseIfOwned(lockPath: string, token: string): void {
  try {
    const info = readLockInfo(lockPath);
    if (info?.pid === process.pid && info.token === token) fs.unlinkSync(lockPath);
  } catch { /* Never mask the wrapped operation's outcome. */ }
}

function lockTimeoutError(lockPath: string, timeoutMs: number): Error {
  const info = readLockInfo(lockPath);
  const holder = info
    ? ` (held by pid ${info.pid} since ${new Date(info.createdAt).toISOString()})`
    : "";
  return new Error(`Timed out after ${timeoutMs}ms waiting for file lock: ${lockPath}${holder}`);
}

function resolveOptions(options?: FileLockOptions): Required<FileLockOptions> {
  return {
    staleMs: options?.staleMs ?? DEFAULT_STALE_MS,
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    pollMs: options?.pollMs ?? DEFAULT_POLL_MS,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `fn` while holding an exclusive cross-process lock on `lockPath`.
 * Waits (polling) for a live lock up to `timeoutMs`, reclaims stale locks,
 * and always releases the lock in `finally` — but only if still owned.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => T | Promise<T>,
  options?: FileLockOptions
): Promise<T> {
  const { staleMs, timeoutMs, pollMs } = resolveOptions(options);
  const deadline = Date.now() + timeoutMs;

  let token: string | null;
  for (;;) {
    token = tryAcquire(lockPath);
    if (token !== null) break;
    if (tryReclaimStale(lockPath, staleMs)) continue;
    if (Date.now() >= deadline) throw lockTimeoutError(lockPath, timeoutMs);
    await sleep(Math.max(1, Math.min(pollMs, deadline - Date.now())));
  }

  try {
    return await fn();
  } finally {
    releaseIfOwned(lockPath, token);
  }
}

/**
 * Synchronous variant of {@link withFileLock} for sync callers such as
 * `syncNow` / `collector`. Waiting uses `Atomics.wait` on a SharedArrayBuffer
 * so the thread sleeps instead of busy-spinning.
 */
export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  options?: FileLockOptions
): T {
  const { staleMs, timeoutMs, pollMs } = resolveOptions(options);
  const deadline = Date.now() + timeoutMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));

  let token: string | null;
  for (;;) {
    token = tryAcquire(lockPath);
    if (token !== null) break;
    if (tryReclaimStale(lockPath, staleMs)) continue;
    if (Date.now() >= deadline) throw lockTimeoutError(lockPath, timeoutMs);
    const waitMs = Math.max(1, Math.min(pollMs, deadline - Date.now()));
    Atomics.wait(sleeper, 0, 0, waitMs);
  }

  try {
    return fn();
  } finally {
    releaseIfOwned(lockPath, token);
  }
}
