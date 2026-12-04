import { execFileSync } from "node:child_process";
import { applyPosixModeIfSupported, isInvalidWindowsRelativePath, isWindows } from "./platform.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copySymbolicLink, ensureDir, writeFileAtomic } from "./fs.js";

export interface GitRunOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  maxBuffer?: number;
}

/** Scope Windows long paths to this Git invocation, without persisting configuration. */
export function gitCommandArgs(args: string[]): string[] {
  return isWindows() ? ["-c", "core.longpaths=true", ...args] : args;
}

function invokeGit(args: string[], encoding: "utf8", opts?: GitRunOptions): string;
function invokeGit(args: string[], encoding: "buffer", opts?: GitRunOptions): Buffer;
function invokeGit(args: string[], encoding: "utf8" | "buffer", opts?: GitRunOptions): string | Buffer {
  const argv = gitCommandArgs(args);
  const options = {
    cwd: opts?.cwd,
    env: opts?.env,
    input: opts?.input,
    timeout: opts?.timeoutMs ?? 15000,
    ...(opts?.maxBuffer === undefined ? {} : { maxBuffer: opts.maxBuffer }),
    stdio: [opts?.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] as ["ignore" | "pipe", "pipe", "pipe"],
  };
  return encoding === "utf8" ? execFileSync("git", argv, { ...options, windowsHide: true, encoding }) :
    execFileSync("git", argv, { ...options, windowsHide: true });
}

export function runGit(args: string[], opts?: GitRunOptions): string {
  return invokeGit(args, "utf8", opts).trim();
}

export function gitReadBlob(oid: string, opts?: GitRunOptions): Buffer {
  return invokeGit(["cat-file", "blob", oid], "buffer", opts);
}

export function isGitRepo(dirPath: string, opts?: Pick<GitRunOptions, "env">): boolean {
  if (!fs.existsSync(path.join(dirPath, ".git"))) return false;
  try {
    return runGit(["rev-parse", "--is-inside-work-tree"], { cwd: dirPath, env: opts?.env }) === "true";
  } catch {
    return false;
  }
}

export function isBareGitRepo(dirPath: string): boolean {
  if (!fs.existsSync(path.join(dirPath, "HEAD")) || !fs.existsSync(path.join(dirPath, "objects"))) return false;
  try { return runGit(["rev-parse", "--is-bare-repository"], { cwd: dirPath }) === "true"; }
  catch { return false; }
}

export function gitInit(dirPath: string, branch = "main", opts?: Pick<GitRunOptions, "env">): void {
  fs.mkdirSync(dirPath, { recursive: true });
  runGit(["init", "-b", branch], { cwd: dirPath, env: opts?.env });
}

export interface RemoteTagRef {
  hash: string;
  tag: string;
  ref: string;
  peeled?: string;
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

export function gitLsRemoteTags(remoteUrl: string, cwd?: string, peel = false, env?: NodeJS.ProcessEnv): RemoteTagRef[] {
  const out = runGit(["ls-remote", "--tags", ...(peel ? [] : ["--refs"]), "--", remoteUrl], { cwd, env, timeoutMs: 8000 });
  if (!out) return [];
  const refs = new Map<string, RemoteTagRef>();
  for (const line of out.split("\n")) {
    const [hash, ref] = line.trim().split(/\s+/);
    if (!hash || !ref) continue;
    if (ref.endsWith("^{}")) {
      const entry = refs.get(ref.slice(0, -3));
      if (entry) entry.peeled = hash;
      continue;
    }
    const tag = ref.replace(/^refs\/tags\//, "");
    refs.set(ref, { hash, tag, ref });
  }
  return [...refs.values()];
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

export function gitLsRemoteHead(remoteUrl: string, branch = "main", cwd?: string, env?: NodeJS.ProcessEnv): string | null {
  try {
    const out = runGit(["ls-remote", "--", remoteUrl, `refs/heads/${branch}`], {
      cwd,
      env,
      timeoutMs: 8000,
    });
    const hash = out.split(/\s+/)[0];
    return hash || null;
  } catch {
    return null;
  }
}

export function gitClone(remoteUrl: string, destDir: string, branch = "main", env?: NodeJS.ProcessEnv): void {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  runGit(["clone", "--branch", branch, "--", remoteUrl, destDir], { env, timeoutMs: 30000 });
}

export function gitFetchAndPull(repoDir: string, branch = "main", remoteUrl = "origin"): string {
  const opts = { cwd: repoDir, timeoutMs: 20000, env: { ...process.env, GIT_WORK_TREE: path.resolve(repoDir) } };
  runGit(["fetch", "--tags", "--", resolveGitRemote(remoteUrl), "refs/heads/" + branch], opts);
  const remoteHead = runGit(["rev-parse", "--verify", "FETCH_HEAD"], opts);
  const localBranch = gitTreeOid(repoDir, "refs/heads/" + branch);
  if (localBranch === null) runGit(["checkout", "--no-overwrite-ignore", "-b", branch, remoteHead], opts);
  else runGit(["checkout", "--no-overwrite-ignore", branch], opts);
  runGit(["merge", "--ff-only", "--no-overwrite-ignore", remoteHead], opts);
  return remoteHead;
}

export function gitHasChanges(repoDir: string, opts?: { includeUntracked?: boolean }): boolean {
  const status = runGit(["status", "--porcelain", opts?.includeUntracked === false ? "--untracked-files=no" : "--untracked-files=normal"],
    { cwd: repoDir, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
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

/** Commit only paths owned by the operation; leave unrelated index/worktree data alone. */
export function gitCommitPaths(repoDir: string, message: string, paths: string[]): void {
  if (!paths.length) throw new Error("Cannot commit an empty set of owned pack paths");
  const opts = { cwd: repoDir, input: paths.join("\0") + "\0" };
  gitAddPaths([], opts);
  runGit(["--literal-pathspecs", ...gitIdentityArgs(repoDir), "commit", "--only", "-m", message, ...PATHSPEC_FROM_STDIN], opts);
}

const PATHSPEC_FROM_STDIN = ["--pathspec-from-file=-", "--pathspec-file-nul"];

function gitAddPaths(args: string[], opts: GitRunOptions): void {
  runGit(["--literal-pathspecs", ...args, "add", "-A", "--force", ...PATHSPEC_FROM_STDIN], opts);
}

export function gitTag(repoDir: string, tagName: string, message?: string, target?: string): void {
  if (message) {
    runGit([...gitIdentityArgs(repoDir), "tag", "-a", tagName, "-m", message, ...(target ? [target] : [])], {
      cwd: repoDir,
    });
  } else {
    runGit(["tag", tagName, ...(target ? [target] : [])], { cwd: repoDir });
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

/** Local paths are relative to the caller, not Git's working directory. */
export function resolveGitRemote(remote: string): string {
  return fs.existsSync(remote) ? path.resolve(remote) : remote;
}

/** Push only the release branch and, when supplied, its exact tag. */
export function gitPush(repoDir: string, branch = "main", tag?: string, remote?: string | null, transport?: NodeJS.ProcessEnv): boolean {
  return pushReleaseRefs(repoDir, branch, tag, remote, undefined, transport);
}

/** Reconciliation never allows a branch update without its selected release tag. */
export function gitPushReconciled(
  repoDir: string, branch: string, head: string, tag: string | undefined, remote: string, transport?: NodeJS.ProcessEnv,
): void {
  pushReleaseRefs(repoDir, branch, tag, remote, head, transport);
}

/** Build non-interactive env vars for Git push / push --dry-run probes. */
export function nonInteractivePushEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const index = Number(base.GIT_CONFIG_COUNT ?? "0");
  return {
    ...base,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_COUNT: String(index + 1),
    ["GIT_CONFIG_KEY_" + index]: "push.followTags",
    ["GIT_CONFIG_VALUE_" + index]: "false",
  };
}

function pushReleaseRefs(
  repoDir: string, branch: string, tag?: string, remote?: string | null, head?: string, transport?: NodeJS.ProcessEnv,
): boolean {
  const destination = resolveGitRemote(remote ?? "origin");
  // URLs, SCP-style URLs, and filesystem paths are not Git remote names.
  if (!/[/:\\]/.test(destination) && !gitHasRemote(repoDir, destination)) {
    if (destination === "origin" && remote == null) return false;
    throw new Error("Git remote is not configured: " + destination);
  }
  // A configured push.followTags must not expand the caller's explicit refs.
  const env = nonInteractivePushEnv(transport);
  const branchRef = "refs/heads/" + branch;
  const tagRef = tag ? "refs/tags/" + tag : undefined;
  runGit(["push", ...(head && tag ? ["--atomic"] : []), "--", destination, (head ?? branchRef) + ":" + branchRef,
    ...(tagRef ? [tagRef + ":" + tagRef] : [])],
    { cwd: repoDir, timeoutMs: 30000, env });
  return true;
}

const GIT_EXPORT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Export every tracked file at `ref` cleanly into `destDir` using pure
 * git + node (no external tar). File contents are written atomically and
 * byte-exact (binary-safe).
 */
export function gitExportRefToDir(
  repoDir: string, ref: string, destDir: string, opts?: { rejectSymlinksUnder?: string },
): void {
  const gitOpts = { cwd: repoDir, maxBuffer: GIT_EXPORT_MAX_BUFFER };
  const listing = invokeGit(["ls-tree", "-r", "-z", ref], "utf8", gitOpts);
  ensureDir(destDir);
  const windowsLinksDisabled = isWindows() && gitConfigValue(repoDir, "core.symlinks") === "false";
  for (const entry of listing.split("\0")) {
    if (!entry) continue;
    const match = /^(100644|100755|120000) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("Unsupported Git tree entry: " + entry);
    const mode = match[1]!;
    const oid = match[2]!;
    const rel = match[3]!;
    if (path.isAbsolute(rel) || rel.split("/").some((part) => part === ".." || part.toLowerCase() === ".git") ||
        isInvalidWindowsRelativePath(rel)) {
      throw new Error("Refusing to export unsafe tracked path: " + rel);
    }
    const content = gitReadBlob(oid, gitOpts);
    const file = path.join(destDir, rel);
    if (mode === "120000" && opts?.rejectSymlinksUnder &&
        (rel === opts.rejectSymlinksUnder || rel.startsWith(opts.rejectSymlinksUnder + "/"))) {
      throw new Error("Symbolic links are not allowed in the restored pack at " + rel);
    }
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
      if (mode === "100755") applyPosixModeIfSupported(file, 0o755);
    }
  }
}


/** NUL-delimited paths are not trimmed, quoted, or split on newlines. */
export function gitLsTrackedFiles(repoDir: string): string[] {
  return invokeGit(["ls-files", "-z"], "utf8", { cwd: repoDir, maxBuffer: GIT_EXPORT_MAX_BUFFER }).split("\0").filter(Boolean);
}

function gitIndexEntries(repoDir: string): Buffer {
  return invokeGit(["ls-files", "--stage", "-z"], "buffer", { cwd: repoDir, maxBuffer: GIT_EXPORT_MAX_BUFFER });
}

export function gitLsTrackedSymlinks(dirPath: string, opts?: Pick<GitRunOptions, "env">): string[] {
  return runGit(["ls-files", "--stage", "-z"], { cwd: dirPath, env: opts?.env, maxBuffer: GIT_EXPORT_MAX_BUFFER }).split("\0")
    .filter((entry) => entry.startsWith("120000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

export function gitHasUntrackedFiles(repoDir: string): boolean {
  return invokeGit(["ls-files", "--others", "--exclude-standard", "-z"], "buffer",
    { cwd: repoDir, maxBuffer: GIT_EXPORT_MAX_BUFFER }).length > 0;
}

export function gitTreeOid(repoDir: string, ref: string): string | null {
  try {
    return runGit(["rev-parse", "--verify", "--end-of-options", ref + "^{tree}"], { cwd: repoDir });
  } catch (error) {
    if ((error as { status?: number }).status === 128) return null;
    throw error;
  }
}

/** Apply Git clean filters and modes using a disposable index, not the live index. */
export function gitIndexTreeOid(repoDir: string, workingTree = repoDir, ownedPaths?: string[]): string {
  const gitDir = runGit(["rev-parse", "--absolute-git-dir"], { cwd: repoDir });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
    // Git for Windows also limits the explicit git-dir argument, independently
    // of core.longpaths. Use a relative pointer when both paths share a drive.
    const relativeGitDir = isWindows() ? path.relative(workingTree, gitDir) || "." : gitDir;
    const args = ["--git-dir", relativeGitDir, "--work-tree", isWindows() ? "." : path.resolve(workingTree)];
    const opts = { cwd: workingTree, env };
    runGit([...args, "read-tree", ownedPaths !== undefined && gitHasCommits(repoDir) ? "HEAD" : "--empty"], opts);
    const tracked = ownedPaths === undefined ? gitIndexEntries(repoDir) : Buffer.alloc(0);
    if (tracked.length) invokeGit([...args, "update-index", "-z", "--index-info"], "buffer", { ...opts, input: tracked });
    if (ownedPaths === undefined) runGit([...args, "add", "-A"], opts);
    else if (ownedPaths.length) gitAddPaths(args, { ...opts, input: ownedPaths.join("\0") + "\0" });
    return runGit([...args, "write-tree"], opts);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function pathEntry(file: string): fs.Stats | undefined {
  try { return fs.lstatSync(file); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

function writePackEntry(source: string, dest: string): void {
  const st = fs.lstatSync(source);
  if (st.isSymbolicLink()) {
    fs.rmSync(dest, { force: true });
    ensureDir(path.dirname(dest));
    copySymbolicLink(source, dest);
  } else if (st.isFile()) {
    writeFileAtomic(dest, fs.readFileSync(source));
    applyPosixModeIfSupported(dest, st.mode & 0o777);
  } else {
    throw new Error("Unsupported staged pack entry: " + source);
  }
}

/** Snapshot tracked worktree files only. Never read through a substituted parent link. */
export function copyTrackedWorkTree(repoDir: string, destination: string): void {
  ensureDir(destination);
  const root = path.resolve(repoDir);
  for (const rel of gitLsTrackedFiles(root)) {
    const source = path.join(root, rel);
    let dir = path.dirname(source);
    let reachable = true;
    while (dir !== root) {
      if (!pathEntry(dir)?.isDirectory()) { reachable = false; break; }
      dir = path.dirname(dir);
    }
    if (reachable && pathEntry(source)) writePackEntry(source, path.join(destination, rel));
  }
}

const workTreePathKey = (rel: string) => isWindows() ? rel.toLowerCase() : rel;

function packEntries(stagingDir: string): Map<string, string> {
  const staged = new Map<string, string>();
  const walk = (dir: string, rel = "") => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git") continue;
      const next = rel ? rel + "/" + entry.name : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, next);
      else {
        if ((!entry.isFile() && !entry.isSymbolicLink()) || staged.has(workTreePathKey(next))) {
          throw new Error("Unsupported or conflicting staged pack entry: " + next);
        }
        staged.set(workTreePathKey(next), next);
      }
    }
  };
  walk(stagingDir);
  return staged;
}

export function gitOwnedPackPaths(repoDir: string, stagingDir: string): string[] {
  return ownedPackPaths(gitLsTrackedFiles(repoDir), packEntries(stagingDir));
}

function ownedPackPaths(tracked: string[], staged: Map<string, string>): string[] {
  return [...new Map([...tracked.map((rel) => [workTreePathKey(rel), rel] as const), ...staged]).values()];
}

interface MirrorJournal {
  beforeFileChange(file: string): void;
  removeDirectory(dir: string): void;
}

/** Preflight the entire mirror before changing the Git working tree. */
export function syncGitWorkTreeFromDir(stagingDir: string, repoDir: string, journal?: MirrorJournal): string[] {
  const key = workTreePathKey;
  const trackedPaths = gitLsTrackedFiles(repoDir);
  const tracked = new Set(trackedPaths.map(key));
  const staged = packEntries(stagingDir);
  const collision = (rel: string): never => {
    throw new Error("Refusing to overwrite untracked or ignored path: " + rel);
  };
  const checkReplaceableDir = (rel: string): void => {
    const entries = fs.readdirSync(path.join(repoDir, rel), { withFileTypes: true });
    if (entries.length === 0) collision(rel);
    for (const entry of entries) {
      const child = rel + "/" + entry.name;
      if (entry.name.toLowerCase() === ".git") collision(child);
      if (entry.isDirectory()) checkReplaceableDir(child);
      else if (!tracked.has(key(child)) || staged.has(key(child))) collision(child);
    }
  };

  for (const rel of staged.values()) {
    const parts = rel.split("/");
    let parent = "";
    let blockedByTracked = false;
    for (const part of parts.slice(0, -1)) {
      parent = parent ? parent + "/" + part : part;
      const entry = pathEntry(path.join(repoDir, parent));
      if (entry && !entry.isDirectory()) {
        if (!tracked.has(key(parent)) || staged.has(key(parent))) collision(parent);
        blockedByTracked = true;
        break;
      }
    }
    if (blockedByTracked) continue;
    const existing = pathEntry(path.join(repoDir, rel));
    if (existing?.isDirectory()) checkReplaceableDir(rel);
    else if (existing && !tracked.has(key(rel))) collision(rel);
  }

  const dirs = new Set<string>();
  for (const rel of trackedPaths) {
    if (staged.has(key(rel))) continue;
    const parts = rel.split("/");
    const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
    if (parents.some((parent) => !pathEntry(path.join(repoDir, parent))?.isDirectory())) continue;
    const dest = path.join(repoDir, rel);
    const entry = pathEntry(dest);
    if (entry && !entry.isDirectory()) {
      journal?.beforeFileChange(dest);
      fs.unlinkSync(dest);
      for (const parent of parents) dirs.add(parent);
    }
  }
  for (const rel of [...dirs].sort((a, b) => b.length - a.length)) {
    const dir = path.join(repoDir, rel);
    if (fs.readdirSync(dir).length === 0) {
      if (journal) journal.removeDirectory(dir);
      else fs.rmdirSync(dir);
    }
  }
  for (const rel of staged.values()) {
    const dest = path.join(repoDir, rel);
    journal?.beforeFileChange(dest);
    writePackEntry(path.join(stagingDir, rel), dest);
  }
  return ownedPackPaths(trackedPaths, staged);
}

/** Roll back only the paths and Git state owned by a failed local release. */
export function withGitReleaseTransaction<T>(
  repoDir: string, tag: string, action: (mirror: (stagingDir: string) => string[]) => T,
): T {
  const opts = { cwd: repoDir };
  const head = gitHeadHash(repoDir);
  const tagExisted = gitTagExists(repoDir, tag);
  return withGitWorkTreeTransaction(repoDir, action, [
    () => {
      if (!tagExisted && gitTagExists(repoDir, tag)) runGit(["update-ref", "-d", "refs/tags/" + tag], opts);
    },
    () => {
      const now = gitHeadHash(repoDir);
      if (now === head) return;
      if (head) runGit(["update-ref", "HEAD", head, ...(now ? [now] : [])], opts);
      else if (now) runGit(["update-ref", "-d", "HEAD", now], opts);
    },
  ]);
}

/** Restore exact index bytes and mirror writes on failure. Callers using an
 * atomic ref transaction must commit it last, so refs need no compensation. */
export function withGitWorkTreeTransaction<T>(
  repoDir: string, action: (mirror: (stagingDir: string) => string[]) => T, undoRefs: Array<() => void> = [],
): T {
  const opts = { cwd: repoDir };
  const index = runGit(["rev-parse", "--path-format=absolute", "--git-path", "index"], opts);
  const indexBytes = pathEntry(index) ? fs.readFileSync(index) : undefined;
  const backup = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-release-"));
  const undo: Array<() => void> = [];
  const journal: MirrorJournal = {
    beforeFileChange(file) {
      const existing = pathEntry(file);
      if (existing) {
        const saved = path.join(backup, String(undo.length), path.basename(file));
        writePackEntry(file, saved);
        undo.push(() => writePackEntry(saved, file));
      } else {
        const missing: string[] = [];
        for (let dir = path.dirname(file); !pathEntry(dir); dir = path.dirname(dir)) missing.push(dir);
        undo.push(() => {
          if (pathEntry(file)) fs.unlinkSync(file);
          for (const dir of missing) if (pathEntry(dir)) fs.rmdirSync(dir);
        });
      }
    },
    removeDirectory(dir) {
      const mode = fs.lstatSync(dir).mode & 0o777;
      fs.rmdirSync(dir);
      undo.push(() => { fs.mkdirSync(dir, { mode }); });
    },
  };
  try {
    return action((stagingDir) => syncGitWorkTreeFromDir(stagingDir, repoDir, journal));
  } catch (failure) {
    const errors: unknown[] = [];
    const restore = (fn: () => void) => { try { fn(); } catch (error) { errors.push(error); } };
    for (const undoRef of undoRefs) restore(undoRef);
    for (const restorePath of undo.reverse()) restore(restorePath);
    restore(() => {
      if (indexBytes === undefined) {
        if (pathEntry(index)) fs.unlinkSync(index);
      } else if (!pathEntry(index) || !indexBytes.equals(fs.readFileSync(index))) {
        writeFileAtomic(index, indexBytes);
      }
    });
    if (errors.length) throw new AggregateError([failure, ...errors], "Local pack release failed and restoration was incomplete");
    throw failure;
  } finally {
    try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* Cleanup cannot undo an already committed transaction. */ }
  }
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

    const ownedPaths = syncGitWorkTreeFromDir(stagedDir, tmpDir);
    if (gitIndexTreeOid(tmpDir, tmpDir, ownedPaths) !== gitTreeOid(tmpDir, "HEAD")) {
      gitCommitPaths(tmpDir, message, ownedPaths);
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
