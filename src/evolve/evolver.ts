import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectSessionsAndIncidents, isPathWithinProject, type CollectSummary } from "../collect/collector.js";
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
import { fingerprintPackTree, listGlobalReviews, publishPackChanges, publishReviewArtifact, rollbackPack } from "../pack/publish.js";
import type { EvolverPaths } from "../paths.js";
import { expandTilde } from "../paths.js";
import { syncNow } from "../sync/syncer.js";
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
import { copyDirAtomic, ensureDir, readJson, writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";
import { gitExportRefToDir, gitListSemverTags, gitResolveRepoRoot, gitTagExists, isGitRepo, runGit } from "../utils/git.js";
import { withFileLock } from "../utils/lock.js";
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
  parseReviewerFeedback,
} from "./prompts.js";
import { invokeReviewer, runLintRepair, runWithOptionalFallback } from "./runners.js";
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
  sessions: [], arcs: [], incidents: [],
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
  // IMPORTANT (self-deadlock avoidance): syncNow()/subscribePack() acquire
  // paths.lockFile via the NON-reentrant withFileLockSync. Holding paths.lockFile
  // across runEvolve would deadlock every internal syncNow call (same process,
  // same lock file). runEvolve therefore guards itself with a DEDICATED
  // <private>/evolve.lock, which still serializes scheduled vs manual evolve
  // runs while leaving paths.lockFile free for the sync/collect machinery.
  return withGlobalEvolutionLock(paths, () => runEvolveInner(config, paths, opts));
}

function withGlobalEvolutionLock<T>(paths: EvolverPaths, action: () => T | Promise<T>): Promise<T> {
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
    config.publish.mode === "auto" &&
    !opts.dryRun
  ) {
    const preRollbackManifest = fs.existsSync(path.join(packDir, "manifest.json"))
      ? readManifest(packDir)
      : null;
    const rb = rollbackPack(packDir, {
      toTag: scorecard.rollbackDecision.targetVersion ?? undefined,
      reason: scorecard.rollbackDecision.reason,
      autoGitCommitTag: config.publish.autoGitCommitTag,
      autoGitPush: config.publish.autoGitPush,
      extraDenylist: getGlobalDenylistPatterns(config),
      branch: config.pack.branch,
    });
    let syncNote = "";
    try {
      // Safe: runEvolve holds evolve.lock, NOT paths.lockFile (see above).
      syncNow(config, paths, { noPull: true });
    } catch (err) {
      syncNote = ` Post-rollback sync failed: ${(err as Error).message}`;
    }

    // Return the offending principles to the incubator with the negative
    // rollback reason + date so later cycles re-analyze instead of re-promoting.
    const returned = returnPrinciplesToIncubator(
      loadCandidates(paths.candidatesFile),
      scorecard.rollbackDecision.offendingPrincipleIds,
      scorecard.rollbackDecision.reason,
      dateStr,
      preRollbackManifest?.principles
    );
    saveCandidates(paths.candidatesFile, returned);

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
        note:
          opts.mode === "weekly"
            ? "No new incidents, ready candidates, pending promote/demote/harden verdicts or recent scorecards this week; LLM invocation skipped."
            : "No new friction incidents or ready incubator candidates today; LLM invocation skipped.",
        hardenSuggestions: scorecard.hardenSuggestions ?? [],
      });
    }
    return {
      action: "no_incidents",
      status: "no_incidents",
      date: dateStr,
      scorecard,
      retroPath,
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
  const pool = updateCandidatesFromRun(paths.candidatesFile, incidents, originalProposal.l0ToL3Findings, { persist: false });
  const gated = gateNewPrinciples(originalProposal, incidents, pool, crossProjectSignals, dateStr);
  let proposal = gated.proposal;
  const gateDetails = gated.gatedDowngrades.length ? { gatedDowngrades: gated.gatedDowngrades } : {};
  let usedFallback = run.usedFallback;
  let runnerUsed = run.runnerUsed;

  if (!opts.dryRun) {
    // Only sets observing/ready (deterministic session gate); "promoted" is
    // exclusively marked after lint + publish + sync all succeed below.
    saveCandidates(paths.candidatesFile, gated.candidates);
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
        note: "Findings absorbed into candidates/evals without mutating methodology pack.",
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
    const nextVersion = stageGlobalProposal(packDir, stagingPack, dateStr, proposal);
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
        stageGlobalProposal(packDir, fresh, dateStr, repaired);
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
    let reviewerOutcome: ReviewerFeedback | null = null;
    if (config.runner.reviewer) {
      const reviewerPrompt = buildReviewerPrompt({
        proposal,
        currentCore: coreMarkdown,
        stagedCore: fs.readFileSync(path.join(stagingPack, "CORE.md"), "utf8"),
        stagedManifest: readManifest(stagingPack),
        scorecard,
      });
      const rev = await invokeReviewer(config, reviewerPrompt, {
        mockHandler: opts.mockHandler,
      });
      if (rev) {
        try {
          reviewerOutcome = parseReviewerFeedback(rev.output);
        } catch (err) {
          // Fail-closed: unparseable reviewer feedback blocks auto-publish.
          reviewerOutcome = {
            approved: false,
            blockingIssues: [
              `Reviewer output could not be parsed: ${(err as Error).message}`,
            ],
            warnings: [],
            notes: "Fail-closed: unparseable reviewer feedback blocks auto-publish.",
          };
        }
        if (!reviewerOutcome.approved && reviewerOutcome.blockingIssues.length > 0) {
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
      }
    }

    if (opts.dryRun || config.publish.mode === "review") {
      let reviewArtifactPath: string | null = null;
      let reviewBranch: string | null = null;
      if (!opts.dryRun) {
        // Must run BEFORE the finally-block removes staging: the artifact
        // snapshots the exact staged tree onto a dedicated review branch.
        const artifact = publishReviewArtifact({
          repoDir: packDir,
          stagedDir: stagingPack,
          newVersion: nextVersion,
          dateStr,
          reviewsDir: paths.reviewsDir,
          summary: proposal.analysisSummary,
          proposal,
          scorecard,
          baseVersion: manifest.packVersion,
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
          note: `Staged v${nextVersion} passed lint${reviewerOutcome ? " and independent review" : ""}; publish.mode="review" paused auto-publish. Review branch: ${reviewBranch ?? "(none — repo has no commits)"}; artifact: ${reviewArtifactPath}. ${lintRepairNote}`,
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

    // Apply verified staged changes to packDir (preserving .git)
    applyStagedFilesToRepo(stagingPack, packDir);
    const pub = publishPackChanges(packDir, {
      autoGitCommitTag: config.publish.autoGitCommitTag,
      autoGitPush: config.publish.autoGitPush,
      extraDenylist: getGlobalDenylistPatterns(config),
      commitMessage: `chore(pack): evolve ${pubLabel(opts.mode)} v${nextVersion}`,
      branch: config.pack.branch,
    });

    try {
      syncNow(config, paths, { noPull: true });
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
      writeRetroReport(retroPath, {
        date: dateStr,
        mode: opts.mode,
        action: "rolled_back",
        scorecard,
        proposal,
        lint: pub.lint,
        note: `Published ${pub.tag} but post-publish sync failed (${(syncErr as Error).message}); automatically rolled back to ${rb.restoredFromTag} as ${rb.newTag}.`,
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
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export async function applyGlobalReview(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: { reviewPath?: string; trigger?: RunTrigger },
): Promise<{ ok: true; appliedVersion: string; reviewArtifactPath: string; reviewBranch: string | null; synced: true }> {
  return withGlobalEvolutionLock(paths, () => {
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
    const before = readManifest(packDir).packVersion;
    const startedAt = new Date();
    const lintOpts = { extraDenylist: getGlobalDenylistPatterns(config) };
    const checkLint = (candidate: string) => {
      const lint = lintPack(candidate, lintOpts);
      if (!lint.ok) throw new Error("Global review failed lint: " +
        lint.issues.filter((issue) => issue.severity === "error").map((issue) => "[" + issue.code + "] " + issue.message).join("; "));
    };
    if (record.publishedFingerprint) {
      // A review remains pending if sync failed after a successful publish.
      // Retry sync only against the exact already-published tree.
      if (before !== record.version || fingerprintPackTree(packDir) !== record.publishedFingerprint) {
        throw new Error("Published review no longer matches the live pack");
      }
      checkLint(packDir);
    } else {
      if (!isValidDateString(record.date) || (record.baseVersion !== undefined && record.baseVersion !== before) ||
          (record.baseFingerprint && fingerprintPackTree(packDir) !== record.baseFingerprint) ||
          (record.proposal.bumpLevel !== "minor" && record.proposal.bumpLevel !== "patch") ||
          bumpSemver(before, record.proposal.bumpLevel) !== record.version) {
        throw new Error("Global review is stale or has an invalid version. Generate a new review against the current pack.");
      }
      if (config.publish.autoGitCommitTag && isGitRepo(packDir) && gitTagExists(packDir, "v" + record.version)) {
        throw new Error("Global review version already has a release tag");
      }
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-review-apply-"));
      const stage = path.join(root, "pack");
      try {
        if (record.reviewBranch) {
          const expectedBranch = "evolve/review-" + record.date + "-v" + record.version;
          if (record.reviewBranch !== expectedBranch) throw new Error("Invalid global review branch");
          const commit = runGit(["rev-parse", "--verify", "refs/heads/" + record.reviewBranch], { cwd: packDir });
          if (record.reviewCommit && commit !== record.reviewCommit) throw new Error("Global review branch changed since staging");
          gitExportRefToDir(packDir, commit, stage);
        } else {
          stageGlobalProposal(packDir, stage, record.date, record.proposal);
        }
        if (readManifest(stage).packVersion !== record.version) throw new Error("Global review tree has an unexpected version");
        checkLint(stage);
        applyStagedFilesToRepo(stage, packDir);
        publishPackChanges(packDir, {
          autoGitCommitTag: config.publish.autoGitCommitTag,
          autoGitPush: config.publish.autoGitPush,
          branch: config.pack.branch,
          ...lintOpts,
          commitMessage: "chore(pack): apply reviewed v" + record.version,
        });
        record.publishedFingerprint = fingerprintPackTree(packDir);
        writeJsonAtomic(reviewArtifactPath, record);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
    syncNow(config, paths, { noPull: true });
    markCandidatesPromoted(paths.candidatesFile, promotedMistakeClasses(record.proposal));
    const finishedAt = new Date();
    writeJsonAtomic(reviewArtifactPath, { ...record, appliedAt: finishedAt.toISOString(), appliedVersion: record.version });
    appendRunLog(paths, config, {
      command: "review", action: "apply", scope: "global", trigger: opts?.trigger ?? resolveRunTrigger(), status: "ok",
      startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
      durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()), versionBefore: before, versionAfter: record.version,
      summary: "Applied and synced global review v" + record.version,
    });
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
  copyDirExcludingGit(packDir, stagingPack);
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
  ensureDir(destDir);
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.name === ".git") continue;
    const s = path.join(srcDir, ent.name);
    const d = path.join(destDir, ent.name);
    if (ent.isDirectory()) {
      copyDirExcludingGit(s, d);
    } else if (ent.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function applyStagedFilesToRepo(stagingDir: string, repoDir: string): void {
  for (const ent of fs.readdirSync(repoDir, { withFileTypes: true })) {
    if (ent.name === ".git") continue;
    const existing = path.join(repoDir, ent.name);
    if (!fs.existsSync(path.join(stagingDir, ent.name))) {
      fs.rmSync(existing, { recursive: true, force: true });
    }
  }
  for (const ent of fs.readdirSync(stagingDir, { withFileTypes: true })) {
    if (ent.name === ".git") continue;
    const s = path.join(stagingDir, ent.name);
    const d = path.join(repoDir, ent.name);
    if (ent.isDirectory()) {
      copyDirAtomic(s, d);
    } else if (ent.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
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
