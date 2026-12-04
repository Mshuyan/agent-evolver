import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getGlobalDenylistPatterns } from "../config.js";
import { inspectRuleRemote, requireRuleRemote, ruleGitEnv, validateRuleRemote } from "../pack/git-transport.js";
import { bumpSemver, prependChangelogEntry, readManifest, writeManifest } from "../pack/manifest.js";
import { publishStagedPack } from "../pack/publish.js";
import { checkPackPushReadiness } from "../pack/push-check.js";
import { expandTilde, type EvolverPaths } from "../paths.js";
import type { EvolverConfig } from "../types.js";
import { readJson, writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";
import { gitCurrentBranch, gitExportRefToDir, gitHasChanges, gitHeadHash, gitLatestSemverTag, gitLsRemoteTags,
  gitTag, gitTagExists, isGitRepo, resolveGitRemote, runGit } from "../utils/git.js";

export interface AppliedRuleChange {
  repo: string;
  head: string;
  kind: "generation" | "review" | "revert" | "initial";
  appliedAt: string;
  deploymentCandidate?: string;
  release?: { head: string; tag: string; source: string; branch: string; branchConfirmed: boolean; appliedHead?: string };
}

export interface RulePublicationResult {
  status: "published" | "pending" | "tag-pending";
  pushed: boolean;
  version?: string;
  reason?: string;
  warnings: string[];
}

const receiptFile = (paths: EvolverPaths) => path.join(paths.privateDir, "pending-rule-publication.json");
export const readAppliedRuleChange = (paths: EvolverPaths) => readJson<AppliedRuleChange | null>(receiptFile(paths), null);
export function clearAppliedRuleChange(paths: EvolverPaths): void {
  if (fs.existsSync(receiptFile(paths))) fs.unlinkSync(receiptFile(paths));
}

/** Must be called under the pack lock after the matching local deployment. */
export function recordAppliedRuleChange(config: EvolverConfig, paths: EvolverPaths, kind: AppliedRuleChange["kind"]): void {
  if (config.schemaVersion !== 2) return;
  const repo = expandTilde(config.pack.localRepo, paths.homeDir);
  const head = isGitRepo(repo) ? gitHeadHash(repo) : null;
  if (!head) return;
  const previous = readAppliedRuleChange(paths);
  const release = previous && path.resolve(previous.repo) === path.resolve(repo) && previous.release?.branchConfirmed
    ? { ...previous.release, appliedHead: previous.release.appliedHead ?? previous.head } : undefined;
  writeJsonAtomic(receiptFile(paths), { repo, head, kind, appliedAt: new Date().toISOString(), release } satisfies AppliedRuleChange);
}

function ancestor(cwd: string, base: string, tip: string): boolean {
  if (base === tip) return true;
  if (![base, tip].every((oid) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))) return false;
  try { runGit(["merge-base", "--is-ancestor", base, tip], { cwd }); return true; }
  catch { return false; }
}

function rejectionOf(error: unknown): "denied" | "raced" | "unknown" {
  const stderr = String((error as { stderr?: string | Buffer } | null)?.stderr ?? "");
  if (/pre-receive hook declined|protected branch|denied|not authorized|authorization failed|authentication failed|permission|403/i.test(stderr)) {
    return "denied";
  }
  return /non-fast-forward|fetch first|stale info|cannot lock ref/i.test(stderr) ? "raced" : "unknown";
}

/** Reconciliation can replay a known applied head on a new parent. */
export function carryAppliedRuleChange(paths: EvolverPaths, repo: string, before: string | null, next: string | null, applied = true): void {
  const state = readAppliedRuleChange(paths);
  if (state && path.resolve(state.repo) === path.resolve(repo) && before && next && before !== next &&
      (before === state.head || before === state.release?.head || before === state.deploymentCandidate)) {
    writeJsonAtomic(receiptFile(paths), applied ? { ...state, head: next, deploymentCandidate: undefined } :
      { ...state, deploymentCandidate: next });
  }
}

export function confirmAppliedRuleMerge(paths: EvolverPaths, repo: string, head: string | null): void {
  const state = readAppliedRuleChange(paths);
  if (state && head && state.deploymentCandidate === head && path.resolve(state.repo) === path.resolve(repo)) {
    writeJsonAtomic(receiptFile(paths), { ...state, head, deploymentCandidate: undefined } satisfies AppliedRuleChange);
  }
}

function prepareVersion(config: EvolverConfig, repo: string, version: string): string {
  const current = readManifest(repo);
  if (current.packVersion === version) return gitHeadHash(repo)!;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-publish-stage-"));
  try {
    const pack = path.join(stage, "pack");
    gitExportRefToDir(repo, "HEAD", pack, { rejectSymlinksUnder: "skills" });
    const core = path.join(pack, "CORE.md");
    const note = "Confirm published rules as v" + version;
    const at = new Date().toISOString();
    writeFileAtomic(core, fs.readFileSync(core, "utf8").replace(/(`CORE\.md`\s+v)\d+\.\d+\.\d+/, `$1${version}`));
    writeManifest(pack, { ...current, packVersion: version, updatedAt: at, changelogSummary: note });
    prependChangelogEntry(path.join(pack, "CHANGELOG.md"), version, at.slice(0, 10), [note], "Changed");
    publishStagedPack(repo, pack, { autoGitCommitTag: true, autoGitPush: false, deferTag: true,
      branch: config.pack.branch, extraDenylist: getGlobalDenylistPatterns(config), commitMessage: "chore(pack): " + note });
    return gitHeadHash(repo)!;
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

/** Called after pull and deployment, with the same lock held. Neither ref is forced. */
export async function publishAppliedRuleChangeLocked(
  config: EvolverConfig, paths: EvolverPaths, apply: () => boolean,
  refresh: () => Promise<boolean>,
): Promise<RulePublicationResult | undefined> {
  if (!config.syncModel?.push.enabled || !config.pack.remoteUrl) return;
  const receipt = readAppliedRuleChange(paths);
  if (!receipt) return;
  let pending = receipt;
  const cwd = expandTilde(config.pack.localRepo, paths.homeDir);
  if (path.resolve(pending.repo) !== path.resolve(cwd) || !isGitRepo(cwd)) return;
  const source = resolveGitRemote(config.pack.remoteUrl);
  const branch = config.pack.branch;
  const env = ruleGitEnv(source, paths, config.pack.credentials);
  const remoteHead = () => {
    const probe = inspectRuleRemote(source, branch, env);
    if (probe.status === "empty") return null;
    requireRuleRemote(probe);
    return probe.head;
  };
  const retry = (reason: string): RulePublicationResult => ({
    status: pending.release?.branchConfirmed ? "tag-pending" : "pending", pushed: false,
    reason, version: pending.release?.tag.slice(1), warnings: ["Rule publication pending automatic retry: " + reason],
  });
  const save = () => writeJsonAtomic(receiptFile(paths), pending);
  const refreshPending = async () => {
    if (!await refresh()) return false;
    pending = readAppliedRuleChange(paths) ?? pending;
    return true;
  };
  try {
    validateRuleRemote(source, branch);
    if (pending.release?.source !== source || pending.release.branch !== branch) delete pending.release;
    if (!checkPackPushReadiness(config, paths, { env }).ok) return retry("push readiness not confirmed for the configured target");
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = gitHeadHash(cwd);
      if (!current || gitCurrentBranch(cwd) !== branch || gitHasChanges(cwd, { includeUntracked: false })) {
        return retry("applied local commit could not be identified in the current branch");
      }
      const base = remoteHead();
      if (base && !ancestor(cwd, base, current)) {
        if (attempt < 2 && await refreshPending()) continue;
        return retry("remote rules are not yet incorporated locally");
      }
      const ownsHead = pending.head === current || pending.release?.head === current;
      const confirmedRelease = pending.release?.branchConfirmed && base && ancestor(cwd, pending.release.head, base);
      if (!ownsHead && !confirmedRelease) return retry("applied local commit could not be identified in the current branch");
      const tags = gitLsRemoteTags(source, cwd, true, env);
      let release = pending.release;
      if (release) {
        const used = tags.find(({ tag }) => tag === release!.tag);
        if (used && (used.peeled ?? used.hash) !== release.head) release = undefined;
        if (release && gitTagExists(cwd, release.tag) &&
            runGit(["rev-parse", "refs/tags/" + release.tag + "^{commit}"], { cwd }) !== release.head) release = undefined;
        if (release && !ancestor(cwd, release.head, current)) release = undefined;
        if (release && release.head !== current && (!base || !ancestor(cwd, release.head, base))) release = undefined;
      }
      if (!release) {
        // A stolen tag can be replaced by a forward version on the exact
        // confirmed remote tip, but not on unidentified local commits.
        if (!ownsHead && (base !== current || (pending.release?.appliedHead && pending.release.appliedHead !== pending.head))) {
          return retry("release tag collision cannot be repaired on unidentified local content");
        }
        const remoteTag = gitLatestSemverTag(tags);
        let version = remoteTag ? bumpSemver(remoteTag.tag.replace(/^v/, ""), "patch") : readManifest(cwd).packVersion;
        while (gitTagExists(cwd, "v" + version) || tags.some(({ tag }) => tag === "v" + version)) version = bumpSemver(version, "patch");
        const head = prepareVersion(config, cwd, version);
        release = { head, tag: "v" + version, source, branch, branchConfirmed: false, appliedHead: pending.head };
        pending.release = release;
        save();
      }
      if (release.head === gitHeadHash(cwd) && !apply()) return retry("local application did not complete");
      if (!base || !ancestor(cwd, release.head, base)) {
        const branchRef = "refs/heads/" + branch;
        let rejection: ReturnType<typeof rejectionOf> = "unknown";
        try { runGit(["push", "--no-follow-tags", "--recurse-submodules=no", "--", source, release.head + ":" + branchRef], { cwd, env, timeoutMs: 20_000 }); }
        catch (error) { rejection = rejectionOf(error); }
        const live = remoteHead();
        if (!live || !ancestor(cwd, release.head, live)) {
          if (rejection === "denied") return retry("ordinary branch push was rejected by remote permissions or rules");
          if (live && live !== base && attempt < 2 && await refreshPending()) continue;
          return retry("ordinary branch push could not be confirmed");
        }
      }
      release.branchConfirmed = true;
      save();
      const tagRef = "refs/tags/" + release.tag;
      const findTag = () => gitLsRemoteTags(source, cwd, true, env).find(({ tag }) => tag === release!.tag);
      const remoteTag = findTag();
      let rejection: ReturnType<typeof rejectionOf> = "unknown";
      if (!remoteTag) {
        if (!gitTagExists(cwd, release.tag)) gitTag(cwd, release.tag, "Methodology pack " + release.tag, release.head);
        if (runGit(["rev-parse", tagRef + "^{commit}"], { cwd }) === release.head) {
          try { runGit(["push", "--no-follow-tags", "--recurse-submodules=no", "--", source, tagRef + ":" + tagRef], { cwd, env, timeoutMs: 20_000 }); }
          catch (error) { rejection = rejectionOf(error); }
        }
      }
      const confirmed = findTag();
      if (confirmed && (confirmed.peeled ?? confirmed.hash) === release.head) {
        if (release.appliedHead && pending.head !== release.appliedHead && pending.head !== release.head) {
          delete pending.release;
          save();
          continue;
        }
        fs.unlinkSync(receiptFile(paths));
        return { status: "published", pushed: true, version: release.tag.slice(1), warnings: [] };
      }
      if (confirmed && attempt < 2) continue;
      return retry(confirmed ? "release tag collision" : rejection === "denied"
        ? "branch confirmed; tag push was rejected by remote permissions or rules" : "branch confirmed; tag not yet confirmed");
    }
    return retry("concurrent publication retry limit reached");
  } catch { return retry("remote or local publication state could not be confirmed"); }
}
