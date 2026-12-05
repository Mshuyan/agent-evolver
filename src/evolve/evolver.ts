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
  EvolutionScope, LintResult, ProjectEvolutionEntry, ReviewerFeedback,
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
import {
  isInvalidRunnerOutput,
  runLintRepair,
  runReviewerGate,
  runReviewerRepair,
  runWithOptionalFallback,
} from "./runners.js";
import { assertCleanPackRepo, assertCompleteSync, assertSeparateGlobalPack, pubLabel, stageGlobalProposal, writeRetroReport } from "./global/artifacts.js";
import {
  advanceLastSuccessfulDailyAt,
  collectionCutoffMs,
  lastSuccessfulDailyFinishFromRunLog,
  loadIncidentsInWindow,
  resolveDailyReviewWindow,
  usesRecordedTimeWindow,
  toReviewWindowSummary,
} from "./evolve-state.js";
import { collectCrossProjectSignals, ProjectEvolutionFailure, runProjectEvolve, type ProjectEvolveResult } from "./project-evolver.js";
import {
  blockingIssuesKey,
  isReviewerSystemFailure,
  MAX_REVIEWER_REPAIR_ROUNDS,
  mergeHardenSuggestions,
  persistHardenSuggestions,
  promotedMistakeClasses,
  shouldAdvanceDailyWatermark,
} from "./shared.js";

export { applyGlobalReview, inspectGlobalPack } from "./global/review.js";
export { listGlobalReviews } from "../pack/publish.js";

export interface EvolveOptions {
  mode: "daily" | "weekly";
  dryRun?: boolean;
  date?: string;
  explicitDate?: boolean;
  since?: string;
  force?: boolean;
  mockHandler?: (prompt: string) => string;
  skipCollect?: boolean;
  preCollectedSummary?: CollectSummary;
  collectedAtMs?: number;
  crossProjectSignals?: CrossProjectSignal[];
  ruleRefreshDone?: boolean;
  /** Scoped execution cannot activate or push global changes after a unit fails. */
  deferAutomaticPublication?: boolean;
  propagateInvocationFailure?: boolean;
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
  /** Activation failed and compensation was attempted, distinct from a planned rollback. */
  publicationFailed?: boolean;
}

export type ScopedEvolveOptions = EvolveOptions & {
  scope?: EvolutionScope;
  projectDir?: string;
  onProjectResult?: (project: ScopedEvolveResult["projects"][number]) => void;
  onUnitResult?: (unit: ScopedEvolveUnit) => void;
};

type ScopedUnitFailure = ProjectEvolutionFailure["category"] | "invalid_runner_output" | "lint_rejected" | "reviewer_rejected" | "publication_failed";

export type ScopedEvolveUnit = ({ unit: "project"; projectId: string; projectName: string } | { unit: "global" }) &
  ({ status: "completed"; action: EvolveAction } | { status: "failed"; failure: ScopedUnitFailure });

export interface ScopedEvolveResult {
  scope: EvolutionScope;
  global?: EvolveResult;
  projects: Array<{ projectId: string; projectName: string; rootPath: string; result: ProjectEvolveResult }>;
  warnings?: string[];
  push?: EvolveResult["push"];
  units: ScopedEvolveUnit[];
  status: "ok" | "partial_failure" | "failed";
  ok: boolean;
}

function unitState(action: EvolveAction): { status: "completed"; action: EvolveAction } | { status: "failed"; failure: ScopedUnitFailure } {
  return action === "lint_rejected" || action === "reviewer_rejected"
    ? { status: "failed", failure: action } : { status: "completed", action };
}

function failedReconciliation(result: NonNullable<EvolveResult["push"]>): boolean {
  return result.status === "failed" || result.status === "diverged-unrelated";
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
  if (opts.mode !== "daily" && opts.mode !== "weekly") throw new Error("Invalid evolution mode: " + opts.mode);
  const today = formatDateInTimezone(new Date(), config.schedule.timezone);
  const date = opts.date ?? today;
  if (!isValidDateString(date)) throw new Error("Invalid evolution date: " + date);
  let targets = (config.projects?.registered ?? []).filter((entry) => entry.enabled);
  if (opts.projectDir !== undefined) {
    const entry = findRegisteredProject(config, opts.projectDir);
    if (!entry) throw new Error("Project is not registered: " + opts.projectDir + ". Run 'agent-evolver project enable <dir>' first.");
    if (!entry.enabled) throw new Error("Project evolution is disabled for " + entry.name);
    targets = [entry];
  }
  if (scope !== "project") resolveGlobalRunLocation(config, paths, { ...opts, date });
  const run = () => runScopedUnits(config, paths, opts, scope, targets, date);
  // A scope that includes global state acquires its evolution lock before starting units.
  return opts.dryRun || scope === "project" ? run() : withGlobalEvolutionLock(paths, run);
}

async function runScopedUnits(config: EvolverConfig, paths: EvolverPaths, opts: ScopedEvolveOptions,
  scope: EvolutionScope, targets: ProjectEvolutionEntry[], date: string): Promise<ScopedEvolveResult> {
  assertEvolutionEnabled(config, paths);
  // This lock/config check protects shared pack state. Do not hold it across independent model calls.
  if (!opts.dryRun && scope !== "project") withPackWriteLock(config, paths, () => undefined);
  const refresh = config.schemaVersion === 2 && !opts.dryRun
    ? await refreshRulesBeforeEvolution(config, paths, { ...opts, date }, true) : [];
  const preCollectedSummary = opts.preCollectedSummary ?? (opts.skipCollect ? EMPTY_COLLECT_SUMMARY :
    await collectSessionsAndIncidents(config, paths, { since: opts.since, dryRun: opts.dryRun }));
  const collectedAtMs = opts.collectedAtMs ?? collectionCutoffMs(preCollectedSummary.incidents);
  const explicitDate = opts.explicitDate ?? Boolean(opts.date);
  const unitOptions = { ...opts, date, explicitDate, preCollectedSummary, collectedAtMs, propagateInvocationFailure: true };
  const units: ScopedEvolveUnit[] = [];
  const recordUnit = (unit: ScopedEvolveUnit) => { units.push(unit); opts.onUnitResult?.(unit); };
  const publicationDeferred = () => Boolean(opts.deferAutomaticPublication || preCollectedSummary.failedSources.length ||
    units.some((unit) => unit.status === "failed"));
  const projects: ScopedEvolveResult["projects"] = [];
  for (const target of scope === "global" ? [] : targets) {
    const unit = { unit: "project" as const, projectId: target.id, projectName: target.name };
    let result: ProjectEvolveResult;
    try {
      result = await runProjectEvolve(config, paths, target, { ...unitOptions, deferAutomaticPublication: publicationDeferred() });
    } catch (error) {
      const failure = error instanceof ProjectEvolutionFailure ? error.category :
        isInvalidRunnerOutput(error) ? "invalid_runner_output" : undefined;
      if (!failure) throw error;
      recordUnit({ ...unit, status: "failed", failure });
      continue;
    }
    const completed = { projectId: target.id, projectName: target.name, rootPath: target.rootPath, result };
    projects.push(completed);
    recordUnit({ ...unit, ...unitState(result.action) });
    opts.onProjectResult?.(completed);
  }
  const deferAutomaticPublication = publicationDeferred();
  let global: EvolveResult | undefined;
  if (scope !== "project") {
    try {
      const globalOptions = { ...unitOptions, deferAutomaticPublication, ruleRefreshDone: config.schemaVersion === 2 };
      global = opts.dryRun ? await runEvolveInner(config, paths, globalOptions) : await runEvolveLocked(config, paths, globalOptions);
    } catch (error) {
      if (!isInvalidRunnerOutput(error)) throw error;
      recordUnit({ unit: "global", status: "failed", failure: "invalid_runner_output" });
    }
    if (global) {
      recordUnit(global.publicationFailed || global.rollbackRedeployed === false
        ? { unit: "global", status: "failed", failure: "publication_failed" }
        : { unit: "global", ...unitState(global.action) });
      if (refresh.length) global = { ...global, warnings: [...refresh, ...(global.warnings ?? [])] };
    }
  }
  let push: EvolveResult["push"];
  if (scope === "project" && !deferAutomaticPublication && config.schemaVersion === 2 && !opts.dryRun && config.syncModel?.push.enabled &&
      readAppliedRuleChange(paths) && !readPendingRuleConflicts(paths).rollback) {
    push = await reconcilePublishedPack(config, paths, { push: true, reason: "post-project evolution", mockHandler: opts.mockHandler });
  }
  const publication = push ?? global?.push;
  const publicationFailed = publication && (failedReconciliation(publication) || (!publication.pushed &&
    (config.schemaVersion === 2 ? Boolean(readAppliedRuleChange(paths)) :
      publication.reason !== "no-remote" && publication.warnings.length > 0)));
  const failed = units.some((unit) => unit.status === "failed") || publicationFailed;
  const status = failed ? units.some((unit) => unit.status === "completed") ? "partial_failure" : "failed" : "ok";
  const warnings = [...(global ? [] : refresh), ...(push?.warnings ?? [])];
  return {
    scope, projects, units, status, ok: status === "ok", ...(global ? { global } : {}),
    ...(push ? { push } : {}), ...(warnings.length ? { warnings } : {}),
  };
}

async function refreshRulesBeforeEvolution(config: EvolverConfig, paths: EvolverPaths, opts: EvolveOptions, strict = false): Promise<string[]> {
  if (!config.pack.remoteUrl && !readPendingRuleConflicts(paths).connection) return [];
  resolveGlobalRunLocation(config, paths, opts);
  try {
    const synced = await syncWithReconciliation(config, paths, { quiet: true },
      { push: false, reason: "pre-evolve", mockHandler: opts.mockHandler });
    assertCompleteSync(synced);
    if (strict && ((synced.reconcile && failedReconciliation(synced.reconcile)) || synced.reason === "ai-conflict-pending")) {
      throw new Error("Pre-evolution rule refresh did not establish a usable shared baseline");
    }
    return synced.warnings ?? [];
  } catch (error) {
    if (strict) throw error;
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
  return withGlobalEvolutionLock(paths, () => runEvolveLocked(config, paths, opts));
}

async function runEvolveLocked(config: EvolverConfig, paths: EvolverPaths, opts: EvolveOptions): Promise<EvolveResult> {
  assertEvolutionEnabled(config, paths);
  const warnings = opts.ruleRefreshDone ? [] : await refreshRulesBeforeEvolution(config, paths, opts);
  let evolved = await runEvolveInner(config, paths, opts);
  if (!opts.deferAutomaticPublication && !evolved.failedSources?.length && !evolved.publicationFailed &&
      evolved.rollbackRedeployed !== false && unitState(evolved.action).status === "completed" &&
      !evolved.push && config.schemaVersion === 2 && config.syncModel?.push.enabled &&
      readAppliedRuleChange(paths) && !readPendingRuleConflicts(paths).rollback) {
    const push = await reconcilePublishedPack(config, paths, { push: true, reason: "post-evolution", mockHandler: opts.mockHandler });
    evolved = { ...evolved, push };
  }
  return warnings.length ? { ...evolved, warnings: [...warnings, ...(evolved.warnings ?? [])] } : evolved;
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
  const windowEndMs = opts.collectedAtMs ?? collectionCutoffMs(collectSummary.incidents);
  const context = evaluateGlobalRun(config, paths, opts, location, collectSummary, windowEndMs);
  const reportEvidence = {
    newIncidents: collectSummary.incidentsCreated,
    ...(context.reviewWindow ? { reviewWindow: context.reviewWindow } : {}),
  };

  let result: EvolveResult;
  const rollback = await tryGlobalRollback(context);
  if (rollback) {
    result = { ...rollback, ...reportEvidence };
  } else {
    const work = readGlobalWork(context, collectSummary);
    if (!opts.force && work.noWork) {
      result = { ...finishWithoutGlobalWork(context), ...reportEvidence };
    } else {
      const proposed = await proposeGlobalChanges(context, work);
      const { proposal } = proposed;
      if (proposal.bumpLevel === "none" || !(proposal.principleChanges.length || proposal.skillUpdates.length)) {
        result = { ...finishWithoutGlobalEdits(context, proposed), ...reportEvidence };
      } else {
        result = { ...await stageAndFinishGlobalEvolution(context, work, proposed), ...reportEvidence };
      }
    }
  }

  if (shouldAdvanceDailyWatermark({
    mode: opts.mode,
    dryRun: opts.dryRun,
    explicitDate: (opts.explicitDate ?? Boolean(opts.date)) ? context.dateStr : undefined,
    action: result.action,
    publicationFailed: result.publicationFailed,
    rollbackRedeployed: result.rollbackRedeployed,
  })) {
    advanceLastSuccessfulDailyAt(paths.evolveStateFile, paths.lockFile, new Date(windowEndMs).toISOString());
  }
  return result;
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
  windowEndMs: number,
) {
  const failedSources = collectSummary.failedSources;
  const evidenceNote = incompleteEvidenceReason(failedSources);
  const hasExplicitDate = opts.explicitDate ?? Boolean(opts.date);
  const dailyWindow = opts.mode === "daily" && !opts.dryRun
    ? resolveDailyReviewWindow({
        stateFile: paths.evolveStateFile,
        nowMs: windowEndMs,
        timezone: config.schedule.timezone,
        explicitDate: hasExplicitDate ? dateStr : undefined,
        bootstrapFromMs: () => lastSuccessfulDailyFinishFromRunLog(paths.runsLogFile, { unit: "global" }),
      })
    : undefined;
  const reviewWindow = toReviewWindowSummary(dailyWindow);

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
  return {
    config, paths, opts, dateStr, packDir, failedSources, evidenceNote,
    assertCurrentBase, scorecard, retroPath, dailyWindow, reviewWindow,
  };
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
    !opts.deferAutomaticPublication &&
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
  const { config, paths, opts, dateStr, scorecard, dailyWindow } = context;
  const incidents = opts.dryRun
    ? collectSummary.incidents
    : opts.mode === "daily" && usesRecordedTimeWindow(dailyWindow)
      ? loadIncidentsInWindow(paths.incidentsDir, dailyWindow.fromMs, dailyWindow.toMs, config.schedule.timezone)
          .filter((inc) => inc.scope !== "project")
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
  const { opts, retroPath, dateStr, scorecard, evidenceNote, failedSources, reviewWindow } = context;
  if (!opts.dryRun) {
    writeRetroReport(retroPath, {
      date: dateStr,
      mode: opts.mode,
      action: "no_incidents",
      scorecard,
      reviewWindow,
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
  const { config, paths, opts, packDir, dateStr, scorecard, evidenceNote, failedSources, reviewWindow } = context;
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
    reviewWindow,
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
  const { opts, retroPath, dateStr, scorecard, evidenceNote, reviewWindow } = context;
  const { proposal, gateDetails, usedFallback, runnerUsed } = proposed;
  if (!opts.dryRun) {
    writeRetroReport(retroPath, {
      date: dateStr,
      mode: opts.mode,
      action: "no_change",
      scorecard,
      proposal,
      reviewWindow,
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
  const { config, paths, opts, packDir, dateStr, assertCurrentBase, retroPath, scorecard, evidenceNote, failedSources, reviewWindow } = context;
  const { incidents, crossProjectSignals } = work;
  const { coreMarkdown, manifest, gated } = proposed;
  let { proposal, gateDetails, runnerUsed, usedFallback } = proposed;
  let currentCandidates = gated.candidates;

  // Stage pack edits in an isolated temp directory before running lint hard gate
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-stage-"));
  try {
    const stageAndCheckLint = (baseDir: string, candidate: EvolutionProposal) => {
      const stage = (dest: string, item: EvolutionProposal) => {
        const prepare = () => {
          assertCurrentBase();
          return stageGlobalProposal(packDir, dest, dateStr, item);
        };
        return opts.dryRun ? prepare() : withPackWriteLock(config, paths, prepare);
      };
      const initialDir = path.join(baseDir, "initial");
      let version = stage(initialDir, candidate);
      const lintOpts = { extraDenylist: getGlobalDenylistPatterns(config) };
      let currentLint = lintPack(initialDir, lintOpts);
      let currentDir = initialDir;
      let currentProposal = candidate;
      let note = "";
      return { stage, lintOpts, initialDir, version, currentLint, currentDir, currentProposal, note };
    };

    const runLintGate = async (baseDir: string, candidate: EvolutionProposal) => {
      const state = stageAndCheckLint(baseDir, candidate);
      let { version, currentLint, currentDir, currentProposal, note } = state;
      if (!currentLint.ok) {
        const firstIssues = currentLint.issues.filter((issue) => issue.severity === "error").map((issue) => issue.code).join(", ");
        try {
          const repair = await runLintRepair(config.runner, {
            mode: opts.mode, date: dateStr, originalProposal: currentProposal, lintIssues: currentLint.issues, coreMarkdown, manifest,
          }, { paths, mockHandler: opts.mockHandler, beforeInvoke: () => assertEvolutionEnabled(config, paths) });
          const repaired = repair.parsed!;
          const fresh = path.join(baseDir, "repaired");
          version = state.stage(fresh, repaired);
          currentLint = lintPack(fresh, state.lintOpts);
          currentDir = fresh;
          currentProposal = repaired;
          usedFallback ||= repair.usedFallback;
          runnerUsed = repair.runnerUsed;
          note = "Lint repair " + (currentLint.ok ? "passed" : "failed") + " after: " + firstIssues;
        } catch (error) {
          if (opts.propagateInvocationFailure && !isInvalidRunnerOutput(error)) throw error;
          note = "Lint repair could not produce a valid staged proposal after: " + firstIssues;
        }
      }
      return { stagingPack: currentDir, nextVersion: version, lint: currentLint, proposal: currentProposal, lintRepairNote: note };
    };

    let staged = await runLintGate(path.join(stagingRoot, "round-0"), proposal);
    proposal = staged.proposal;
    let { stagingPack, nextVersion, lint, lintRepairNote } = staged;

    if (!lint.ok) {
      if (!opts.dryRun) {
        writeRetroReport(retroPath, {
          date: dateStr,
          mode: opts.mode,
          action: "lint_rejected",
          scorecard,
          proposal,
          lint,
          reviewWindow,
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

    // Independent adversarial reviewer gate with bounded revision rounds.
    const redactOpts = { homeDir: paths.homeDir, denylistPatterns: getGlobalDenylistPatterns(config) };
    let reviewerOutcome: ReviewerFeedback | null = null;
    let prevBlockingKey: string | undefined;
    let stopReasonNote = "";

    for (let reviewRepairRound = 0; ; reviewRepairRound++) {
      reviewerOutcome = await runReviewerGate(config, () => buildReviewerPrompt({
        proposal,
        currentCore: coreMarkdown,
        stagedCore: fs.readFileSync(path.join(stagingPack, "CORE.md"), "utf8"),
        stagedManifest: readManifest(stagingPack),
        scorecard,
        incidents,
        candidates: currentCandidates,
        redactOpts,
      }), { paths, mockHandler: opts.mockHandler, beforeInvoke: () => assertEvolutionEnabled(config, paths),
        propagateInvocationFailure: opts.propagateInvocationFailure });
      if (!reviewerOutcome || reviewerOutcome.approved) break;

      const currentBlockingKey = blockingIssuesKey(reviewerOutcome);
      if (isReviewerSystemFailure(reviewerOutcome)) break;
      if (reviewRepairRound >= MAX_REVIEWER_REPAIR_ROUNDS) break;
      if (prevBlockingKey !== undefined && currentBlockingKey === prevBlockingKey) {
        stopReasonNote = " Repeated identical reviewer blocking issues; stopped revision early.";
        break;
      }
      prevBlockingKey = currentBlockingKey;

      let revisedRaw: EvolutionProposal;
      try {
        const revision = await runReviewerRepair(config.runner, {
          mode: opts.mode,
          date: dateStr,
          scope: "global",
          originalProposal: proposal,
          reviewerFeedback: reviewerOutcome,
          coreMarkdown,
          manifest,
          incidents,
          candidates: currentCandidates,
          redactOpts,
        }, { paths, mockHandler: opts.mockHandler, beforeInvoke: () => assertEvolutionEnabled(config, paths) });
        revisedRaw = revision.parsed ?? parseEvolutionProposal(revision.output);
        usedFallback ||= revision.usedFallback;
        runnerUsed = revision.runnerUsed;
      } catch (error) {
        if (opts.propagateInvocationFailure && !isInvalidRunnerOutput(error)) throw error;
        stopReasonNote = " Reviewer revision could not produce a valid proposal.";
        break;
      }

      // Re-run deterministic promotion gate without re-counting the same incidents in candidates.
      const reGated = gateNewPrinciples(revisedRaw, incidents, currentCandidates, crossProjectSignals, dateStr, {
        existingPrinciples: manifest.principles,
        verdicts: scorecard.verdicts,
        promotionBlockedReason: evidenceNote,
      });
      currentCandidates = reGated.candidates;
      if (!opts.dryRun) {
        withFileLockSync(paths.lockFile, () => saveCandidates(paths.candidatesFile, currentCandidates));
        persistHardenSuggestions(paths, scorecard, reGated.proposal);
      }
      proposal = reGated.proposal;
      gateDetails = {
        ...(reGated.gatedDowngrades.length ? { gatedDowngrades: reGated.gatedDowngrades } : {}),
        ...(evidenceNote ? { failedSources } : {}),
      };

      if (proposal.bumpLevel === "none" || (!proposal.principleChanges.length && !proposal.skillUpdates.length)) {
        return finishWithoutGlobalEdits(context, {
          ...proposed,
          proposal,
          gateDetails,
          runnerUsed,
          usedFallback,
        });
      }

      staged = await runLintGate(path.join(stagingRoot, `review-repair-${reviewRepairRound + 1}`), proposal);
      proposal = staged.proposal;
      stagingPack = staged.stagingPack;
      nextVersion = staged.nextVersion;
      lint = staged.lint;
      lintRepairNote = staged.lintRepairNote;

      if (!lint.ok) {
        if (!opts.dryRun) {
          writeRetroReport(retroPath, {
            date: dateStr,
            mode: opts.mode,
            action: "lint_rejected",
            scorecard,
            proposal,
            lint,
            reviewWindow,
            note: "Revised proposal after reviewer feedback failed deterministic lint hard gate. " + lintRepairNote,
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
    }

    if (reviewerOutcome && !reviewerOutcome.approved) {
      if (!opts.dryRun) {
        writeRetroReport(retroPath, {
          date: dateStr,
          mode: opts.mode,
          action: "reviewer_rejected",
          scorecard,
          proposal,
          lint,
          reviewWindow,
          note: `Independent reviewer rejected v${nextVersion}: ${reviewerOutcome.blockingIssues.join("; ")}. Live pack unchanged.${stopReasonNote}`,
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
    if (opts.dryRun || evidenceNote || opts.deferAutomaticPublication || config.publish.mode === "review") {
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
  const { config, paths, opts, packDir, dateStr, assertCurrentBase, retroPath, scorecard, evidenceNote, failedSources, reviewWindow } = context;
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
      reviewWindow,
      note: `Staged v${nextVersion} passed lint${reviewerOutcome ? " and independent review" : ""}. ${evidenceNote ?? (opts.deferAutomaticPublication ? "Scoped evidence did not permit automatic publication." : 'publish.mode="review" paused auto-publish.')} Review branch: ${reviewBranch ?? "(none — repo has no commits)"}; artifact: ${reviewArtifactPath}. ${lintRepairNote}`,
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
  const { config, paths, opts, packDir, dateStr, assertCurrentBase, retroPath, scorecard, reviewWindow } = context;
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
        publicationFailed: true,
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
      reviewWindow,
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
  if ((published.action !== "published" && !(config.schemaVersion === 2 && !opts.propagateInvocationFailure && published.action === "rolled_back" &&
      published.rollbackRedeployed)) || !config.publish.autoGitPush) return published;
  const push = await reconcilePublishedPack(config, paths, { push: true, reason: "publish", mockHandler: opts.mockHandler });
  return { ...published, newVersion: push.version ?? published.newVersion, push };
}
