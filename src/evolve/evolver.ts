import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectSessionsAndIncidents, incompleteEvidenceReason, type CollectSummary } from "../collect/collector.js";
import { findRegisteredProject } from "../commands/project.js";
import { assertEvolutionEnabled, getGlobalDenylistPatterns } from "../config.js";
import { countChineseChars, lintPack } from "../pack/lint.js";
import { readManifest } from "../pack/manifest.js";
import { assertPublishBranch, fingerprintPackTree, publishReviewArtifact, publishStagedPack, rollbackPack } from "../pack/publish.js";
import { expandTilde, type EvolverPaths } from "../paths.js";
import { pushAppliedRollback, reconcilePublishedPack, syncWithReconciliation, withPackWriteLock, withPackWriteLockAsync } from "../sync/syncer.js";
import { readPendingRuleConflicts } from "../sync/conflict-state.js";
import { readAppliedRuleChange, recordAppliedRuleChange } from "../sync/rule-publication.js";
import { rollbackRulePackLocked } from "../sync/rollback-decision.js";
import type {
  EvolveResult as CanonicalEvolveResult, CrossProjectSignal, EvolverConfig, EvolutionProposal,
  EvolutionScope, LintResult, ReviewerFeedback,
} from "../types.js";
import { isGitRepo } from "../utils/git.js";
import { withFileLock, withFileLockSync } from "../utils/lock.js";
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
import { assertCleanPackRepo, assertCompleteSync, assertSeparateGlobalPack, pubLabel, stageGlobalProposal, writeRetroReport } from "./global/artifacts.js";
import { collectCrossProjectSignals, runProjectEvolve, type ProjectEvolveResult } from "./project-evolver.js";
import { mergeHardenSuggestions, persistHardenSuggestions, promotedMistakeClasses } from "./shared.js";

export { applyGlobalReview, inspectGlobalPack } from "./global/review.js";
export { listGlobalReviews } from "../pack/publish.js";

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
  ruleRefreshDone?: boolean;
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

export type ScopedEvolveOptions = EvolveOptions & {
  scope?: EvolutionScope;
  projectDir?: string;
  onProjectResult?: (project: ScopedEvolveResult["projects"][number]) => void;
};

export interface ScopedEvolveResult {
  scope: EvolutionScope;
  global?: EvolveResult;
  projects: Array<{ projectId: string; projectName: string; rootPath: string; result: ProjectEvolveResult }>;
  warnings?: string[];
  push?: EvolveResult["push"];
  ok: boolean;
}

export async function runScopedEvolve(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts: ScopedEvolveOptions
): Promise<ScopedEvolveResult> {
  assertEvolutionEnabled(config, paths);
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
  const refresh = config.schemaVersion === 2 && !opts.dryRun ? await refreshRulesBeforeEvolution(config, paths, opts) : undefined;
  const preCollectedSummary = opts.preCollectedSummary ?? (opts.skipCollect ? EMPTY_COLLECT_SUMMARY :
    await collectSessionsAndIncidents(config, paths, { since: opts.since, dryRun: opts.dryRun }));
  const projects: ScopedEvolveResult["projects"] = [];
  for (const target of targets) {
    const result = await runProjectEvolve(config, paths, target, { ...opts, preCollectedSummary });
    const completed = { projectId: target.id, projectName: target.name, rootPath: target.rootPath, result };
    projects.push(completed);
    opts.onProjectResult?.(completed);
  }
  let global = scope === "all" ? await runEvolve(config, paths, { ...opts, preCollectedSummary,
    ruleRefreshDone: refresh !== undefined }) : undefined;
  if (global && refresh?.length) global = { ...global, warnings: [...refresh, ...(global.warnings ?? [])] };
  if (!global && config.schemaVersion === 2 && !opts.dryRun && config.syncModel?.push.enabled &&
      readAppliedRuleChange(paths) && !readPendingRuleConflicts(paths).rollback) {
    const push = await reconcilePublishedPack(config, paths, { push: true, reason: "post-project evolution", mockHandler: opts.mockHandler });
    return { scope, projects, push,
      ok: !projects.some(({ result }) => result.action === "lint_rejected" || result.action === "reviewer_rejected"),
      warnings: [...(refresh ?? []), ...push.warnings] };
  }
  const rejected = (action: EvolveAction) => action === "lint_rejected" || action === "reviewer_rejected";
  return {
    scope, projects, ...(global ? { global } : {}),
    ...(!global && refresh?.length ? { warnings: refresh } : {}),
    ok: !projects.some(({ result }) => rejected(result.action)) && (!global || !rejected(global.action)),
  };
}

async function refreshRulesBeforeEvolution(config: EvolverConfig, paths: EvolverPaths, opts: EvolveOptions): Promise<string[]> {
  if (!config.pack.remoteUrl && !readPendingRuleConflicts(paths).connection) return [];
  resolveGlobalRunLocation(config, paths, opts);
  try {
    const synced = await syncWithReconciliation(config, paths, { quiet: true },
      { push: false, reason: "pre-evolve", mockHandler: opts.mockHandler });
    assertCompleteSync(synced);
    return synced.warnings ?? [];
  } catch (error) {
    return ["Pre-evolution rule refresh did not complete: " + (error as Error).message];
  }
}

export async function runEvolve(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts: EvolveOptions
): Promise<EvolveResult> {
  assertEvolutionEnabled(config, paths);
  if (opts.dryRun) {
    // dryRun never writes state, so it does not need the cross-process lock.
    return runEvolveInner(config, paths, opts);
  }
  // Serialize analyses and candidate updates independently of the short pack-write lock.
  return withGlobalEvolutionLock(paths, async () => {
    const warnings = opts.ruleRefreshDone ? [] : await refreshRulesBeforeEvolution(config, paths, opts);
    let evolved = await runEvolveInner(config, paths, opts);
    if (!evolved.push && config.schemaVersion === 2 && config.syncModel?.push.enabled &&
        readAppliedRuleChange(paths) && !readPendingRuleConflicts(paths).rollback) {
      const push = await reconcilePublishedPack(config, paths, { push: true, reason: "post-evolution", mockHandler: opts.mockHandler });
      evolved = { ...evolved, push };
    }
    return warnings.length ? { ...evolved, warnings: [...warnings, ...(evolved.warnings ?? [])] } : evolved;
  });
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
  const location = resolveGlobalRunLocation(config, paths, opts);
  const collectSummary = opts.preCollectedSummary ?? (opts.skipCollect ? EMPTY_COLLECT_SUMMARY :
    await collectSessionsAndIncidents(config, paths, { since: opts.since, dryRun: opts.dryRun }));
  const context = evaluateGlobalRun(config, paths, opts, location, collectSummary);
  const reportEvidence = { newIncidents: collectSummary.incidentsCreated };

  const rollback = await tryGlobalRollback(context);
  if (rollback) return { ...rollback, ...reportEvidence };

  const work = readGlobalWork(context, collectSummary);
  if (!opts.force && work.noWork) return { ...finishWithoutGlobalWork(context), ...reportEvidence };

  const proposed = await proposeGlobalChanges(context, work);
  const { proposal } = proposed;
  if (proposal.bumpLevel === "none" || !(proposal.principleChanges.length || proposal.skillUpdates.length)) {
    return { ...finishWithoutGlobalEdits(context, proposed), ...reportEvidence };
  }

  return { ...await stageAndFinishGlobalEvolution(context, work, proposed), ...reportEvidence };
}

function resolveGlobalRunLocation(config: EvolverConfig, paths: EvolverPaths, opts: EvolveOptions) {
  const dateStr =
    opts.date ?? formatDateInTimezone(new Date(), config.schedule.timezone);
  if (!isValidDateString(dateStr)) throw new Error("Invalid evolution date: " + dateStr);
  const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
  if (!fs.existsSync(packDir)) {
    throw new Error(`Methodology pack repo not found at ${packDir}`);
  }
  if (!opts.dryRun) assertSeparateGlobalPack(config, packDir);
  return { dateStr, packDir };
}

function evaluateGlobalRun(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts: EvolveOptions,
  { dateStr, packDir }: ReturnType<typeof resolveGlobalRunLocation>,
  collectSummary: CollectSummary,
) {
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

  const retroPath = path.join(paths.retrosDir, `${dateStr}-${opts.mode}.md`);

  // Persist scorecard-derived harden suggestions early so every exit path
  // (including no_incidents / rolled_back) keeps them.
  if (!opts.dryRun) {
    persistHardenSuggestions(paths, scorecard);
  }
  return { config, paths, opts, dateStr, packDir, failedSources, evidenceNote, assertCurrentBase, scorecard, retroPath };
}

type GlobalRun = ReturnType<typeof evaluateGlobalRun>;

async function tryGlobalRollback(context: GlobalRun): Promise<EvolveResult | undefined> {
  const { config, paths, opts, scorecard, evidenceNote, packDir, assertCurrentBase, dateStr, retroPath } = context;

  // Step 1: Automatic rollback closed loop takes immediate precedence when
  // eval detects net negative regression (auto mode, real runs only).
  if (
    scorecard.rollbackDecision.shouldRollback &&
    scorecard.rollbackDecision.revertVersion &&
    !evidenceNote &&
    config.publish.mode === "auto" &&
    !opts.dryRun
  ) {
    const preRollbackManifest = fs.existsSync(path.join(packDir, "manifest.json"))
      ? readManifest(packDir)
      : null;
    let syncNote = "";
    const rb = await withPackWriteLockAsync(config, paths, async (sync) => {
      assertCurrentBase();
      const decided = await rollbackRulePackLocked(config, paths, {
        revertTag: scorecard.rollbackDecision.revertVersion,
        reason: scorecard.rollbackDecision.reason,
        autoGitCommitTag: config.schemaVersion === 2 || config.publish.autoGitCommitTag,
        autoGitPush: config.publish.autoGitPush,
        deferPush: true,
        deferTag: config.schemaVersion === 2,
        preferLocalRelease: config.schemaVersion === 2,
        extraDenylist: getGlobalDenylistPatterns(config),
        branch: config.pack.branch,
        remote: config.pack.remoteUrl,
      }, { mockHandler: opts.mockHandler });
      if ("pending" in decided) return undefined;
      const rollback = decided.result;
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
      try {
        assertCompleteSync(sync({ noPull: true, force: true }));
        try { pushAppliedRollback(config, paths, rollback.newTag); }
        catch { syncNote = " Rollback applied locally; ordinary Git push was not confirmed."; }
      }
      catch (err) { syncNote = ` Post-rollback sync failed: ${(err as Error).message}`; }
      return rollback;
    });
    if (!rb) return { action: "no_change", status: "no_change", date: dateStr, scorecard, retroPath,
      warnings: ["Evaluated rollback pending automatic retry"] };
    const push = config.schemaVersion === 2 && config.publish.autoGitPush && !syncNote
      ? await reconcilePublishedPack(config, paths, { push: true, reason: "automatic rollback", mockHandler: opts.mockHandler }) : undefined;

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
      rollbackRedeployed: !syncNote,
      ...(push ? { push } : {}),
      retroPath,
    };
  }
  return undefined;
}

function readGlobalWork(context: GlobalRun, collectSummary: CollectSummary) {
  const { config, paths, opts, dateStr, scorecard } = context;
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
  return { incidents, candidates, recentScorecards, recentRetros, crossProjectSignals, noWork };
}

type GlobalWork = ReturnType<typeof readGlobalWork>;

function finishWithoutGlobalWork(context: GlobalRun): EvolveResult {
  const { opts, retroPath, dateStr, scorecard, evidenceNote, failedSources } = context;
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

async function proposeGlobalChanges(context: GlobalRun, work: GlobalWork) {
  const { config, paths, opts, packDir, dateStr, scorecard, evidenceNote, failedSources } = context;
  const { incidents, candidates, recentScorecards, recentRetros, crossProjectSignals } = work;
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
    paths,
    beforeInvoke: () => assertEvolutionEnabled(config, paths),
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
  const proposal = gated.proposal;
  const gateDetails = {
    ...(gated.gatedDowngrades.length ? { gatedDowngrades: gated.gatedDowngrades } : {}),
    ...(evidenceNote ? { failedSources } : {}),
  };
  if (!opts.dryRun) {
    persistHardenSuggestions(paths, scorecard, proposal);
  }

  return {
    coreMarkdown, manifest, gated, proposal, gateDetails, usedFallback: run.usedFallback, runnerUsed: run.runnerUsed,
  };
}

type GlobalProposal = Awaited<ReturnType<typeof proposeGlobalChanges>>;

function finishWithoutGlobalEdits(context: GlobalRun, proposed: GlobalProposal): EvolveResult {
  const { opts, retroPath, dateStr, scorecard, evidenceNote } = context;
  const { proposal, gateDetails, usedFallback, runnerUsed } = proposed;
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

async function stageAndFinishGlobalEvolution(context: GlobalRun, work: GlobalWork, proposed: GlobalProposal): Promise<EvolveResult> {
  const { config, paths, opts, packDir, dateStr, assertCurrentBase, retroPath, scorecard, evidenceNote } = context;
  const { incidents } = work;
  const { coreMarkdown, manifest, gated, gateDetails } = proposed;
  let { proposal, runnerUsed, usedFallback } = proposed;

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
        }, { paths, mockHandler: opts.mockHandler, beforeInvoke: () => assertEvolutionEnabled(config, paths) });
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
    }), { paths, mockHandler: opts.mockHandler, beforeInvoke: () => assertEvolutionEnabled(config, paths) });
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

    const verified = { proposal, runnerUsed, usedFallback, stagingPack, nextVersion, lint, lintRepairNote, reviewerOutcome, gateDetails };
    if (opts.dryRun || evidenceNote || config.publish.mode === "review") {
      return queueGlobalReview(context, verified, manifest.packVersion);
    }
    return publishGlobalProposal(context, verified, manifest.packVersion);
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

interface VerifiedGlobalProposal {
  proposal: EvolutionProposal;
  runnerUsed: string;
  usedFallback: boolean;
  stagingPack: string;
  nextVersion: string;
  lint: LintResult;
  lintRepairNote: string;
  reviewerOutcome: ReviewerFeedback | null;
  gateDetails: GlobalProposal["gateDetails"];
}

function queueGlobalReview(context: GlobalRun, verified: VerifiedGlobalProposal, baseVersion: string): EvolveResult {
  const { config, paths, opts, packDir, dateStr, assertCurrentBase, retroPath, scorecard, evidenceNote, failedSources } = context;
  const { proposal, runnerUsed, usedFallback, stagingPack, nextVersion, lint, lintRepairNote, reviewerOutcome, gateDetails } = verified;

  let reviewArtifactPath: string | null = null;
  let reviewBranch: string | null = null;
  if (!opts.dryRun) {
    // Must run BEFORE the finally-block removes staging: the artifact
    // snapshots the exact staged tree onto a dedicated review branch.
    const artifact = withPackWriteLock(config, paths, () => {
      assertEvolutionEnabled(config, paths);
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
        baseVersion,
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

async function publishGlobalProposal(context: GlobalRun, verified: VerifiedGlobalProposal, baseVersion: string): Promise<EvolveResult> {
  const { config, paths, opts, packDir, dateStr, assertCurrentBase, retroPath, scorecard } = context;
  const { proposal, runnerUsed, usedFallback, stagingPack, nextVersion, lintRepairNote, reviewerOutcome, gateDetails } = verified;

  // Keep publish, deployment, and compensation serialized against pulls and review applies.
  const published = withPackWriteLock<EvolveResult>(config, paths, (sync) => {
    assertEvolutionEnabled(config, paths);
    assertCurrentBase();
    const commitPublication = config.schemaVersion === 2 || config.publish.autoGitCommitTag;
    if (commitPublication && isGitRepo(packDir)) assertPublishBranch(packDir, config.pack.branch);
    assertCleanPackRepo(packDir);
    const pub = publishStagedPack(packDir, stagingPack, {
      autoGitCommitTag: commitPublication,
      autoGitPush: false,
      deferTag: config.schemaVersion === 2,
      extraDenylist: getGlobalDenylistPatterns(config),
      commitMessage: `chore(pack): evolve ${pubLabel(opts.mode)} v${nextVersion}`,
      branch: config.pack.branch,
      remote: config.pack.remoteUrl,
    });

    try {
      assertCompleteSync(sync({ noPull: true }));
      recordAppliedRuleChange(config, paths, "generation");
    } catch (syncErr) {
      // Never leave a "published but unsynced" dirty state: roll back to the
      // previous stable tag immediately (auto mode).
      let rb;
      try {
        rb = rollbackPack(packDir, {
          revertTag: pub.tag,
          reason: "Post-publish sync failed; automatically rolled back to previous stable release",
          autoGitCommitTag: config.schemaVersion === 2 || config.publish.autoGitCommitTag,
          autoGitPush: config.publish.autoGitPush,
          deferPush: true,
          deferTag: config.schemaVersion === 2,
          preferLocalRelease: config.schemaVersion === 2,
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
      let rollbackPushNote = "";
      try {
        assertCompleteSync(sync({ noPull: true, force: true }));
        try { pushAppliedRollback(config, paths, rb.newTag); }
        catch { rollbackPushNote = " Rollback applied locally; ordinary Git push was not confirmed."; }
      }
      catch (error) { compensationNote = " Restored pack could not be fully synchronized: " + (error as Error).message; }
      writeRetroReport(retroPath, {
        date: dateStr,
        mode: opts.mode,
        action: "rolled_back",
        scorecard,
        proposal,
        lint: pub.lint,
        note: `Published ${pub.tag} but post-publish sync failed (${(syncErr as Error).message}); automatically rolled back to ${rb.restoredFromTag} as ${rb.newTag}.${compensationNote}${rollbackPushNote}`,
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
        rollbackRedeployed: !compensationNote,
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
  if ((published.action !== "published" && !(config.schemaVersion === 2 && published.action === "rolled_back" &&
      published.rollbackRedeployed)) || !config.publish.autoGitPush) return published;
  const push = await reconcilePublishedPack(config, paths, { push: true, reason: "publish", mockHandler: opts.mockHandler });
  return { ...published, newVersion: push.version ?? published.newVersion, push };
}
