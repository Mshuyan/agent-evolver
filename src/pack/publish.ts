import fs from "node:fs";
import { applyPosixModeIfSupported, isWindows } from "../utils/platform.js";
import os from "node:os";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import type { EvolutionProposal, FailedSource, LintResult, ReviewContentBinding, VersionScorecard } from "../types.js";
import { copyDirAtomic, ensureDir, readJson, writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";
import {
  compareSemverStrings,
  gitCommitAll,
  gitCommitPaths,
  gitCreateReviewBranchFromDir,
  gitCurrentBranch,
  gitExportRefToDir,
  gitHasChanges,
  gitHasCommits,
  gitListSemverTags,
  gitIndexTreeOid,
  gitTreeOid,
  syncGitWorkTreeFromDir,
  withGitReleaseTransaction,
  gitPush,
  gitTag,
  gitTagExists,
  isGitRepo,
  runGit,
} from "../utils/git.js";
import { HARD_MAX_BYTES, HARD_MAX_CHINESE_CHARS, HARD_MAX_PRINCIPLE_CHINESE_CHARS, HARD_MAX_PRINCIPLES, lintPack } from "./lint.js";
import {
  bumpSemver,
  isRevertedVersion,
  mergeRevertedVersionRanges,
  prependChangelogEntry,
  readManifest,
  writeManifest,
} from "./manifest.js";

import { fingerprintPackTree, fingerprintReviewBundle, reviewArtifactStem, sha256 } from "./review-content.js";
import { ForwardRevertValidationError, reversePackTree, singleRevertedVersion, type InverseChoices } from "./forward-revert.js";
export { fingerprintPackTree } from "./review-content.js";

export function assertPublishBranch(packDir: string, branch?: string): void {
  if (branch === undefined) return;
  const current = gitCurrentBranch(packDir);
  if (current !== branch) {
    throw new Error("Checked-out branch " + (current || "(detached HEAD)") + " does not match configured branch " + branch);
  }
}

export interface PublishOptions {
  autoGitCommitTag: boolean;
  autoGitPush: boolean;
  extraDenylist?: string[];
  commitMessage?: string;
  /**
   * Branch to push when autoGitPush is enabled (config.pack.branch).
   * Defaults to "main" only for backward compatibility with old callers.
   */
  branch?: string;
  remote?: string | null;
  ownedPaths?: string[];
  /** v2 commits locally; only a confirmed remote publication gets a public tag. */
  deferTag?: boolean;
}

export interface PublishResult {
  version: string;
  tag: string;
  committed: boolean;
  pushed: boolean;
  lint: LintResult;
}

const LOCAL_RELEASES = "refs/agent-evolver/local-releases/";

function localReleaseRef(tag: string): string {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("Invalid local publication version");
  return LOCAL_RELEASES + tag;
}

function localReleaseCommit(packDir: string, tag: string): string | undefined {
  try { return runGit(["rev-parse", "--verify", localReleaseRef(tag) + "^{commit}"], { cwd: packDir }); }
  catch { return undefined; }
}

export function selectRuleReleaseCommit(packDir: string, tag: string, preferLocal?: boolean, expected?: string): string | undefined {
  const name = tag.startsWith("v") ? tag : "v" + tag;
  if (!/^v\d+\.\d+\.\d+$/.test(name)) return undefined;
  const local = localReleaseCommit(packDir, name);
  const publicTag = [tag, name, name.slice(1)].find((candidate) => gitTagExists(packDir, candidate));
  const published = publicTag && taggedCommit(packDir, publicTag);
  // Retry the exact previously selected publication. A private ref sharing the
  // version number with an immutable public tag must not change that selection.
  if (expected) return expected === local || expected === published ? expected : undefined;
  return preferLocal ? local ?? published : published ?? local;
}

function knownReleaseTags(packDir: string, remoteReleases?: ReadonlyMap<string, string>): string[] {
  const tags = [...new Set([...gitListSemverTags(packDir), ...(remoteReleases?.keys() ?? [])])];
  const labels = new Set(tags.map((tag) => tag.replace(/^v/, "")));
  const local = runGit(["for-each-ref", "--format=%(refname)", LOCAL_RELEASES], { cwd: packDir });
  for (const ref of local.split("\n")) {
    const tag = ref.slice(LOCAL_RELEASES.length);
    if (/^v\d+\.\d+\.\d+$/.test(tag) && !labels.has(tag.slice(1))) tags.push(tag);
  }
  return tags.sort(compareSemverStrings);
}

export function publishPackChanges(
  packDir: string,
  opts: PublishOptions
): PublishResult {
  const lint = lintPack(packDir, { extraDenylist: opts.extraDenylist });
  if (!lint.ok) {
    const details = lint.issues
      .filter((i) => i.severity === "error")
      .map((i) => `[${i.code}] ${i.file}: ${i.message}`)
      .join("\n");
    throw new Error(`Pack failed lint hard gate before publish:\n${details}`);
  }

  const manifest = readManifest(packDir);
  const tag = `v${manifest.packVersion}`;
  let committed = false;
  let pushed = false;

  if (opts.autoGitCommitTag && isGitRepo(packDir)) {
    // Idempotent release: when the version tag already exists, never create a
    // redundant commit or move the existing tag to a different commit.
    assertPublishBranch(packDir, opts.branch ?? (opts.autoGitPush ? "main" : undefined));
    if (!opts.deferTag && gitTagExists(packDir, tag)) {
      if (gitIndexTreeOid(packDir, packDir, opts.ownedPaths) !== gitTreeOid(packDir, "refs/tags/" + tag)) {
        throw new Error("Refusing idempotent publish: existing tag " + tag + " differs from the live pack content");
      }
    } else {
      const message = opts.commitMessage ?? `chore(pack): release ${tag}`;
      if (opts.ownedPaths !== undefined) {
        const expected = gitIndexTreeOid(packDir, packDir, opts.ownedPaths);
        if (expected !== gitTreeOid(packDir, "HEAD")) {
          gitCommitPaths(packDir, message, opts.ownedPaths);
          committed = true;
          if (gitTreeOid(packDir, "HEAD") !== expected) throw new Error("Release commit does not match the intended pack tree");
        }
      } else if (!gitHasCommits(packDir) || gitHasChanges(packDir)) {
        gitCommitAll(packDir, message);
        committed = true;
      }
      if (opts.deferTag) runGit(["update-ref", localReleaseRef(tag), "HEAD"], { cwd: packDir });
      else gitTag(packDir, tag, `Methodology pack ${tag}`);
    }
    if (opts.autoGitPush && !opts.deferTag) pushed = gitPush(packDir, opts.branch ?? "main", tag, opts.remote);
  }

  return {
    version: manifest.packVersion,
    tag,
    committed,
    pushed,
    lint,
  };
}

export interface RollbackOptions {
  toTag?: string;
  revertTag?: string;
  expectedHead?: string;
  expectedPreview?: string;
  reason: string;
  autoGitCommitTag?: boolean;
  autoGitPush?: boolean;
  deferPush?: boolean;
  deferTag?: boolean;
  preferLocalRelease?: boolean;
  inverseChoices?: InverseChoices;
  expectedRevertCommit?: string;
  /** Read-only view of reachable tags from the configured remote for --to. */
  remoteReleases?: ReadonlyMap<string, string>;
  extraDenylist?: string[];
  /** Allow rolling "forward" to a tag newer than the current version. */
  force?: boolean;
  /** Branch to push when autoGitPush is enabled (config.pack.branch). */
  branch?: string;
  remote?: string | null;
}

export interface RollbackResult {
  restoredFromTag: string;
  newVersion: string;
  newTag: string;
  revertedReleases?: string[];
}

/**
 * Normalize a `--to` argument against existing tags: `1.0.0` is recognized as
 * `v1.0.0` when that tag exists (and vice versa). Unknown values are returned
 * unchanged so the caller can report a precise "does not exist" error.
 */
function normalizeRollbackTarget(toTag: string | undefined, tags: string[]): string | undefined {
  const trimmed = toTag?.trim();
  if (!trimmed) return undefined;
  if (tags.includes(trimmed)) return trimmed;
  const withV = trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
  if (tags.includes(withV)) return withV;
  const withoutV = trimmed.replace(/^v/, "");
  if (tags.includes(withoutV)) return withoutV;
  return trimmed;
}

function taggedCommit(packDir: string, tag: string): string {
  return runGit(["rev-parse", "--verify", "refs/tags/" + tag + "^{commit}"], { cwd: packDir });
}

function ancestorOf(packDir: string, parent: string, child: string): boolean {
  try { runGit(["merge-base", "--is-ancestor", parent, child], { cwd: packDir }); return true; }
  catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

export function previewPackRollback(packDir: string, toTag: string, remoteReleases?: ReadonlyMap<string, string>): {
  head: string; target: string; releases: string[]; confirmation: string;
} {
  const tags = knownReleaseTags(packDir, remoteReleases);
  const target = normalizeRollbackTarget(toTag, tags);
  if (!target || !tags.includes(target)) throw new Error("Requested rollback tag does not exist");
  const head = runGit(["rev-parse", "HEAD"], { cwd: packDir });
  const targetCommit = remoteReleases?.get(target) ?? selectRuleReleaseCommit(packDir, target);
  if (!targetCommit || !ancestorOf(packDir, targetCommit, head)) throw new Error("Target rollback release is not in the current pack history");
  const affected = tags.flatMap((tag) => {
    if (compareSemverStrings(tag, target) <= 0) return [];
    const commit = remoteReleases?.get(tag) ?? selectRuleReleaseCommit(packDir, tag);
    return commit && ancestorOf(packDir, commit, head) ? [[tag, commit] as const] : [];
  });
  const releases = affected.map(([tag]) => tag);
  const confirmation = sha256(JSON.stringify([head, [[target, targetCommit], ...affected]]));
  return { head, target, releases, confirmation };
}

/** Replace owned pack content, preserving Git metadata and untracked paths. */
export function syncStagingToRepo(stagingDir: string, repoDir: string): string[] {
  if (isGitRepo(repoDir)) return syncGitWorkTreeFromDir(stagingDir, repoDir);
  const owned: string[] = [];
  const mirror = (source: string, dest: string) => {
    ensureDir(dest);
    const staged = new Map(fs.readdirSync(source, { withFileTypes: true }).map((entry) => [entry.name, entry]));
    for (const entry of fs.readdirSync(dest, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const chosen = staged.get(entry.name);
      if (!chosen || chosen.isDirectory() !== entry.isDirectory() || entry.isSymbolicLink()) {
        fs.rmSync(path.join(dest, entry.name), { recursive: true, force: true });
      }
    }
    for (const entry of staged.values()) {
      if (entry.name === ".git") continue;
      const from = path.join(source, entry.name);
      const to = path.join(dest, entry.name);
      if (!entry.isDirectory()) owned.push(path.relative(repoDir, to).split(path.sep).join("/"));
      if (entry.isDirectory()) {
        mirror(from, to);
        if (fs.readdirSync(to).length === 0) fs.rmdirSync(to);
      } else if (entry.isSymbolicLink()) {
        fs.rmSync(to, { force: true });
        fs.symlinkSync(fs.readlinkSync(from), to);
      } else if (entry.isFile()) {
        writeFileAtomic(to, fs.readFileSync(from));
        // Do not stat the source for POSIX mode bits on Windows.
        if (!isWindows()) applyPosixModeIfSupported(to, fs.statSync(from).mode & 0o777);
      } else {
        throw new Error("Unsupported staged pack entry: " + from);
      }
    }
  };
  mirror(stagingDir, repoDir);
  return owned;
}

/** A local release is all-or-restored. Push only after its tag is durable. */
export function publishStagedPack(packDir: string, stagingDir: string, opts: PublishOptions): PublishResult {
  if (!isGitRepo(packDir)) {
    if (fs.lstatSync(path.join(packDir, ".git"), { throwIfNoEntry: false })) {
      throw new Error("Cannot replace a pack with invalid Git metadata");
    }
    // Non-Git packs own their directory. Validate before the atomic swap.
    const result = publishPackChanges(stagingDir, { ...opts, autoGitCommitTag: false, autoGitPush: false });
    copyDirAtomic(stagingDir, packDir);
    return result;
  }
  if (opts.autoGitCommitTag && opts.autoGitPush) assertPublishBranch(packDir, opts.branch ?? "main");
  const tag = "v" + readManifest(stagingDir).packVersion;
  const result = withGitReleaseTransaction(packDir, tag, (mirror) =>
    publishPackChanges(packDir, { ...opts, autoGitPush: false, ownedPaths: mirror(stagingDir) }));
  if (opts.autoGitCommitTag && opts.autoGitPush && !opts.deferTag) {
    result.pushed = gitPush(packDir, opts.branch ?? "main", result.tag, opts.remote);
  }
  return result;
}

/**
 * Rolls pack contents back to a previous stable semver tag while bumping a monotonic
 * patch release tag so downstream subscribers always pull forward cleanly without force-push.
 *
 * Safety contract: the working tree is NEVER dirtied before verification. The
 * target tag is exported into a temporary staging directory, version-bumped and
 * linted there; only after `lintPack(stagingDir)` passes are the staged files
 * synced back atomically, committed and tagged. On lint failure repoDir stays
 * byte-for-byte unchanged.
 */
/**
 * Strip local filesystem paths, credentials, emails, and private hosts/IPs from
 * a rollback reason before embedding it into public pack metadata/CHANGELOG.
 */
function sanitizePublicRollbackReason(reason: string): string {
  const cleaned = reason
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<redacted>")
    .replace(/\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/=-]{16,})\b/gi, "<redacted>")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<email>")
    .replace(/\\\\[A-Za-z0-9._-]+\\[^\s"')\],;]+/g, "<path>")
    .replace(/\/mnt\/host-[a-z]\/[^\s"')\],;]*/gi, "<path>")
    .replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+\/[^\s"')\],;]*/g, "<path>")
    .replace(/\/(?:root|opt|tmp)\/[^\s"')\],;]*/g, "<path>")
    .replace(/(?:^|[\s"'`(])[A-Za-z]:[/\\][^\s"')\],;]*/g, (m) => `${m.startsWith(" ") ? " " : ""}<path>`)
    .replace(/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g, "<ip>")
    .replace(/\b[A-Za-z0-9][A-Za-z0-9-]*\.(?:internal|local|corp|lan)\b/gi, "<host>")
    .trim();
  return cleaned || "Automated rollback";
}

export function rollbackPack(
  packDir: string,
  opts: RollbackOptions
): RollbackResult {
  if (!isGitRepo(packDir)) {
    throw new Error(`Cannot rollback: ${packDir} is not a git repository`);
  }

  if (gitHasChanges(packDir, { includeUntracked: false })) throw new Error("Cannot rollback a dirty pack working tree");
  if (opts.autoGitCommitTag ?? true) {
    assertPublishBranch(packDir, opts.branch ?? (opts.autoGitPush ? "main" : undefined));
  }
  const currentManifest = readManifest(packDir);
  const currentVersion = currentManifest.packVersion;
  const tags = knownReleaseTags(packDir, opts.remoteReleases);
  if (tags.length === 0 && !opts.revertTag) {
    throw new Error("No semver tags found in methodology pack repository");
  }
  if (opts.toTag && opts.revertTag) throw new Error("--to and --revert select different rollback operations");
  const head = runGit(["rev-parse", "HEAD"], { cwd: packDir });
  if (opts.expectedHead !== undefined && head !== opts.expectedHead) {
    throw new Error("Local pack changed since rollback preview");
  }

  const safeReason = sanitizePublicRollbackReason(opts.reason);
  let targetTag = normalizeRollbackTarget(opts.toTag, tags);
  const selectedTag = normalizeRollbackTarget(opts.revertTag, tags);
  let selected: { tag: string; commit: string; parent: string } | undefined;
  if (selectedTag) {
    const commit = selectRuleReleaseCommit(packDir, selectedTag, opts.preferLocalRelease, opts.expectedRevertCommit);
    if (!commit) throw new Error(opts.expectedRevertCommit ? "Selected rollback release changed" : "Selected rollback release does not exist");
    if (isRevertedVersion(selectedTag, currentManifest.revertedVersionRanges)) throw new Error("Selected release is already reverted");
    if (!ancestorOf(packDir, commit, head)) throw new Error("Selected rollback release is not in the current pack history");
    let parent: string;
    try { parent = runGit(["rev-parse", "--verify", commit + "^1"], { cwd: packDir }); }
    catch { throw new Error("Cannot revoke a publication without a predecessor"); }
    selected = { tag: selectedTag, commit, parent };
  }
  if (opts.expectedPreview && (!targetTag || selected || previewPackRollback(packDir, targetTag, opts.remoteReleases).confirmation !== opts.expectedPreview)) {
    throw new Error("Rollback publications changed since preview");
  }
  const localTag = "v" + currentVersion;
  const previousRollback = /^Rollback to (v?\d+\.\d+\.\d+): /.exec(currentManifest.changelogSummary)?.[1];
  if (!selected && (opts.autoGitCommitTag ?? true) && opts.autoGitPush && previousRollback &&
      (!targetTag || targetTag === previousRollback) &&
      currentManifest.changelogSummary === `Rollback to ${previousRollback}: ${safeReason}` &&
      gitTagExists(packDir, localTag) &&
      runGit(["rev-parse", `refs/tags/${localTag}^{commit}`], { cwd: packDir }) === runGit(["rev-parse", "HEAD"], { cwd: packDir }) &&
      runGit(["log", "-1", "--format=%s"], { cwd: packDir }) ===
        `revert(pack): rollback to ${previousRollback} as ${localTag} (${safeReason})`) {
    if (!opts.deferPush) gitPush(packDir, opts.branch ?? "main", localTag, opts.remote);
    return { restoredFromTag: previousRollback, newVersion: currentVersion, newTag: localTag };
  }
  if (!selected && !targetTag) {
    const older = tags.filter(
      (t) => compareSemverStrings(t, `v${currentVersion}`) < 0 &&
        !isRevertedVersion(t, currentManifest.revertedVersionRanges)
    );
    targetTag = older[older.length - 1];
  }
  if (!selected && !targetTag) {
    throw new Error(
      `No previous semver tag earlier than v${currentVersion} found to roll back to`
    );
  }
  if (targetTag && !tags.includes(targetTag)) {
    throw new Error(`Target rollback tag "${targetTag}" does not exist`);
  }
  if (targetTag && compareSemverStrings(targetTag, `v${currentVersion}`) > 0 && !opts.force) {
    throw new Error(
      `Refusing forward rollback: target ${targetTag} is newer than current v${currentVersion}. Pass force:true to override.`
    );
  }

  let newVersion = bumpSemver(currentVersion, "patch");
  while (tags.some((tag) => compareSemverStrings(tag, newVersion) === 0)) {
    newVersion = bumpSemver(newVersion, "patch");
  }
  const newTag = `v${newVersion}`;
  const today = new Date().toISOString().slice(0, 10);

  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-rollback-"));
  const stagingDir = path.join(stagingRoot, "pack");
  try {
    const exportPack = (ref: string, dir: string) => gitExportRefToDir(packDir, ref, dir, { rejectSymlinksUnder: "skills" });
    let revertedReleases: string[];
    if (selected) {
      const before = path.join(stagingRoot, "before");
      const publication = path.join(stagingRoot, "selected");
      exportPack(head, stagingDir);
      exportPack(selected.parent, before);
      exportPack(selected.commit, publication);
      reversePackTree(stagingDir, publication, before, stagingRoot, readManifest, opts.inverseChoices);
      targetTag = "v" + readManifest(before).packVersion.replace(/^v/, "");
      revertedReleases = [selected.tag];
    } else {
      if (!targetTag) throw new Error("Missing rollback target");
      revertedReleases = opts.force && compareSemverStrings(targetTag, currentVersion) > 0
        ? [] : previewPackRollback(packDir, targetTag, opts.remoteReleases).releases;
      const targetCommit = opts.remoteReleases?.get(targetTag) ?? selectRuleReleaseCommit(packDir, targetTag);
      if (!targetCommit) throw new Error("Target rollback release does not exist");
      exportPack(targetCommit, stagingDir);
    }

    const restoredManifest = readManifest(stagingDir);
    const summary = selected ? `Revert ${selected.tag}: ${safeReason}` : `Rollback to ${targetTag}: ${safeReason}`;

    // Update CORE.md header version to the monotonic rollback release version.
    const corePath = path.join(stagingDir, "CORE.md");
    if (fs.existsSync(corePath)) {
      const coreText = fs.readFileSync(corePath, "utf8");
      const updatedCore = coreText.replace(
        /(`CORE\.md`\s+v)\d+\.\d+\.\d+/,
        `$1${newVersion}`
      );
      writeFileAtomic(corePath, updatedCore);
    }

    restoredManifest.revertedVersionRanges = selected
      ? [...(currentManifest.revertedVersionRanges ?? []), singleRevertedVersion(selected.tag)]
      : mergeRevertedVersionRanges(currentManifest, restoredManifest, newVersion);
    restoredManifest.packVersion = newVersion;
    restoredManifest.updatedAt = new Date().toISOString();
    restoredManifest.changelogSummary = summary;
    writeManifest(stagingDir, restoredManifest);

    prependChangelogEntry(
      path.join(stagingDir, "CHANGELOG.md"),
      newVersion,
      today,
      [summary],
      "Rollback"
    );

    const lint = lintPack(stagingDir, { extraDenylist: opts.extraDenylist });
    if (!lint.ok) {
      throw new ForwardRevertValidationError(
        `Rollback artifact failed lint: ${lint.issues.map((i) => `[${i.code}] ${i.file}: ${i.message}`).join("; ")}`
      );
    }

    withGitReleaseTransaction(packDir, newTag, (mirror) => {
      const ownedPaths = mirror(stagingDir);
      if (opts.autoGitCommitTag ?? true) {
        const expected = gitIndexTreeOid(packDir, packDir, ownedPaths);
        gitCommitPaths(packDir, selected ? `revert(pack): undo ${selected.tag} as ${newTag} (${safeReason})` :
          `revert(pack): rollback to ${targetTag} as ${newTag} (${safeReason})`, ownedPaths);
        if (gitTreeOid(packDir, "HEAD") !== expected) throw new Error("Rollback commit does not match the intended pack tree");
        if (opts.deferTag) runGit(["update-ref", localReleaseRef(newTag), "HEAD"], { cwd: packDir });
        else gitTag(packDir, newTag, summary);
      }
    });
    if ((opts.autoGitCommitTag ?? true) && opts.autoGitPush && !opts.deferPush && !opts.deferTag) {
      gitPush(packDir, opts.branch ?? "main", newTag, opts.remote);
    }

    return {
      restoredFromTag: targetTag,
      newVersion,
      newTag,
      revertedReleases,
    };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export interface GlobalReviewArtifact extends ReviewContentBinding {
  schemaVersion: 1;
  date: string;
  version: string;
  summary: string;
  repoDir: string;
  reviewBranch: string | null;
  proposal: EvolutionProposal;
  scorecard: VersionScorecard | null;
  createdAt: string;
  reviewBundleDir: string;
  reviewCommit?: string;
  publishedFingerprint?: string;
  appliedAt?: string;
  appliedVersion?: string;
  failedSources?: FailedSource[];
}

export type PendingGlobalReview = GlobalReviewArtifact & { reviewArtifactPath: string };

export function listGlobalReviews(paths: EvolverPaths): PendingGlobalReview[] {
  if (!fs.existsSync(paths.reviewsDir)) return [];
  return fs.readdirSync(paths.reviewsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .flatMap((entry) => {
      const reviewArtifactPath = path.join(paths.reviewsDir, entry.name);
      const record = readJson<GlobalReviewArtifact | null>(reviewArtifactPath, null);
      if (!record || record.schemaVersion !== 1 || record.appliedAt ||
          !/^\d+\.\d+\.\d+$/.test(record.version) || typeof record.repoDir !== "string" ||
          typeof record.createdAt !== "string" || typeof record.date !== "string" || !record.proposal) return [];
      return [{ ...record, reviewArtifactPath }];
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || compareSemverStrings(b.version, a.version) ||
      b.reviewArtifactPath.localeCompare(a.reviewArtifactPath));
}

export interface PublishReviewArtifactOptions {
  repoDir: string;
  stagedDir: string;
  newVersion: string;
  dateStr: string;
  reviewsDir: string;
  summary: string;
  proposal: EvolutionProposal;
  scorecard?: VersionScorecard;
  baseVersion?: string;
  failedSources?: FailedSource[];
}

export interface PublishReviewArtifactResult {
  reviewArtifactPath: string;
  reviewMarkdownPath: string;
  reviewBranch: string | null;
}

/**
 * Persist a human-review artifact (JSON + Markdown) for a staged evolution and,
 * when repoDir is a git repository with commits, stage the exact stagedDir
 * contents on a dedicated `evolve/review-<date>-v<version>` branch via a
 * disposable worktree — the main branch working tree is never touched.
 */
export function publishReviewArtifact(
  opts: PublishReviewArtifactOptions
): PublishReviewArtifactResult {
  ensureDir(opts.reviewsDir);
  const digest = fingerprintReviewBundle(opts.stagedDir);
  const base = reviewArtifactStem(opts.reviewsDir, opts.dateStr + "-v" + opts.newVersion, digest);
  const reviewArtifactPath = path.join(opts.reviewsDir, `${base}.json`);
  const reviewMarkdownPath = path.join(opts.reviewsDir, `${base}.md`);
  const reviewBranchName = "evolve/review-" + base;
  const reviewBundleDir = path.join(opts.reviewsDir, base);
  copyDirAtomic(opts.stagedDir, reviewBundleDir, { preserveSymlinks: true });
  if (fingerprintReviewBundle(reviewBundleDir) !== digest) {
    throw new Error("Review storage did not preserve the staged pack content");
  }

  const artifact: GlobalReviewArtifact = {
    schemaVersion: 1,
    date: opts.dateStr,
    version: opts.newVersion,
    summary: opts.summary,
    repoDir: opts.repoDir,
    reviewBranch: null,
    reviewBundleDir,
    contentSha256: digest,
    proposal: opts.proposal,
    scorecard: opts.scorecard ?? null,
    createdAt: new Date().toISOString(),
    baseVersion: opts.baseVersion ?? readManifest(opts.repoDir).packVersion,
    baseFingerprint: fingerprintPackTree(opts.repoDir),
    ...(opts.failedSources?.length ? { failedSources: opts.failedSources } : {}),
  };

  let reviewBranch: string | null = null;
  if (isGitRepo(opts.repoDir) && gitHasCommits(opts.repoDir)) {
    gitCreateReviewBranchFromDir(
      opts.repoDir,
      reviewBranchName,
      opts.stagedDir,
      `review(pack): stage v${opts.newVersion} for human review (${opts.dateStr})`
    );
    reviewBranch = reviewBranchName;
    artifact.reviewBranch = reviewBranch;
    artifact.reviewCommit = runGit(["rev-parse", "--verify", "refs/heads/" + reviewBranch], { cwd: opts.repoDir });
  }

  writeFileAtomic(reviewMarkdownPath, renderReviewMarkdown({ ...opts, stagedDir: reviewBundleDir }, reviewBranchName));
  writeJsonAtomic(reviewArtifactPath, artifact);
  return {
    reviewArtifactPath,
    reviewMarkdownPath,
    reviewBranch,
  };
}

function renderReviewMarkdown(
  opts: PublishReviewArtifactOptions,
  reviewBranchName: string
): string {
  const { proposal, scorecard } = opts;
  const lines: string[] = [
    `# 方法论包演进审查单 — v${opts.newVersion}（${opts.dateStr}）`,
    "",
    `- 计划审查分支：\`${reviewBranchName}\`（仓库无提交时不创建）`,
    `- 包仓库：\`${opts.repoDir}\``,
    `- 暂存目录：\`${opts.stagedDir}\``,
    "",
    "## 提案摘要",
    "",
    opts.summary,
    ...(opts.failedSources?.length ? ["", "Incomplete collection evidence; explicit approval required.",
      ...opts.failedSources.map(({ source, error }) => "- " + source + ": " + error)] : []),
    "",
    proposal.analysisSummary,
    "",
    "## 变更列表",
    "",
    "### 原则变更",
    "",
  ];

  if (proposal.principleChanges.length === 0) {
    lines.push("（无）");
  } else {
    for (const ch of proposal.principleChanges) {
      lines.push(
        `- \`${ch.action}\` **${ch.id}** ${ch.title}（domain: ${ch.domain}；playbook: ${ch.playbook}${ch.demoteToSkill ? `；demoteToSkill: ${ch.demoteToSkill}` : ""}）`
      );
    }
  }
  lines.push("", "### Skill 更新", "");
  if (proposal.skillUpdates.length === 0) {
    lines.push("（无）");
  } else {
    for (const sk of proposal.skillUpdates) {
      const preview = (sk.replaceBodyMarkdown ?? sk.sectionMarkdown ?? sk.appendSectionMarkdown ?? "").trim().split("\n")[0] ?? "";
      lines.push(`- \`${sk.name}\`：${preview}`);
    }
  }
  lines.push("", "### Changelog 要点", "");
  for (const b of proposal.changelogBullets.length > 0
    ? proposal.changelogBullets
    : [proposal.analysisSummary]) {
    lines.push(`- ${b}`);
  }

  lines.push("", "## L0–L3 发现", "");
  if (proposal.l0ToL3Findings.length === 0) {
    lines.push("（无）");
  } else {
    for (const f of proposal.l0ToL3Findings) {
      lines.push(
        `- **${f.mistakeClass}**（${f.severity} → ${f.recommendedAction}）`,
        `  - L0 症状：${f.l0Symptom}`,
        `  - L1 动作错误：${f.l1ActionError}`,
        `  - L2 流程缺口：${f.l2ProcessGap}`,
        `  - L3 认知根因：${f.l3CognitiveRootCause}`
      );
    }
  }

  const sc = proposal.selfCritiquePass;
  lines.push(
    "",
    "## 自我批判",
    "",
    `- 过拟合风险：${sc.overfittingRisk}`,
    `- 副作用风险：${sc.sideEffectRisk}`,
    `- 泄露自检：${sc.leakageCheckPassed ? "通过" : "未通过"}`,
    `- 备注：${sc.notes || "（无）"}`,
    ...(sc.missing ? ["- ⚠️ 运行器未输出自我批判段（missing）"] : [])
  );

  if (scorecard) {
    lines.push(
      "",
      "## 评分卡摘要",
      "",
      `- 扫描会话/弧/事件：${scorecard.totalSessionsScanned} / ${scorecard.totalArcsScanned} / ${scorecard.totalIncidents}`,
      `- 回滚判定：${scorecard.rollbackDecision.tier}（shouldRollback=${scorecard.rollbackDecision.shouldRollback}）— ${scorecard.rollbackDecision.reason}`
    );
    for (const v of scorecard.verdicts) {
      lines.push(`- 裁决 \`${v.principleId}\`：${v.verdict}（${v.status}）— ${v.rationale}`);
    }
  }

  lines.push(
    "",
    "## 审查清单",
    "",
    "- [ ] 提案摘要与 L0–L3 根因链路已人工审阅，无过拟合单例",
    "- [ ] 每条原则卡片微结构完整（触发/动作/反模式/自检均非空）",
    `- [ ] CORE.md 未超硬上限（${HARD_MAX_CHINESE_CHARS} 中文字 / ${HARD_MAX_PRINCIPLES} 条原则 / ${HARD_MAX_BYTES} 字节 / 单卡 ${HARD_MAX_PRINCIPLE_CHINESE_CHARS} 中文字）`,
    "- [ ] 零泄露扫描通过（密钥、私有网络地址、个人路径、业务词、自定义 denylist）",
    "- [ ] probation 原则具备观察期证据与退出/降级标准",
    "- [ ] 下沉（demote）内容已完整迁入目标 Skill，无指导丢失",
    "- [ ] 副作用风险（用户纠正、过度保守、回合膨胀）可接受",
    "- [ ] 回滚目标 tag 存在且内容可通过 lint 硬门禁",
    "- [ ] 审查通过后合并审查分支并按发版流程 commit/tag/push",
    ""
  );

  return lines.join("\n");
}
