/**
 * Cross-process advisory file locking built on atomic `fs.openSync(path, "wx")`.
 *
 * The lock file contains JSON `{ pid, createdAt }`. A lock is considered stale
 * when its owning PID is dead (`process.kill(pid, 0)` -> ESRCH) or when it has
 * been held longer than `staleMs` (default 15 minutes). Stale locks are safely
 * reclaimed (re-verified immediately before unlink) and acquisition retried.
 *
 * Release only ever removes a lock still owned by this process (matching pid
 * AND createdAt), so a lock that was reclaimed and re-acquired by somebody
 * else is never deleted by us.
 */
import fs from "node:fs";
import path from "node:path";

export interface FileLockOptions {
  /** Age after which a lock is considered stale even if its PID looks alive. Default: 15 minutes. */
  staleMs?: number;
  /** Maximum time to wait for a live lock before throwing. Default: 30 seconds. */
  timeoutMs?: number;
  /** Poll interval while waiting for a live lock. Default: 100 ms. */
  pollMs?: number;
}

interface LockInfo {
  pid: number;
  createdAt: number;
}

const DEFAULT_STALE_MS = 15 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_MS = 100;

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException)?.code;
}

function readLockInfo(lockPath: string): LockInfo | null {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LockInfo>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.createdAt === "number" &&
      Number.isFinite(parsed.createdAt)
    ) {
      return { pid: parsed.pid, createdAt: parsed.createdAt };
    }
  } catch {
    // Corrupt / partially written lock file — handled via mtime below.
  }
  return null;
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

function isStaleLock(lockPath: string, staleMs: number): boolean {
  const info = readLockInfo(lockPath);
  if (info) {
    if (Date.now() - info.createdAt > staleMs) return true;
    return !pidAlive(info.pid);
  }
  // Unreadable/corrupt lock (possibly mid-write by another process): only
  // reclaim it once its file mtime is older than staleMs.
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
  } catch {
    return false;
  }
}

/**
 * Attempt one atomic acquisition. Returns the createdAt written on success,
 * or null when the lock file already exists (EEXIST).
 */
function tryAcquire(lockPath: string): number | null {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx");
  } catch (err) {
    if (errno(err) === "EEXIST") return null;
    throw err;
  }
  const createdAt = Date.now();
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt }));
  } finally {
    fs.closeSync(fd);
  }
  return createdAt;
}

/**
 * Remove a stale lock only if it is still stale AND byte-identical to the
 * snapshot we inspected, minimizing the race against a fresh acquire.
 */
function tryReclaimStale(lockPath: string, staleMs: number): boolean {
  let snapshot: string;
  try {
    snapshot = fs.readFileSync(lockPath, "utf8");
  } catch {
    return false;
  }
  if (!isStaleLock(lockPath, staleMs)) return false;
  try {
    if (fs.readFileSync(lockPath, "utf8") === snapshot) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    // Vanished or replaced concurrently — let the next acquire attempt decide.
  }
  return false;
}

/** Delete the lock only when this process still owns the exact lock it wrote. */
function releaseIfOwned(lockPath: string, createdAt: number): void {
  try {
    const info = readLockInfo(lockPath);
    if (info && info.pid === process.pid && info.createdAt === createdAt) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Best-effort cleanup; never mask the wrapped function's outcome.
  }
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

  let createdAt: number | null = null;
  for (;;) {
    createdAt = tryAcquire(lockPath);
    if (createdAt !== null) break;
    if (tryReclaimStale(lockPath, staleMs)) continue;
    if (Date.now() >= deadline) throw lockTimeoutError(lockPath, timeoutMs);
    await sleep(Math.max(1, Math.min(pollMs, deadline - Date.now())));
  }

  try {
    return await fn();
  } finally {
    releaseIfOwned(lockPath, createdAt);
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

  let createdAt: number | null = null;
  for (;;) {
    createdAt = tryAcquire(lockPath);
    if (createdAt !== null) break;
    if (tryReclaimStale(lockPath, staleMs)) continue;
    if (Date.now() >= deadline) throw lockTimeoutError(lockPath, timeoutMs);
    const waitMs = Math.max(1, Math.min(pollMs, deadline - Date.now()));
    Atomics.wait(sleeper, 0, 0, waitMs);
  }

  try {
    return fn();
  } finally {
    releaseIfOwned(lockPath, createdAt);
  }
}
