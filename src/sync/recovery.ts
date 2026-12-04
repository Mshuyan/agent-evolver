import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../utils/fs.js";
import { gitCurrentBranch, gitHeadHash, gitIdentityArgs, gitLsTrackedFiles, runGit } from "../utils/git.js";

const REF = "refs/agent-evolver/recovery/";
const DATA = "refs/agent-evolver/recovery-data/";
const RETENTION_MS = 30 * 86400_000;
const MAX = 64 * 1024 * 1024;
const ID = /^(\d{13})-([a-z][a-z0-9-]*)-([a-f0-9]{12})$/;
const OPERATIONS = [
  ["rebase", ["rebase-merge", "rebase-apply"]],
  ["merge", ["MERGE_HEAD"]],
  ["cherry-pick", ["CHERRY_PICK_HEAD"]],
  ["revert", ["REVERT_HEAD"]],
  ["sequencer", ["sequencer"]],
  ["bisect", ["BISECT_START"]],
] as const;
const OP_METADATA = /^(ORIG_HEAD|AUTO_MERGE|REBASE_HEAD|SQUASH_MSG|MERGE_.*|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-(?:apply|merge)|sequencer|BISECT_.*)$/;
type Entry = { mode: string; oid: string };
type GitTree = Map<string, Entry>;

export interface RecoveryRecord {
  id: string;
  ref: string;
  head: string | null;
  branch: string;
  reason: string;
  createdAt: string;
  files: string[];
}

export interface PackRecovery extends RecoveryRecord {
  commit: string;
  untracked: string[];
  hidden: string[];
}

export function gitDirectory(cwd: string): string {
  return runGit(["rev-parse", "--absolute-git-dir"], { cwd });
}

function gitPath(cwd: string, name: string): string {
  return runGit(["rev-parse", "--path-format=absolute", "--git-path", name], { cwd });
}

export function gitOperation(dir: string): typeof OPERATIONS[number][0] | undefined {
  return OPERATIONS.find(([, names]) => names.some((name) => fs.existsSync(path.join(dir, name))))?.[0];
}

export function recoveryState(cwd: string): {
  dir: string; operation?: ReturnType<typeof gitOperation>; hidden: string[]; sparseCandidates: string[]; untracked: string[];
} {
  const dir = gitDirectory(cwd);
  const opts = { cwd, maxBuffer: MAX, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } };
  const flags = runGit(["ls-files", "-v", "-z"], opts).split("\0");
  const hidden = flags.filter((item) => /^(?:S|[a-z]) /.test(item)).map((item) => item.slice(2));
  const sparseCandidates = flags.filter((item) => /^[Ss] /.test(item)).map((item) => item.slice(2));
  const untracked = runGit(["ls-files", "--others", "--exclude-standard", "-z"], opts).split("\0").filter(Boolean);
  return { dir, operation: gitOperation(dir), hidden, sparseCandidates, untracked };
}

function hash(cwd: string, input: Buffer | string): string {
  return runGit(["hash-object", "-w", "--stdin"], { cwd, input, timeoutMs: 60_000 });
}

function writeTree(cwd: string, index: string, entries: GitTree): string {
  const opts = { cwd, env: { ...process.env, GIT_INDEX_FILE: index }, timeoutMs: 60_000 };
  runGit(["read-tree", "--empty"], opts);
  if (entries.size) {
    runGit(["update-index", "-z", "--index-info"], { ...opts, input: [...entries]
      .map(([file, entry]) => entry.mode + " " + entry.oid + "\t" + file + "\0").join("") });
  }
  return runGit(["write-tree"], opts);
}

function commitTree(cwd: string, tree: string, message: string, parent?: string | null): string {
  return runGit([...gitIdentityArgs(cwd), "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], { cwd });
}

function walk(root: string, visitor: (file: string, absolute: string, stat: fs.Stats) => void, prefix = "", excludeRootGit = true): void {
  for (const entry of fs.readdirSync(root)) {
    if (excludeRootGit && !prefix && entry.toLowerCase() === ".git") continue;
    const absolute = path.join(root, entry);
    const file = prefix + entry;
    const stat = fs.lstatSync(absolute);
    if (stat.isDirectory()) walk(absolute, visitor, file + "/", excludeRootGit);
    else visitor(file, absolute, stat);
  }
}

function transaction(cwd: string, commands: string[]): void {
  runGit(["update-ref", "--stdin"], { cwd, input: ["start", ...commands, "prepare", "commit", ""].join("\n") });
}

/** The worktree ref holds raw tracked and publishable untracked bytes. The
 * paired private ref roots the index, every stage blob, ignored files and
 * operation metadata, so Git GC cannot drop any of them. */
export function snapshotRecovery(cwd: string, temp: string, reason: string, involved: string[] = [], incoming?: string): PackRecovery {
  if (!/^[a-z][a-z0-9-]*$/.test(reason)) throw new Error("Invalid recovery reason");
  const state = recoveryState(cwd);
  const head = gitHeadHash(cwd);
  const branch = gitCurrentBranch(cwd);
  const stage = runGit(["ls-files", "--stage", "-z"], { cwd, maxBuffer: MAX }).split("\0").filter(Boolean);
  const expected = new Map<string, Entry>();
  const files: GitTree = new Map();
  const recovery: GitTree = new Map();
  const privateFiles: Record<string, string> = Object.create(null) as Record<string, string>;
  const addPrivate = (name: string, entry: Entry) => {
    const key = "private/" + createHash("sha256").update(name).digest("hex");
    privateFiles[name] = key;
    recovery.set(key, entry);
  };
  const encode = (file: string, stat: fs.Stats, mode?: string): Entry => {
    if (stat.isSymbolicLink()) return { mode: "120000", oid: hash(cwd, fs.readlinkSync(file, { encoding: "buffer" })) };
    if (!stat.isFile()) throw new Error("Cannot snapshot a special filesystem entry: " + file);
    const body = fs.readFileSync(file);
    return { mode: process.platform === "win32" ? mode ?? "100644" : stat.mode & 0o111 ? "100755" : "100644",
      oid: hash(cwd, body) };
  };
  for (const entry of stage) {
    const match = /^(100644|100755|120000|160000) ([a-f0-9]+) ([0-3])\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("Cannot snapshot an unsupported index entry");
    const [, mode, oid, stageNumber, file] = match as unknown as [string, string, string, string, string];
    if (mode === "160000") {
      // The submodule object database and checkout are inside the backed-up
      // worktree metadata/physical files, not the parent repo object database.
      expected.set(file, { mode, oid });
    } else {
      recovery.set("staged/" + oid, { mode: "100644", oid });
      const previous = expected.get(file);
      if (!previous || stageNumber === "0") expected.set(file, { mode, oid });
    }
  }
  const untracked = new Set(state.untracked.filter((file) => !file.endsWith("/")));
  // Nested Git working copies are kept private, not turned into tracked files
  // in the rule pack. Their original location is not cleaned automatically.
  walk(cwd, (file, absolute, stat) => {
    const mode = expected.get(file)?.mode;
    const captured = encode(absolute, stat, mode === "160000" ? undefined : mode);
    if ((expected.has(file) || untracked.has(file)) && !file.split("/").some((p) => /^\.git$/i.test(p))) files.set(file, captured);
    else addPrivate("worktree/" + file, captured);
  });
  const missingHidden: string[] = [];
  let sparse = false;
  if (state.sparseCandidates.length) {
    try { sparse = runGit(["config", "--bool", "--get", "core.sparseCheckout"], { cwd }) === "true"; }
    catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
  }
  for (const file of sparse ? state.sparseCandidates : []) {
    const entry = expected.get(file);
    // Intentionally absent sparse files are not a user deletion.
    if (entry && entry.mode !== "160000" && !files.has(file)) {
      files.set(file, entry);
      missingHidden.push(file);
    }
  }
  const indexFile = gitPath(cwd, "index");
  if (fs.existsSync(indexFile)) recovery.set("index", { mode: "100644", oid: hash(cwd, fs.readFileSync(indexFile)) });
  for (const name of fs.readdirSync(state.dir)) {
    if (!(OP_METADATA.test(name) || /^sharedindex\.[a-f\d]+$/.test(name))) continue;
    const file = path.join(state.dir, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) walk(file, (rel, full, s) => addPrivate("git/" + rel, encode(full, s)), name + "/", false);
    else addPrivate("git/" + name, encode(file, stat));
  }
  const auxiliaryRefs = runGit(["for-each-ref", "--format=%(refname) %(objectname)", "refs/bisect/"], { cwd });
  const now = Date.now();
  const id = now + "-" + reason + "-" + randomUUID().replaceAll("-", "").slice(0, 12);
  const workTree = writeTree(cwd, path.join(temp, "recovery-work-" + id), files);
  const commit = commitTree(cwd, workTree, "chore(pack): 保存本机未提交改动 (" + reason + ")", head);
  const affected = head ? runGit(["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", head, commit], { cwd, maxBuffer: MAX })
    .split("\0").filter(Boolean) : [...files.keys()];
  const record: RecoveryRecord = { id, reason, ref: REF + id, createdAt: new Date(now).toISOString(), head, branch,
    files: [...new Set([...affected, ...involved, ...state.hidden, ...state.untracked,
      ...stage.flatMap((entry) => /^[^\t]+ [123]\t/.test(entry) ? [entry.slice(entry.indexOf("\t") + 1)] : [])])].sort() };
  const metadata = { ...record, originalIndex: stage, missingHidden, privateFiles, auxiliaryRefs, incoming };
  recovery.set("snapshot.json", { mode: "100644", oid: hash(cwd, JSON.stringify(metadata, null, 2) + "\n") });
  const metadataOid = commitTree(cwd, writeTree(cwd, path.join(temp, "recovery-meta-" + id), recovery), "记录规则包恢复现场", incoming);
  transaction(cwd, ["create " + record.ref + " " + commit, "create " + DATA + id + " " + metadataOid]);
  return { ...record, commit, untracked: state.untracked, hidden: state.hidden };
}

export function recoveryWarning(ref: string, message: string): string {
  return "已自动" + message + "，原现场已备份至 " + ref + "，可用 agent-evolver recovery list 查看";
}

function refs(cwd: string) {
  return runGit(["for-each-ref", "--sort=-refname", "--format=%(refname) %(objectname)", REF], { cwd })
    .split("\n").filter(Boolean).map((line) => {
      const [ref, hash] = line.split(" ") as [string, string];
      return { id: ref.slice(REF.length), ref, hash };
    });
}

export function listPackRecoveries(cwd: string): RecoveryRecord[] {
  return refs(cwd).flatMap(({ id, ref }) => {
    const parsed = ID.exec(id);
    if (!parsed) return [];
    const record = JSON.parse(runGit(["show", DATA + id + ":snapshot.json"], { cwd, maxBuffer: MAX })) as RecoveryRecord;
    if (record.id !== id || record.ref !== ref) throw new Error("Recovery metadata does not match its ref");
    const { reason, createdAt, head, branch, files } = record;
    return [{ id, ref, reason, createdAt, head, branch, files }];
  });
}

export function resolvePackRecovery(cwd: string, id: string): { ref: string; commit: string } {
  if (!ID.test(id)) throw new Error("Invalid recovery ID");
  const ref = REF + id;
  return { ref, commit: runGit(["rev-parse", "--verify", ref + "^{commit}"], { cwd }) };
}

export function prunePackRecoveries(cwd: string, now = Date.now()): void {
  for (const { id, ref, hash } of refs(cwd)) {
    const match = ID.exec(id);
    if (!match || now - Number(match[1]) < RETENTION_MS) continue;
    const data = runGit(["rev-parse", "--verify", DATA + id], { cwd });
    transaction(cwd, ["delete " + ref + " " + hash, "delete " + DATA + id + " " + data]);
  }
}

/** Find only non-index entries a candidate file must replace or traverse. */
export function checkoutBlockers(cwd: string, candidate: Iterable<string>): string[] {
  const fold = (file: string) => process.platform === "win32" || process.platform === "darwin" ? file.toLowerCase() : file;
  const tracked = new Set(gitLsTrackedFiles(cwd).map(fold));
  const blockers = new Set<string>();
  const visit = (file: string) => {
    const full = path.join(cwd, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) return;
    const name = fold(file);
    if (stat.isDirectory()) {
      if (![...tracked].some((entry) => entry.startsWith(name + "/"))) blockers.add(file);
      else for (const child of fs.readdirSync(full)) visit(file + "/" + child);
    } else if (!tracked.has(name)) blockers.add(file);
  };
  for (const file of candidate) {
    const parts = file.split("/");
    let blocked = false;
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      const current = fs.lstatSync(path.join(cwd, parent), { throwIfNoEntry: false });
      if (!current || current.isDirectory()) continue;
      if (!tracked.has(fold(parent))) blockers.add(parent);
      blocked = true;
      break;
    }
    if (!blocked) visit(file);
  }
  const all = [...blockers].sort();
  return all.filter((file) => !all.some((parent) => parent !== file && fold(file).startsWith(fold(parent) + "/")));
}

/** Once recovery refs are durable, isolate blockers without following links.
 * Move them back if any ordinary activation step fails. */
export function withQuarantine<T>(cwd: string, blockers: string[], action: () => T): T {
  if (!blockers.length) return action();
  const holding = fs.mkdtempSync(path.join(path.dirname(cwd), ".agent-evolver-quarantine-"));
  const moves: Array<{ old: string; temporary: string }> = [];
  let safeCleanup = true;
  try {
    for (const [index, file] of blockers.entries()) {
      const old = path.join(cwd, file);
      const temporary = path.join(holding, String(index));
      fs.renameSync(old, temporary);
      moves.push({ old, temporary });
    }
    return action();
  } catch (error) {
    const failures: unknown[] = [error];
    for (const { old, temporary } of moves.reverse()) {
      try {
        if (fs.lstatSync(old, { throwIfNoEntry: false })) throw new Error("Cannot restore a quarantined path over another file");
        fs.mkdirSync(path.dirname(old), { recursive: true });
        fs.renameSync(temporary, old);
      } catch (undo) { failures.push(undo); }
    }
    if (failures.length > 1) {
      safeCleanup = false;
      throw new AggregateError(failures, "Failed to restore quarantined paths; backups retained");
    }
    throw error;
  } finally {
    if (safeCleanup) {
      try { fs.rmSync(holding, { recursive: true, force: true }); } catch { /* The recovery ref still preserves all bytes. */ }
    }
  }
}

function marker(cwd: string): string {
  return path.join(gitDirectory(cwd), "agent-evolver-activation.json");
}

export function hasInterruptedActivation(cwd: string): boolean {
  return fs.existsSync(marker(cwd));
}

export function withActivationMarker<T>(cwd: string, target: string, action: () => T, compensates: boolean): T {
  const file = marker(cwd);
  writeJsonAtomic(file, { schema: 1, previous: gitHeadHash(cwd), next: target, branch: gitCurrentBranch(cwd) });
  try {
    const value = action();
    try { fs.unlinkSync(file); } catch { /* The committed checkout is safe; retry checkpoint cleanup on the next check. */ }
    return value;
  } catch (error) {
    if (compensates && !(error instanceof AggregateError)) {
      try { fs.unlinkSync(file); } catch { /* Next check will still verify the interrupted checkout. */ }
    }
    throw error;
  }
}

function abortOperation(cwd: string, operation: NonNullable<ReturnType<typeof gitOperation>>) {
  const args = operation === "bisect" ? ["bisect", "reset"] : operation === "sequencer"
    ? ["cherry-pick", "--abort"] : [operation, "--abort"];
  try { runGit(args, { cwd }); }
  catch {
    // The files and objects below are already anchored by snapshotRecovery.
    // --quit clears Git's operation bookkeeping without guessing a target.
    const quit = operation === "sequencer" ? "cherry-pick" : operation;
    if (quit !== "bisect") {
      try { runGit([quit, "--quit"], { cwd }); } catch { /* Remove only this backed-up operation's metadata below. */ }
    }
    const dir = gitDirectory(cwd);
    if (gitOperation(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (!OP_METADATA.test(name) || name === "ORIG_HEAD") continue;
        fs.rmSync(path.join(dir, name), { force: true, recursive: true });
      }
    }
  }
}

/** Only call after a successful snapshot. Ignore ordinary ignored files;
 * a nested untracked checkout is moved aside, never published as pack data. */
export function restoreCleanCheckout(cwd: string, branch: string, target: string, captured: PackRecovery): void {
  runGit(["check-ref-format", "refs/heads/" + branch], { cwd });
  withActivationMarker(cwd, target, () => {
    const state = recoveryState(cwd);
    if (state.operation) abortOperation(cwd, state.operation);
    const hidden = recoveryState(cwd).hidden;
    if (hidden.length) {
      for (const flag of ["--no-assume-unchanged", "--no-skip-worktree"]) {
        runGit(["update-index", flag, "-z", "--stdin"], { cwd, input: hidden.join("\0") + "\0" });
      }
    }
    const backed = new Set(captured.untracked);
    const nested = recoveryState(cwd).untracked.filter((file) => file.endsWith("/") && backed.has(file))
      .map((file) => file.slice(0, -1));
    withQuarantine(cwd, nested, () => {
      // Git handles tracked changes and keeps the previous branch ref untouched.
      runGit(["-c", "core.sparseCheckout=false", "checkout", "--force", "--no-recurse-submodules", "-B", branch, target], { cwd });
      // --force does not clean untracked paths left behind by an invalid snapshot.
      const candidates = recoveryState(cwd).untracked.filter((file) => !file.endsWith("/") && backed.has(file));
      for (let start = 0; start < candidates.length; start += 20) {
        runGit(["--literal-pathspecs", "clean", "-f", "--", ...candidates.slice(start, start + 20)], { cwd });
      }
    });
  }, false);
}
