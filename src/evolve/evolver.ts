import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectSessionsAndIncidents, incompleteEvidenceReason, isPathWithinProject, type CollectSummary } from "../collect/collector.js";
import { findRegisteredProject } from "../commands/project.js";
import { getGlobalDenylistPatterns } from "../config.js";
import { countChineseChars, lintPack } from "../pack/lint.js";
import {
  applyCoreAndManifestChanges,
  applySkillUpdate,
  bumpSemver,
  prependChangelogEntry,
  readManifest,
  writeManifest,
} from "../pack/manifest.js";
import { verifyReviewContent } from "../pack/review-content.js";
import { assertPublishBranch, fingerprintPackTree, listGlobalReviews, publishPackChanges, publishReviewArtifact, publishStagedPack, rollbackPack } from "../pack/publish.js";
import type { EvolverPaths } from "../paths.js";
import { expandTilde } from "../paths.js";
import { withPackWriteLock, type SyncNowResult } from "../sync/syncer.js";
import type {
  EvolveResult as CanonicalEvolveResult,
  CrossProjectSignal,
  EvolverConfig,
  EvolutionProposal,
  EvolutionScope,
  HardenSuggestion,
  LintResult,
  ReviewerFeedback,
  RunTrigger,
  VersionScorecard,
} from "../types.js";
import { copyTreePreservingLinks, ensureDir, readJson, writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";
import { copyTrackedWorkTree, gitHasChanges, gitIndexTreeOid, gitListSemverTags, gitOwnedPackPaths, gitResolveRepoRoot, gitTagExists, gitTreeOid, isGitRepo, runGit } from "../utils/git.js";
import { withFileLock, withFileLockSync } from "../utils/lock.js";
import { appendRunLog, resolveRunTrigger } from "../utils/run-log.js";
import { formatDateInTimezone, isValidDateString } from "../utils/time.js";
import {
  gateNewPrinciples,
  loadCandidates,
  markCandidatesPromoted,
  returnPrinciplesToIncubator,
  saveCandidates,
  updateCandidatesFromRun,
} from "./candidates.js";
import {
  evaluateVersionEfficacy,
  loadRecentIncidents,
  loadRecentRetros,
  loadRecentScorecards,
} from "./eval.js";
import {
  buildEvolutionPrompt,
  buildReviewerPrompt,
  parseEvolutionProposal,
} from "./prompts.js";
import { runLintRepair, runReviewerGate, runWithOptionalFallback } from "./runners.js";
import { collectCrossProjectSignals, runProjectEvolve, type ProjectEvolveResult } from "./project-evolver.js";

export interface EvolveOptions {
  mode: "daily" | "weekly";
  dryRun?: boolean;
  date?: string;
  since?: string;
  force?: boolean;
  mockHandler?: (prompt: string) => string;
  skipCollect?: boolean;
  preCollectedSummary?: CollectSummary;
  crossProjectSignals?: CrossProjectSignal[];
}

const EMPTY_COLLECT_SUMMARY: CollectSummary = {
  sessionsCollected: 0, arcsStitched: 0, incidentsCreated: 0, bySource: {},
  sessions: [], arcs: [], incidents: [], failedSources: [],
};

/** Canonical action union extended with the independent-reviewer rejection. */
export type EvolveAction = CanonicalEvolveResult["action"] | "reviewer_rejected";

/**
 * Unified evolve result: structurally aligned with the canonical
 * `types.ts` EvolveResult (usedFallback / runnerUsed / reviewerOutcome /
 * reviewArtifactPath / reviewBranch), extending the action union with
 * "reviewer_rejected" and mirroring the action as `status`.
 */
export interface EvolveResult extends Omit<CanonicalEvolveResult, "action"> {
  action: EvolveAction;
  /** Mirror of `action`; includes "reviewer_rejected". */
  status: EvolveAction;
}

export type ScopedEvolveOptions = EvolveOptions & { scope?: EvolutionScope; projectDir?: string };

export interface ScopedEvolveResult {
  scope: EvolutionScope;
  global?: EvolveResult;
  projects: Array<{ projectId: string; projectName: string; rootPath: string; result: ProjectEvolveResult }>;
  ok: boolean;
}

function assertCleanPackRepo(packDir: string): void {
  if (isGitRepo(packDir) && gitHasChanges(packDir)) {
    throw new Error("Cannot publish staged changes with a dirty pack working tree or index");
  }
}

function assertCompleteSync(result: SyncNowResult): void {
  const incomplete = result.skippedTargets.filter(({ target }) => result.incompleteTargets.includes(target));
  if (result.incompleteTargets.length) {
    throw new Error("Incomplete target sync: " + (incomplete.length
      ? incomplete.map(({ target, reason }) => target + " (" + reason + ")").join("; ")
      : result.incompleteTargets.join(", ")));
  }
}

function assertSeparateGlobalPack(config: EvolverConfig, packDir: string): void {
  const registered = config.projects?.registered ?? [];
  if (registered.length === 0 || !fs.existsSync(packDir)) return;
  const canonicalPack = fs.realpathSync(packDir);
  const packGitRoot = gitResolveRepoRoot(canonicalPack) ?? canonicalPack;
  for (const project of registered) {
    const root = fs.existsSync(project.rootPath) ? fs.realpathSync(project.rootPath) : project.rootPath;
    const projectGitRoot = gitResolveRepoRoot(root) ?? root;
    if (isPathWithinProject(canonicalPack, root) || isPathWithinProject(root, canonicalPack) ||
        (isPathWithinProject(packGitRoot, projectGitRoot) && isPathWithinProject(projectGitRoot, packGitRoot))) {
      throw new Error("Global methodology pack overlaps a registered project repository: " + project.name);
    }
  }
}

export async function runScopedEvolve(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts: ScopedEvolveOptions
): Promise<ScopedEvolveResult> {
  const scope = opts.scope ?? config.projects?.defaultScope ?? "global";
  if (scope !== "global" && scope !== "project" && scope !== "all") {
    throw new Error("Invalid evolution scope: " + String(scope));
  }
  let targets = (config.projects?.registered ?? []).filter((entry) => entry.enabled);
  if (opts.projectDir !== undefined) {
    const entry = findRegisteredProject(config, opts.projectDir);
    if (!entry) throw new Error("Project is not registered: " + opts.projectDir + ". Run 'agent-evolver project enable <dir>' first.");
    if (!entry.enabled) throw new Error("Project evolution is disabled for " + entry.name);
    targets = [entry];
  }
  if (scope === "global") {
    const global = await runEvolve(config, paths, opts);
    return { scope, global, projects: [], ok: global.action !== "lint_rejected" };
  }
  if (scope === "all" && !opts.dryRun) {
    assertSeparateGlobalPack(config, expandTilde(config.pack.localRepo, paths.homeDir));
  }
  const preCollectedSummary = opts.preCollectedSummary ?? (opts.skipCollect ? EMPTY_COLLECT_SUMMARY :
    await collectSessionsAndIncidents(config, paths, { since: opts.since, dryRun: opts.dryRun }));
  const projects: ScopedEvolveResult["projects"] = [];
  for (const target of targets) {
    const result = await runProjectEvolve(config, paths, target, { ...opts, preCollectedSummary });
    projects.push({ projectId: target.id, projectName: target.name, rootPath: target.rootPath, result });
  }
  const global = scope === "all" ? await runEvolve(config, paths, { ...opts, preCollectedSummary }) : undefined;
  const rejected = (action: EvolveAction) => action === "lint_rejected" || action === "reviewer_rejected";
  return {
    scope, projects, ...(global ? { global } : {}),
    ok: !projects.some(({ result }) => rejected(result.action)) && (!global || !rejected(global.action)),
  };
}

export async function runEvolve(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts: EvolveOptions
): Promise<EvolveResult> {
  if (opts.dryRun) {
    // dryRun never writes state, so it does not need the cross-process lock.
    return runEvolveInner(config, paths, opts);
  }
  // Serialize analyses and candidate updates independently of the short pack-write lock.
  return withGlobalEvolutionLock(paths, () => runEvolveInner(config, paths, opts));
}

export function withGlobalEvolutionLock<T>(paths: EvolverPaths, action: () => T | Promise<T>): Promise<T> {
  return withFileLock(path.join(paths.privateDir, "evolve.lock"), action, {
    staleMs: 60 * 60 * 1000,
    timeoutMs: 120_000,
  });
}

async function runEvolveInner(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts: EvolveOptions
): Promise<EvolveResult> {
  const dateStr =
    opts.date ?? formatDateInTimezone(new Date(), config.schedule.timezone);
  if (!isValidDateString(dateStr)) throw new Error("Invalid evolution date: " + dateStr);
  const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
  if (!fs.existsSync(packDir)) {
    throw new Error(`Methodology pack repo not found at ${packDir}`);
  }
  if (!opts.dryRun) assertSeparateGlobalPack(config, packDir);

  const collectSummary = opts.preCollectedSummary ?? (opts.skipCollect ? EMPTY_COLLECT_SUMMARY :
    await collectSessionsAndIncidents(config, paths, { since: opts.since, dryRun: opts.dryRun }));
  const failedSources = collectSummary.failedSources;
  const evidenceNote = incompleteEvidenceReason(failedSources);

  const baseFingerprint = fingerprintPackTree(packDir);
  const assertCurrentBase = () => {
    if (fingerprintPackTree(packDir) !== baseFingerprint) {
      throw new Error("Global pack changed during evolution. Re-run against the current pack.");
    }
  };
  const scorecard = evaluateVersionEfficacy({
    config,
    paths,
    packDir,
    date: dateStr,
    collectedArcs: collectSummary.arcs,
    transientIncidents: opts.dryRun ? collectSummary.incidents : undefined,
    totalSessionsOverride: collectSummary.sessionsCollected,
    dryRun: opts.dryRun,
  });

  const retroPath = path.join(paths.retrosDir, `${dateStr}.md`);

  // Persist scorecard-derived harden suggestions early so every exit path
  // (including no_incidents / rolled_back) keeps them.
  if (!opts.dryRun) {
    persistHardenSuggestions(paths, scorecard);
  }

  // Step 1: Automatic rollback closed loop takes immediate precedence when
  // eval detects net negative regression (auto mode, real runs only).
  if (
    scorecard.rollbackDecision.shouldRollback &&
    !evidenceNote &&
    config.publish.mode === "auto" &&
    !opts.dryRun
  ) {
    const preRollbackManifest = fs.existsSync(path.join(packDir, "manifest.json"))
      ? readManifest(packDir)
      : null;
    let syncNote = "";
    const rb = withPackWriteLock(config, paths, (sync) => {
      assertCurrentBase();
      const rollback = rollbackPack(packDir, {
        toTag: scorecard.rollbackDecision.targetVersion ?? undefined,
        reason: scorecard.rollbackDecision.reason,
        autoGitCommitTag: config.publish.autoGitCommitTag,
        autoGitPush: config.publish.autoGitPush,
        extraDenylist: getGlobalDenylistPatterns(config),
        branch: config.pack.branch,
        remote: config.pack.remoteUrl,
      });
      // Read and update candidates under the same lock used by record-mistake.
      const returned = returnPrinciplesToIncubator(
        loadCandidates(paths.candidatesFile),
        scorecard.rollbackDecision.offendingPrincipleIds,
        scorecard.rollbackDecision.reason,
        dateStr,
        preRollbackManifest?.principles,
        new Date().toISOString(),
      );
      saveCandidates(paths.candidatesFile, returned);
      try { assertCompleteSync(sync({ noPull: true, force: true })); }
      catch (err) { syncNote = ` Post-rollback sync failed: ${(err as Error).message}`; }
      return rollback;
    });

    writeRetroReport(retroPath, {
      date: dateStr,
      mode: opts.mode,
      action: "rolled_back",
      scorecard,
      note: `Rolled back to ${rb.restoredFromTag} as ${rb.newTag}: ${scorecard.rollbackDecision.reason}. Offending principles returned to incubator: ${scorecard.rollbackDecision.offendingPrincipleIds.join(", ") || "none"}.${syncNote}`,
      hardenSuggestions: scorecard.hardenSuggestions ?? [],
    });
    return {
      action: "rolled_back",
      status: "rolled_back",
      date: dateStr,
      scorecard,
      newVersion: rb.newVersion,
      rolledBackFromTag: rb.restoredFromTag,
      retroPath,
    };
  }

  const incidents = opts.dryRun
    ? collectSummary.incidents
    : loadRecentIncidents(paths.incidentsDir, opts.mode === "weekly" ? 7 : 2, dateStr);
  const candidates = loadCandidates(paths.candidatesFile);
  const hasReadyCandidate = candidates.some((c) => c.status === "ready");

  // Weekly global consolidation context: past 7 days of scorecards and retros.
  const recentScorecards =
    opts.mode === "weekly" ? loadRecentScorecards(paths.evalsDir, dateStr, 7) : [];
  const recentRetros =
    opts.mode === "weekly" ? loadRecentRetros(paths.retrosDir, dateStr, 7) : [];
  const crossProjectSignals = opts.mode === "weekly"
    ? opts.crossProjectSignals ?? collectCrossProjectSignals(config, paths, dateStr)
    : [];
  const hasPendingVerdicts = scorecard.verdicts.some(
    (v) => v.verdict === "promote" || v.verdict === "demote" || v.verdict === "harden"
  );

  // Weekly mode must NOT skip just because today has zero new incidents:
  // pending promote/demote/harden verdicts, an active candidate pool, or any
  // recent scorecards still warrant a consolidation pass.
  const noWork =
    opts.mode === "daily"
      ? incidents.length === 0 && !hasReadyCandidate
      : incidents.length === 0 &&
        !hasReadyCandidate &&
        !hasPendingVerdicts &&
        candidates.length === 0 &&
        recentScorecards.length === 0 &&
        crossProjectSignals.length === 0;

  if (!opts.force && noWork) {
    if (!opts.dryRun) {
      writeRetroReport(retroPath, {
        date: dateStr,
        mode: opts.mode,
        action: "no_incidents",
        scorecard,
        note: evidenceNote ??
          (opts.mode === "weekly"
            ? "No new incidents, ready candidates, pending promote/demote/harden verdicts or recent scorecards this week; LLM invocation skipped."
            : "No new friction incidents or ready incubator candidates today; LLM invocation skipped."),
        hardenSuggestions: scorecard.hardenSuggestions ?? [],
      });
    }
    return {
      action: "no_incidents",
      status: "no_incidents",
      date: dateStr,
      scorecard,
      retroPath,
      ...(evidenceNote ? { failedSources } : {}),
    };
  }

  const coreMarkdown = fs.readFileSync(path.join(packDir, "CORE.md"), "utf8");
  const manifest = readManifest(packDir);
  const budgetUtilization = {
    chineseChars: countChineseChars(coreMarkdown),
    maxChineseChars: manifest.coreBudget.maxChineseChars,
    principles: manifest.principles.length,
    maxPrinciples: manifest.coreBudget.maxPrinciples,
    bytes: Buffer.byteLength(coreMarkdown, "utf8"),
    maxBytes: manifest.coreBudget.maxBytes,
  };
  const prompt = buildEvolutionPrompt({
    mode: opts.mode,
    date: dateStr,
    coreMarkdown,
    manifest,
    incidents,
    candidates,
    scorecard,
    recentScorecards,
    recentRetros,
    budgetUtilization,
    crossProjectSignals,
  });

  // Primary runner with parse-aware fallback: invalid JSON from the primary
  // also triggers the fallback retry when one is configured.
  const run = await runWithOptionalFallback(config.runner, prompt, {
    mockHandler: opts.mockHandler,
    parseAndValidate: (raw) => parseEvolutionProposal(raw),
  });
  const originalProposal = run.parsed ?? parseEvolutionProposal(run.output);
  const gate = () => {
    const pool = updateCandidatesFromRun(paths.candidatesFile, incidents, originalProposal.l0ToL3Findings, { persist: false });
    const result = gateNewPrinciples(originalProposal, incidents, pool, crossProjectSignals, dateStr, {
      existingPrinciples: manifest.principles,
      verdicts: scorecard.verdicts,
      promotionBlockedReason: evidenceNote,
    });
    // A manual record uses the same lock and must not be lost to a stale pool.
    if (!opts.dryRun) saveCandidates(paths.candidatesFile, result.candidates);
    return result;
  };
  const gated = opts.dryRun ? gate() : withFileLockSync(paths.lockFile, gate);
  let proposal = gated.proposal;
  const gateDetails = {
    ...(gated.gatedDowngrades.length ? { gatedDowngrades: gated.gatedDowngrades } : {}),
    ...(evidenceNote ? { failedSources } : {}),
  };
  let usedFallback = run.usedFallback;
  let runnerUsed = run.runnerUsed;

  if (!opts.dryRun) {
    persistHardenSuggestions(paths, scorecard, proposal);
  }

  const hasPackEdits =
    proposal.bumpLevel !== "none" &&
    (proposal.principleChanges.length > 0 || proposal.skillUpdates.length > 0);

  if (!hasPackEdits) {
    if (!opts.dryRun) {
      writeRetroReport(retroPath, {
        date: dateStr,
        mode: opts.mode,
        action: "no_change",
        scorecard,
        proposal,
        note: evidenceNote ?? "Findings absorbed into candidates/evals without mutating methodology pack.",
        runnerUsed,
        usedFallback,
        hardenSuggestions: mergeHardenSuggestions(scorecard, proposal),
      });
    }
    return {
      action: "no_change",
      status: "no_change",
      date: dateStr,
      scorecard,
      retroPath,
      proposal,
      ...gateDetails,
      usedFallback,
      runnerUsed,
    };
  }

  // Stage pack edits in an isolated temp directory before running lint hard gate
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-stage-"));
  try {
    let stagingPack = path.join(stagingRoot, "pack-initial");
    const stage = (dest: string, candidate: EvolutionProposal) => {
      const prepare = () => {
        assertCurrentBase();
        return stageGlobalProposal(packDir, dest, dateStr, candidate);
      };
      return opts.dryRun ? prepare() : withPackWriteLock(config, paths, prepare);
    };
    const nextVersion = stage(stagingPack, proposal);
    const lintOpts = { extraDenylist: getGlobalDenylistPatterns(config) };
    let lint = lintPack(stagingPack, lintOpts);
    let lintRepairNote = "";
    if (!lint.ok) {
      const firstIssues = lint.issues.filter((issue) => issue.severity === "error").map((issue) => issue.code).join(", ");
      try {
        const repair = await runLintRepair(config.runner, {
          mode: opts.mode, date: dateStr, originalProposal: proposal, lintIssues: lint.issues, coreMarkdown, manifest,
        }, { mockHandler: opts.mockHandler });
        const repaired = repair.parsed!;
        const fresh = path.join(stagingRoot, "pack-repaired");
        stage(fresh, repaired);
        lint = lintPack(fresh, lintOpts);
        stagingPack = fresh;
        proposal = repaired;
        usedFallback ||= repair.usedFallback;
        runnerUsed = repair.runnerUsed;
        lintRepairNote = "Lint repair " + (lint.ok ? "passed" : "failed") + " after: " + firstIssues;
      } catch {
        lintRepairNote = "Lint repair could not produce a valid staged proposal after: " + firstIssues;
      }
    }

    if (!lint.ok) {
      if (!opts.dryRun) {
        writeRetroReport(retroPath, {
          date: dateStr,
          mode: opts.mode,
          action: "lint_rejected",
          scorecard,
          proposal,
          lint,
          note: "Proposed pack changes failed deterministic lint hard gate and were safely discarded. " + lintRepairNote,
          runnerUsed,
          usedFallback,
          hardenSuggestions: mergeHardenSuggestions(scorecard, proposal),
        });
      }
      return {
        action: "lint_rejected",
        status: "lint_rejected",
        date: dateStr,
        scorecard,
        lint,
        retroPath,
        proposal,
        ...gateDetails,
        usedFallback,
        runnerUsed,
      };
    }

    // Independent adversarial reviewer gate — only AFTER staging passes lint.
    const reviewerOutcome = await runReviewerGate(config, () => buildReviewerPrompt({
      proposal,
      currentCore: coreMarkdown,
      stagedCore: fs.readFileSync(path.join(stagingPack, "CORE.md"), "utf8"),
      stagedManifest: readManifest(stagingPack),
      scorecard,
      incidents,
      candidates: gated.candidates,
      redactOpts: { homeDir: paths.homeDir, denylistPatterns: getGlobalDenylistPatterns(config) },
    }), { mockHandler: opts.mockHandler });
    if (reviewerOutcome && !reviewerOutcome.approved) {
      if (!opts.dryRun) {
        writeRetroReport(retroPath, {
          date: dateStr,
          mode: opts.mode,
          action: "reviewer_rejected",
          scorecard,
          proposal,
          lint,
          note: `Independent reviewer rejected v${nextVersion}: ${reviewerOutcome.blockingIssues.join("; ")}. Live pack unchanged.`,
          runnerUsed,
          usedFallback,
          reviewerOutcome,
          hardenSuggestions: mergeHardenSuggestions(scorecard, proposal),
        });
      }
      return {
        action: "reviewer_rejected",
        status: "reviewer_rejected",
        date: dateStr,
        scorecard,
        lint,
        retroPath,
        proposal,
        ...gateDetails,
        usedFallback,
        runnerUsed,
        reviewerOutcome,
      };
    }

    if (opts.dryRun || evidenceNote || config.publish.mode === "review") {
      let reviewArtifactPath: string | null = null;
      let reviewBranch: string | null = null;
      if (!opts.dryRun) {
        // Must run BEFORE the finally-block removes staging: the artifact
        // snapshots the exact staged tree onto a dedicated review branch.
        const artifact = withPackWriteLock(config, paths, () => {
          assertCurrentBase();
          return publishReviewArtifact({
            repoDir: packDir,
            stagedDir: stagingPack,
            newVersion: nextVersion,
            dateStr,
            reviewsDir: paths.reviewsDir,
            summary: proposal.analysisSummary,
            proposal,
            scorecard,
            baseVersion: manifest.packVersion,
            ...(evidenceNote ? { failedSources } : {}),
          });
        });
        reviewArtifactPath = artifact.reviewArtifactPath;
        reviewBranch = artifact.reviewBranch;
        writeRetroReport(retroPath, {
          date: dateStr,
          mode: opts.mode,
          action: "review_pending",
          scorecard,
          proposal,
          lint,
          note: `Staged v${nextVersion} passed lint${reviewerOutcome ? " and independent review" : ""}. ${evidenceNote ?? 'publish.mode="review" paused auto-publish.'} Review branch: ${reviewBranch ?? "(none — repo has no commits)"}; artifact: ${reviewArtifactPath}. ${lintRepairNote}`,
          runnerUsed,
          usedFallback,
          reviewerOutcome,
          reviewArtifactPath,
          reviewBranch,
          hardenSuggestions: mergeHardenSuggestions(scorecard, proposal),
        });
      }
      return {
        action: "review_pending",
        status: "review_pending",
        date: dateStr,
        scorecard,
        newVersion: nextVersion,
        lint,
        retroPath,
        proposal,
        ...gateDetails,
        usedFallback,
        runnerUsed,
        reviewerOutcome,
        reviewArtifactPath,
        reviewBranch,
      };
    }

    // Keep publish, deployment, and compensation serialized against pulls and review applies.
    return withPackWriteLock(config, paths, (sync) => {
      assertCurrentBase();
      if (config.publish.autoGitCommitTag && isGitRepo(packDir)) assertPublishBranch(packDir, config.pack.branch);
      assertCleanPackRepo(packDir);
      const pub = publishStagedPack(packDir, stagingPack, {
        autoGitCommitTag: config.publish.autoGitCommitTag,
        autoGitPush: config.publish.autoGitPush,
        extraDenylist: getGlobalDenylistPatterns(config),
        commitMessage: `chore(pack): evolve ${pubLabel(opts.mode)} v${nextVersion}`,
        branch: config.pack.branch,
        remote: config.pack.remoteUrl,
      });

      try {
        assertCompleteSync(sync({ noPull: true }));
      } catch (syncErr) {
        // Never leave a "published but unsynced" dirty state: roll back to the
        // previous stable tag immediately (auto mode).
        const prevTag = `v${manifest.packVersion}`;
        let rb;
        try {
          rb = rollbackPack(packDir, {
            toTag: gitTagExists(packDir, prevTag) ? prevTag : undefined,
            reason: "Post-publish sync failed; automatically rolled back to previous stable release",
            autoGitCommitTag: config.publish.autoGitCommitTag,
            autoGitPush: config.publish.autoGitPush,
            extraDenylist: getGlobalDenylistPatterns(config),
            branch: config.pack.branch,
            remote: config.pack.remoteUrl,
          });
        } catch (rbErr) {
          const note = `Published ${pub.tag} but sync failed (${(syncErr as Error).message}) AND automatic rollback failed (${(rbErr as Error).message}). Manual intervention required.`;
          writeRetroReport(retroPath, {
            date: dateStr,
            mode: opts.mode,
            action: "rolled_back",
            scorecard,
            proposal,
            lint: pub.lint,
            note,
            runnerUsed,
            usedFallback,
            reviewerOutcome,
            hardenSuggestions: mergeHardenSuggestions(scorecard, proposal),
          });
          throw new Error(note);
        }
        let compensationNote = "";
        try { assertCompleteSync(sync({ noPull: true, force: true })); }
        catch (error) { compensationNote = " Restored pack could not be fully synchronized: " + (error as Error).message; }
        writeRetroReport(retroPath, {
          date: dateStr,
          mode: opts.mode,
          action: "rolled_back",
          scorecard,
          proposal,
          lint: pub.lint,
          note: `Published ${pub.tag} but post-publish sync failed (${(syncErr as Error).message}); automatically rolled back to ${rb.restoredFromTag} as ${rb.newTag}.${compensationNote}`,
          runnerUsed,
          usedFallback,
          reviewerOutcome,
          hardenSuggestions: mergeHardenSuggestions(scorecard, proposal),
        });
        return {
          action: "rolled_back",
          status: "rolled_back",
          date: dateStr,
          scorecard,
          newVersion: rb.newVersion,
          rolledBackFromTag: rb.restoredFromTag,
          lint: pub.lint,
          retroPath,
          proposal,
          ...gateDetails,
          usedFallback,
          runnerUsed,
          reviewerOutcome,
        };
      }

      // Only after publishPackChanges + syncNow BOTH succeeded: mark the
      // corresponding candidates promoted (content-adding actions only).
      markCandidatesPromoted(paths.candidatesFile, promotedMistakeClasses(proposal));

      writeRetroReport(retroPath, {
        date: dateStr,
        mode: opts.mode,
        action: "published",
        scorecard,
        proposal,
        lint: pub.lint,
        note: `Published ${pub.tag} and synced across enabled targets. ${lintRepairNote}`,
        runnerUsed,
        usedFallback,
        reviewerOutcome,
        hardenSuggestions: mergeHardenSuggestions(scorecard, proposal),
      });

      return {
        action: "published",
        status: "published",
        date: dateStr,
        scorecard,
        newVersion: pub.version,
        lint: pub.lint,
        retroPath,
        proposal,
        ...gateDetails,
        usedFallback,
        runnerUsed,
        reviewerOutcome,
      };
    });
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export async function applyGlobalReview(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: { reviewPath?: string; expectedDigest?: string; trigger?: RunTrigger },
): Promise<{ ok: true; appliedVersion: string; reviewArtifactPath: string; reviewBranch: string | null; synced: true }> {
  return withPackWriteLock(config, paths, (sync) => {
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
      autoGitCommitTag: config.publish.autoGitCommitTag,
      branch: config.pack.branch,
      remote: config.pack.remoteUrl,
      ...lintOpts,
      commitMessage: "chore(pack): apply reviewed v" + record.version,
    };
    const gitRelease = config.publish.autoGitCommitTag && isGitRepo(packDir);
    const releaseTag = "v" + record.version;
    const matchesTaggedTree = () => !gitRelease || (gitTagExists(packDir, releaseTag) &&
      gitIndexTreeOid(packDir) === gitTreeOid(packDir, "refs/tags/" + releaseTag));
    const matchesPublishedBundle = () => gitRelease
      ? gitIndexTreeOid(packDir, bundle, gitOwnedPackPaths(packDir, bundle)) === gitTreeOid(packDir, "refs/tags/" + releaseTag)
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
    if (config.publish.autoGitPush || (alreadyPublished && config.publish.autoGitCommitTag)) {
      publishPackChanges(packDir, { ...policy, autoGitPush: config.publish.autoGitPush });
    }
    assertCompleteSync(sync({ noPull: true }));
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
    return { ok: true, appliedVersion: record.version, reviewArtifactPath, reviewBranch: record.reviewBranch ?? null, synced: true };
  });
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
    hardenSuggestions: readJson<HardenSuggestion[]>(paths.hardenSuggestionsFile, []),
    candidates: loadCandidates(paths.candidatesFile),
    recentRetros: loadRecentRetros(paths.retrosDir, formatDateInTimezone(new Date(), config.schedule.timezone), 7),
    rollbackTags: isGitRepo(packDir) ? gitListSemverTags(packDir) : [],
  };
}

function promotedMistakeClasses(proposal: EvolutionProposal): string[] {
  return proposal.principleChanges
    .filter((change) => ["add", "update", "merge", "promote"].includes(change.action))
    .map((change) => change.targetMistakeClass);
}

function stageGlobalProposal(packDir: string, stagingPack: string, date: string, proposal: EvolutionProposal): string {
  if (proposal.bumpLevel === "none" || (!proposal.principleChanges.length && !proposal.skillUpdates.length)) {
    throw new Error("Cannot stage a proposal without pack changes");
  }
  const manifest = readManifest(packDir);
  if (isGitRepo(packDir)) copyTrackedWorkTree(packDir, stagingPack);
  else copyDirExcludingGit(packDir, stagingPack);
  const nextVersion = bumpSemver(
    manifest.packVersion,
    proposal.bumpLevel
  );

  if (proposal.principleChanges.length > 0) {
    applyCoreAndManifestChanges(stagingPack, proposal.principleChanges, nextVersion);
  } else {
    const m = readManifest(stagingPack);
    m.packVersion = nextVersion;
    m.updatedAt = new Date().toISOString();
    writeManifest(stagingPack, m);
  }

  for (const sk of proposal.skillUpdates) {
    if (!/^[a-zA-Z0-9_-]+$/.test(sk.name)) throw new Error("Invalid global Skill name");
    const skFile = path.join(stagingPack, "skills", sk.name, "SKILL.md");
    if (fs.existsSync(skFile)) applySkillUpdate(skFile, sk);
  }

  const bullets =
    proposal.changelogBullets.length > 0
      ? proposal.changelogBullets
      : [proposal.analysisSummary];
  prependChangelogEntry(
    path.join(stagingPack, "CHANGELOG.md"),
    nextVersion,
    date,
    bullets,
    "Changed"
  );

  const updatedManifest = readManifest(stagingPack);
  updatedManifest.changelogSummary = bullets[0] ?? proposal.analysisSummary;
  writeManifest(stagingPack, updatedManifest);
  return nextVersion;
}

function hardenKey(s: HardenSuggestion): string {
  return `${s.targetMistakeClass.toLowerCase()}|${s.mechanism}|${(s.relatedPrincipleId ?? "").toLowerCase()}`;
}

/** Dedup-merge scorecard and proposal hardening suggestions (scorecard first). */
function mergeHardenSuggestions(
  scorecard: VersionScorecard,
  proposal?: EvolutionProposal
): HardenSuggestion[] {
  const out: HardenSuggestion[] = [];
  const seen = new Set<string>();
  const push = (s: HardenSuggestion): void => {
    const key = hardenKey(s);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(s);
  };
  for (const s of scorecard.hardenSuggestions ?? []) push(s);
  for (const s of proposal?.hardenSuggestions ?? []) {
    push({
      id: `harden-prop-${s.targetMistakeClass}-${s.mechanism}`,
      title: s.title,
      targetMistakeClass: s.targetMistakeClass,
      mechanism: s.mechanism,
      description: s.description,
      relatedPrincipleId: s.relatedPrincipleId,
      createdAt: new Date().toISOString(),
    });
  }
  return out;
}

/**
 * Persist dedup-merged harden suggestions (existing file + scorecard + proposal)
 * to paths.hardenSuggestionsFile. Never called during dryRun.
 */
function persistHardenSuggestions(
  paths: EvolverPaths,
  scorecard: VersionScorecard,
  proposal?: EvolutionProposal
): void {
  const existing = readJson<HardenSuggestion[]>(paths.hardenSuggestionsFile, []);
  const merged: HardenSuggestion[] = [];
  const seen = new Set<string>();
  for (const s of Array.isArray(existing) ? existing : []) {
    if (!s || typeof s !== "object" || typeof s.targetMistakeClass !== "string") continue;
    const key = hardenKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(s);
  }
  for (const s of mergeHardenSuggestions(scorecard, proposal)) {
    const key = hardenKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(s);
  }
  writeJsonAtomic(paths.hardenSuggestionsFile, merged);
}

function pubLabel(mode: "daily" | "weekly"): string {
  return mode === "weekly" ? "weekly consolidation" : "daily retro";
}

function copyDirExcludingGit(srcDir: string, destDir: string): void {
  copyTreePreservingLinks(srcDir, destDir, (source) => path.basename(source).toLowerCase() !== ".git");
}

interface RetroInfo {
  date: string;
  mode: "daily" | "weekly";
  action: string;
  scorecard: VersionScorecard;
  proposal?: EvolutionProposal;
  lint?: LintResult;
  note: string;
  runnerUsed?: string;
  usedFallback?: boolean;
  reviewerOutcome?: ReviewerFeedback | null;
  hardenSuggestions?: HardenSuggestion[];
  reviewArtifactPath?: string | null;
  reviewBranch?: string | null;
}

function writeRetroReport(retroPath: string, info: RetroInfo): void {
  const lines: string[] = [
    `# Agent Evolution Retro (${info.date} / ${info.mode})`,
    "",
    `- **Action**: \`${info.action}\``,
    `- **Active Version**: \`${info.scorecard.activeVersion ?? "none"}\``,
    `- **Sessions / Arcs / Incidents**: ${info.scorecard.totalSessionsScanned} / ${info.scorecard.totalArcsScanned} / ${info.scorecard.totalIncidents}`,
    `- **Note**: ${info.note}`,
  ];

  if (info.runnerUsed) {
    lines.push(
      `- **Runner**: \`${info.runnerUsed}\` (usedFallback: ${info.usedFallback ? "yes" : "no"})`
    );
  }
  if (info.reviewerOutcome) {
    const r = info.reviewerOutcome;
    lines.push(
      `- **Reviewer**: ${r.approved ? "approved" : "rejected"}${r.blockingIssues.length > 0 ? ` — blocking: ${r.blockingIssues.join("; ")}` : ""}`
    );
    if (r.warnings.length > 0) lines.push(`  - Warnings: ${r.warnings.join("; ")}`);
    if (r.notes) lines.push(`  - Notes: ${r.notes}`);
  }
  if (info.reviewArtifactPath || info.reviewBranch) {
    lines.push(`- **Review Artifact**: ${info.reviewArtifactPath ?? "(none)"}`);
    lines.push(`- **Review Branch**: \`${info.reviewBranch ?? "(none)"}\``);
  }

  lines.push(
    "",
    "## Version Efficacy Scorecard",
    `- Reach targets: ${info.scorecard.reach.deployedTargets.join(", ") || "none"}`,
    `- Rollback decision: \`${info.scorecard.rollbackDecision.tier}\` — ${info.scorecard.rollbackDecision.reason}`
  );

  if (info.proposal) {
    lines.push("", "## Analysis Summary", info.proposal.analysisSummary);
    const sc = info.proposal.selfCritiquePass;
    lines.push(
      "",
      "## Self-Critique Pass",
      `- Overfitting risk: ${sc.overfittingRisk}`,
      `- Side-effect risk: ${sc.sideEffectRisk}`,
      `- Leakage check passed: ${sc.leakageCheckPassed ? "yes" : "no"}`,
      ...(sc.missing ? ["- ⚠️ Missing: runner omitted selfCritiquePass"] : []),
      `- Notes: ${sc.notes}`
    );
  }

  if (info.hardenSuggestions && info.hardenSuggestions.length > 0) {
    lines.push("", "## Harden Suggestions");
    for (const s of info.hardenSuggestions) {
      lines.push(
        `- [${s.mechanism}] ${s.title} (class: ${s.targetMistakeClass}${s.relatedPrincipleId ? `, principle: ${s.relatedPrincipleId}` : ""}) — ${s.description}`
      );
    }
  }

  if (info.lint && !info.lint.ok) {
    lines.push("", "## Lint Rejection Details");
    for (const issue of info.lint.issues) {
      lines.push(`- [${issue.code}] ${issue.file}: ${issue.message}`);
    }
  }

  writeFileAtomic(retroPath, `${lines.join("\n")}\n`);
}

export { listGlobalReviews } from "../pack/publish.js";
