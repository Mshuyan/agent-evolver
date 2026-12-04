import fs from "node:fs";
import path from "node:path";
import { isPathWithinProject } from "../../collect/collector.js";
import { getGlobalDenylistPatterns } from "../../config.js";
import { lintPack } from "../../pack/lint.js";
import { bumpSemver, readManifest } from "../../pack/manifest.js";
import { assertPublishBranch, fingerprintPackTree, listGlobalReviews, publishPackChanges, publishStagedPack } from "../../pack/publish.js";
import { verifyReviewContent } from "../../pack/review-content.js";
import { expandTilde, type EvolverPaths } from "../../paths.js";
import { reconcilePublishedPack, withPackWriteLock } from "../../sync/syncer.js";
import type { EvolvePushResult, EvolverConfig, HardenSuggestion, RunTrigger } from "../../types.js";
import { readJson, writeJsonAtomic } from "../../utils/fs.js";
import { gitIndexTreeOid, gitListSemverTags, gitOwnedPackPaths, gitTagExists, gitTreeOid, isGitRepo, runGit } from "../../utils/git.js";
import { appendRunLog, resolveRunTrigger } from "../../utils/run-log.js";
import { formatDateInTimezone, isValidDateString } from "../../utils/time.js";
import { loadCandidates, markCandidatesPromoted } from "../candidates.js";
import { loadRecentRetros } from "../eval.js";
import { promotedMistakeClasses } from "../shared.js";
import { assertCleanPackRepo, assertCompleteSync, assertSeparateGlobalPack } from "./artifacts.js";

export async function applyGlobalReview(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: { reviewPath?: string; expectedDigest?: string; trigger?: RunTrigger },
): Promise<{ ok: true; appliedVersion: string; reviewArtifactPath: string; reviewBranch: string | null; synced: true; push?: EvolvePushResult }> {
  const applied = withPackWriteLock(config, paths, (sync) => {
    const pending = listGlobalReviews(paths);
    const selected = opts?.reviewPath;
    const review = selected === undefined ? pending[0] : pending.find((item) =>
      path.relative(item.reviewArtifactPath, path.resolve(selected)) === "" ||
      path.relative(item.reviewArtifactPath, path.resolve(paths.reviewsDir, selected)) === "");
    if (!review) throw new Error("No matching pending global review");
    const { reviewArtifactPath, ...record } = review;
    const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
    if (!fs.existsSync(packDir) || !fs.existsSync(record.repoDir) ||
        path.relative(fs.realpathSync(packDir), fs.realpathSync(record.repoDir)) !== "") {
      throw new Error("Global review belongs to a different or unavailable pack");
    }
    assertSeparateGlobalPack(config, packDir);
    const bundle = reviewArtifactPath.slice(0, -".json".length);
    if (record.reviewBundleDir !== bundle || !fs.existsSync(bundle) || !fs.lstatSync(bundle).isDirectory()) {
      throw new Error("Review bundle is missing or invalid. Generate a new review.");
    }
    verifyReviewContent(record, bundle, opts?.expectedDigest);
    const liveFingerprint = fingerprintPackTree(packDir);
    const before = readManifest(packDir).packVersion;
    const startedAt = new Date();
    const lintOpts = { extraDenylist: getGlobalDenylistPatterns(config) };
    const checkLint = (candidate: string) => {
      const lint = lintPack(candidate, lintOpts);
      if (!lint.ok) throw new Error("Global review failed lint: " +
        lint.issues.filter((issue) => issue.severity === "error").map((issue) => "[" + issue.code + "] " + issue.message).join("; "));
    };
    const policy = {
      autoGitCommitTag: config.schemaVersion === 2 || config.publish.autoGitCommitTag,
      deferTag: config.schemaVersion === 2,
      branch: config.pack.branch,
      remote: config.pack.remoteUrl,
      ...lintOpts,
      commitMessage: "chore(pack): apply reviewed v" + record.version,
    };
    const gitRelease = policy.autoGitCommitTag && isGitRepo(packDir);
    const releaseTag = "v" + record.version;
    const releaseRef = policy.deferTag ? "refs/agent-evolver/local-releases/" + releaseTag : "refs/tags/" + releaseTag;
    const matchesTaggedTree = () => !gitRelease || ((policy.deferTag
      ? Boolean(runGit(["for-each-ref", "--format=%(refname)", releaseRef], { cwd: packDir }))
      : gitTagExists(packDir, releaseTag)) && gitIndexTreeOid(packDir) === gitTreeOid(packDir, releaseRef));
    const matchesPublishedBundle = () => gitRelease
      ? gitIndexTreeOid(packDir, bundle, gitOwnedPackPaths(packDir, bundle)) === gitTreeOid(packDir, releaseRef)
      : liveFingerprint === fingerprintPackTree(bundle);
    if (!record.publishedFingerprint && before === record.version &&
        matchesTaggedTree() && matchesPublishedBundle()) {
      checkLint(packDir);
      record.publishedFingerprint = liveFingerprint;
      writeJsonAtomic(reviewArtifactPath, record);
    }
    const alreadyPublished = Boolean(record.publishedFingerprint);
    if (alreadyPublished) {
      // A review remains pending if sync failed after a successful publish.
      // Retry sync only against the exact already-published tree.
      if (before !== record.version || liveFingerprint !== record.publishedFingerprint || !matchesTaggedTree()) {
        throw new Error("Published review no longer matches the live pack");
      }
      checkLint(packDir);
    } else {
      if (!isValidDateString(record.date) || record.baseVersion !== before ||
          liveFingerprint !== record.baseFingerprint ||
          (record.proposal.bumpLevel !== "minor" && record.proposal.bumpLevel !== "patch") ||
          bumpSemver(before, record.proposal.bumpLevel) !== record.version) {
        throw new Error("Global review is stale or has an invalid version. Generate a new review against the current pack.");
      }
      if (config.publish.autoGitCommitTag && isGitRepo(packDir) && gitTagExists(packDir, "v" + record.version)) {
        throw new Error("Global review version already has a release tag");
      }
      if (record.reviewBranch) {
        const expectedBranch = "evolve/review-" + path.basename(bundle);
        if (record.reviewBranch !== expectedBranch) throw new Error("Invalid global review branch");
        const commit = runGit(["rev-parse", "--verify", "refs/heads/" + record.reviewBranch], { cwd: packDir });
        if (commit !== record.reviewCommit) throw new Error("Global review branch changed since staging");
        if (gitIndexTreeOid(packDir, bundle, gitOwnedPackPaths(packDir, bundle)) !== gitTreeOid(packDir, commit)) {
          throw new Error("Global review bundle differs from its staged Git tree");
        }
      }
      if (readManifest(bundle).packVersion !== record.version) throw new Error("Global review tree has an unexpected version");
      checkLint(bundle);
      if (config.publish.autoGitCommitTag && isGitRepo(packDir)) assertPublishBranch(packDir, config.pack.branch);
      assertCleanPackRepo(packDir);
      publishStagedPack(packDir, bundle, { ...policy, autoGitPush: false });
      record.publishedFingerprint = fingerprintPackTree(packDir);
      writeJsonAtomic(reviewArtifactPath, record);
    }
    if (alreadyPublished && config.publish.autoGitCommitTag) {
      publishPackChanges(packDir, { ...policy, autoGitPush: false });
    }
    assertCompleteSync(sync({ noPull: true }));
    recordAppliedRuleChange(config, paths, "review");
    markCandidatesPromoted(paths.candidatesFile, promotedMistakeClasses(record.proposal));
    const finishedAt = new Date();
    writeJsonAtomic(reviewArtifactPath, { ...record, appliedAt: finishedAt.toISOString(), appliedVersion: record.version });
    try {
      appendRunLog(paths, config, {
        command: "review", action: "apply", scope: "global", trigger: opts?.trigger ?? resolveRunTrigger(), status: "ok",
        startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
        durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()), versionBefore: before, versionAfter: record.version,
        summary: "Applied and synced global review v" + record.version,
      });
    } catch (error) {
      process.stderr.write("Warning: Failed to record run: " + (error as Error).message + "\n");
    }
    return { ok: true as const, appliedVersion: record.version, reviewArtifactPath, reviewBranch: record.reviewBranch ?? null, synced: true as const };
  });
  if (!config.publish.autoGitPush) return applied;
  return { ...applied, push: await reconcilePublishedPack(config, paths, { push: true, reason: "review publish" }) };
}

export function inspectGlobalPack(config: EvolverConfig, paths: EvolverPaths) {
  const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
  const visibleText = (file: string): string | null => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const manifest = fs.existsSync(path.join(packDir, "manifest.json")) ? readManifest(packDir) : null;
  return {
    ok: true as const,
    version: manifest?.packVersion ?? null,
    remoteUrl: config.pack.remoteUrl,
    branch: config.pack.branch,
    packDir,
    coreMarkdown: visibleText(path.join(packDir, "CORE.md")),
    manifest,
    skills: (manifest?.skills ?? []).map((skill) => {
      const file = path.resolve(packDir, skill.path);
      const content = isPathWithinProject(file, packDir) && fs.existsSync(file) &&
        isPathWithinProject(fs.realpathSync(file), fs.realpathSync(packDir)) ? visibleText(file) : null;
      return { name: skill.name, path: skill.path, description: skill.description, content };
    }),
    changelogMarkdown: visibleText(path.join(packDir, "CHANGELOG.md")),
    pendingReviews: listGlobalReviews(paths),
    pendingRuleConflicts: pendingRuleConflictStatus(paths),
    pendingPublication: (() => {
      const pending = readAppliedRuleChange(paths);
      return pending ? { kind: pending.kind, appliedAt: pending.appliedAt,
        tag: pending.release?.tag, branchConfirmed: pending.release?.branchConfirmed ?? false } : null;
    })(),
    hardenSuggestions: readJson<HardenSuggestion[]>(paths.hardenSuggestionsFile, []),
    candidates: loadCandidates(paths.candidatesFile),
    recentRetros: loadRecentRetros(paths.retrosDir, formatDateInTimezone(new Date(), config.schedule.timezone), 7),
    rollbackTags: isGitRepo(packDir) ? gitListSemverTags(packDir) : [],
  };
}
import { recordAppliedRuleChange, readAppliedRuleChange } from "../../sync/rule-publication.js";
import { pendingRuleConflictStatus } from "../../sync/conflict-state.js";
