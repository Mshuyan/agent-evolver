import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDir, writeFileAtomic } from "./fs.js";

export interface GitRunOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export function runGit(args: string[], opts?: GitRunOptions): string {
  return execFileSync("git", args, {
    cwd: opts?.cwd,
    env: opts?.env,
    encoding: "utf8",
    timeout: opts?.timeoutMs ?? 15000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function isGitRepo(dirPath: string): boolean {
  if (!fs.existsSync(path.join(dirPath, ".git"))) return false;
  try {
    return runGit(["rev-parse", "--is-inside-work-tree"], { cwd: dirPath }) === "true";
  } catch {
    return false;
  }
}

export function gitInit(dirPath: string, branch = "main"): void {
  fs.mkdirSync(dirPath, { recursive: true });
  runGit(["init", "-b", branch], { cwd: dirPath });
}

export interface RemoteTagRef {
  hash: string;
  tag: string;
  ref: string;
}

export function parseSemverTuple(tagOrVersion: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tagOrVersion.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemverStrings(a: string, b: string): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    const diff = pa[i]! - pb[i]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

export function gitLsRemoteTags(remoteUrl: string): RemoteTagRef[] {
  const out = runGit(["ls-remote", "--tags", "--refs", remoteUrl], { timeoutMs: 8000 });
  if (!out) return [];
  const refs: RemoteTagRef[] = [];
  for (const line of out.split("\n")) {
    const [hash, ref] = line.trim().split(/\s+/);
    if (!hash || !ref) continue;
    const tag = ref.replace(/^refs\/tags\//, "");
    refs.push({ hash, tag, ref });
  }
  return refs;
}

export function gitLatestSemverTag(tags: Array<{ tag: string; hash?: string }>): {
  tag: string;
  hash?: string;
} | null {
  const semverTags = tags.filter((t) => parseSemverTuple(t.tag) !== null);
  if (semverTags.length === 0) return null;
  semverTags.sort((a, b) => compareSemverStrings(b.tag, a.tag));
  return semverTags[0] ?? null;
}

export function gitHeadHash(repoDir: string): string | null {
  try {
    return runGit(["rev-parse", "HEAD"], { cwd: repoDir });
  } catch {
    return null;
  }
}

export function gitLsRemoteHead(remoteUrl: string, branch = "main"): string | null {
  try {
    const out = runGit(["ls-remote", remoteUrl, `refs/heads/${branch}`], {
      timeoutMs: 8000,
    });
    const hash = out.split(/\s+/)[0];
    return hash || null;
  } catch {
    return null;
  }
}

export function gitClone(remoteUrl: string, destDir: string, branch = "main"): void {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  runGit(["clone", "--branch", branch, remoteUrl, destDir], { timeoutMs: 30000 });
}

export function gitFetchAndPull(repoDir: string, branch = "main"): void {
  runGit(["fetch", "origin", "--tags"], { cwd: repoDir, timeoutMs: 20000 });
  runGit(["checkout", branch], { cwd: repoDir });
  runGit(["pull", "--ff-only", "origin", branch], { cwd: repoDir, timeoutMs: 20000 });
}

export function gitHasChanges(repoDir: string): boolean {
  const status = runGit(["status", "--porcelain"], { cwd: repoDir });
  return status.length > 0;
}

function gitConfigValue(repoDir: string, key: string): string | null {
  try {
    const value = runGit(["config", "--get", key], { cwd: repoDir });
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Per-command identity fallback args for commit-like operations.
 *
 * Checks the effective repo/global git config; only when `user.name` or
 * `user.email` is missing does it return `-c` overrides for the missing
 * field(s). Never writes any git config (local or global).
 */
export function gitIdentityArgs(repoDir: string): string[] {
  const args: string[] = [];
  if (!gitConfigValue(repoDir, "user.name")) {
    args.push("-c", "user.name=agent-evolver");
  }
  if (!gitConfigValue(repoDir, "user.email")) {
    args.push("-c", "user.email=agent-evolver@local");
  }
  return args;
}

export function gitCommitAll(repoDir: string, message: string): void {
  runGit(["add", "-A"], { cwd: repoDir });
  runGit([...gitIdentityArgs(repoDir), "commit", "-m", message], { cwd: repoDir });
}

export function gitTag(repoDir: string, tagName: string, message?: string): void {
  if (message) {
    runGit([...gitIdentityArgs(repoDir), "tag", "-a", tagName, "-m", message], {
      cwd: repoDir,
    });
  } else {
    runGit(["tag", tagName], { cwd: repoDir });
  }
}

export function gitHasRemote(repoDir: string, remote = "origin"): boolean {
  try {
    const out = runGit(["remote"], { cwd: repoDir });
    return out
      .split("\n")
      .map((line) => line.trim())
      .includes(remote);
  } catch {
    return false;
  }
}

export function gitHasCommits(repoDir: string): boolean {
  try {
    runGit(["rev-parse", "--verify", "HEAD"], { cwd: repoDir });
    return true;
  } catch {
    return false;
  }
}

export function gitTagExists(repoDir: string, tag: string): boolean {
  try {
    runGit(["rev-parse", "--verify", `refs/tags/${tag}`], { cwd: repoDir });
    return true;
  } catch {
    return false;
  }
}

export function gitListSemverTags(repoDir: string): string[] {
  const raw = runGit(["tag", "--list"], { cwd: repoDir });
  if (!raw) return [];
  return raw
    .split("\n")
    .map((t) => t.trim())
    .filter((t) => parseSemverTuple(t) !== null)
    .sort(compareSemverStrings);
}

export function gitCurrentBranch(repoDir: string): string {
  return runGit(["branch", "--show-current"], { cwd: repoDir });
}

/** Push only the release branch and, when supplied, its exact tag. */
export function gitPush(repoDir: string, branch = "main", tag?: string): void {
  if (!gitHasRemote(repoDir)) return;
  // A configured push.followTags must not expand the caller's explicit refs.
  const index = Number(process.env.GIT_CONFIG_COUNT ?? "0");
  const env = { ...process.env, GIT_CONFIG_COUNT: String(index + 1),
    ["GIT_CONFIG_KEY_" + index]: "push.followTags", ["GIT_CONFIG_VALUE_" + index]: "false" };
  runGit(["push", "origin", branch, ...(tag ? ["refs/tags/" + tag] : [])], { cwd: repoDir, timeoutMs: 30000, env });
}

const GIT_EXPORT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Export every tracked file at `ref` cleanly into `destDir` using pure
 * git + node (no external tar). File contents are written atomically and
 * byte-exact (binary-safe).
 */
export function gitExportRefToDir(repoDir: string, ref: string, destDir: string): void {
  const listing = execFileSync("git", ["ls-tree", "-r", "-z", ref], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: GIT_EXPORT_MAX_BUFFER,
  });
  ensureDir(destDir);
  const windowsLinksDisabled = process.platform === "win32" && gitConfigValue(repoDir, "core.symlinks") === "false";
  for (const entry of listing.split("\0")) {
    if (!entry) continue;
    const match = /^(100644|100755|120000) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("Unsupported Git tree entry: " + entry);
    const mode = match[1]!;
    const oid = match[2]!;
    const rel = match[3]!;
    if (path.isAbsolute(rel) || rel.split("/").some((part) => part === ".." || part.toLowerCase() === ".git") ||
        (process.platform === "win32" && /[\\:]/.test(rel))) {
      throw new Error("Refusing to export unsafe tracked path: " + rel);
    }
    const content = execFileSync("git", ["cat-file", "blob", oid], {
      cwd: repoDir,
      encoding: "buffer",
      timeout: 15000,
      maxBuffer: GIT_EXPORT_MAX_BUFFER,
    });
    const file = path.join(destDir, rel);
    if (mode === "120000" && !windowsLinksDisabled) {
      const target = content.toString("utf8");
      const within = path.relative(destDir, path.resolve(path.dirname(file), target));
      if (path.isAbsolute(target) || within === ".." || within.startsWith(".." + path.sep) || path.isAbsolute(within)) {
        throw new Error("Refusing to export a symbolic link outside the pack: " + rel);
      }
      ensureDir(path.dirname(file));
      fs.symlinkSync(target, file);
    } else {
      writeFileAtomic(file, content);
      if (mode === "100755" && process.platform !== "win32") fs.chmodSync(file, 0o755);
    }
  }
}

function listRelativeFiles(dir: string): Set<string> {
  const out = new Set<string>();
  const walk = (current: string, prefix: string): void => {
    for (const ent of fs.readdirSync(current, { withFileTypes: true })) {
      if (ent.name === ".git") continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile() || ent.isSymbolicLink()) {
        out.add(rel);
      }
    }
  };
  walk(dir, "");
  return out;
}

/**
 * Create (or reset) `branchName` from HEAD and commit the exact contents of
 * `stagedDir` onto it, using a disposable temporary worktree. The main
 * working tree, its index, and its HEAD are never touched.
 *
 * Tracked files that no longer exist in `stagedDir` are deleted inside the
 * temporary worktree only; the worktree's `.git` link is preserved, and the
 * worktree is always removed in `finally`.
 */
export function gitCreateReviewBranchFromDir(
  repoDir: string,
  branchName: string,
  stagedDir: string,
  message: string
): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-review-"));
  try {
    runGit(["worktree", "add", "-B", branchName, tmpDir, "HEAD"], {
      cwd: repoDir,
      timeoutMs: 30000,
    });

    const stagedFiles = listRelativeFiles(stagedDir);
    const trackedRaw = runGit(["ls-files", "-z"], { cwd: tmpDir });
    for (const rel of trackedRaw.split("\0")) {
      if (!rel) continue;
      if (!stagedFiles.has(rel)) {
        fs.rmSync(path.join(tmpDir, rel), { force: true });
      }
    }
    for (const rel of stagedFiles) {
      const dest = path.join(tmpDir, rel);
      ensureDir(path.dirname(dest));
      fs.copyFileSync(path.join(stagedDir, rel), dest);
    }

    runGit(["add", "-A"], { cwd: tmpDir });
    if (runGit(["status", "--porcelain"], { cwd: tmpDir }).length > 0) {
      runGit([...gitIdentityArgs(tmpDir), "commit", "-m", message], { cwd: tmpDir });
    }
  } finally {
    try {
      runGit(["worktree", "remove", "--force", tmpDir], { cwd: repoDir, timeoutMs: 30000 });
    } catch {
      // Best-effort: the rmSync below still cleans the directory.
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    try {
      runGit(["worktree", "prune"], { cwd: repoDir });
    } catch {
      // Best-effort metadata cleanup.
    }
  }
}

const repoRootCache = new Map<string, string | null>();

/**
 * Resolve the git repository root containing `cwd`, with an in-process
 * cache. Returns null when the directory does not exist or is not inside a
 * git repository.
 */
export function gitResolveRepoRoot(cwd: string): string | null {
  const key = path.resolve(cwd);
  const cached = repoRootCache.get(key);
  if (cached !== undefined) return cached;

  let root: string | null = null;
  try {
    if (fs.existsSync(key) && fs.statSync(key).isDirectory()) {
      const out = runGit(["rev-parse", "--show-toplevel"], { cwd: key });
      root = out.length > 0 ? out : null;
    }
  } catch {
    root = null;
  }
  repoRootCache.set(key, root);
  return root;
}
