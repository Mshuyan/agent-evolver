import type { EvolutionProposal, HardenSuggestion, ReviewerFeedback, VersionScorecard } from "../types.js";
import { readJson, writeJsonAtomic } from "../utils/fs.js";
import { mistakeClassKey } from "./candidates.js";

export const MAX_REVIEWER_REPAIR_ROUNDS = 2;

const SYSTEM_REVIEWER_FAILURES = new Set([
  "Reviewer invocation failed",
  "Reviewer response validation failed",
]);

export function isReviewerSystemFailure(outcome: ReviewerFeedback): boolean {
  return outcome.blockingIssues.length === 1 && SYSTEM_REVIEWER_FAILURES.has(outcome.blockingIssues[0] ?? "");
}

export function blockingIssuesKey(outcome: ReviewerFeedback): string {
  return JSON.stringify(
    outcome.blockingIssues.map((issue) => issue.trim().toLowerCase()).filter(Boolean).sort(),
  );
}

const DAILY_WATERMARK_SUCCESS_ACTIONS = new Set([
  "published",
  "review_pending",
  "no_change",
  "no_incidents",
  "rolled_back",
]);

export function isDailyWatermarkSuccessAction(action: unknown): boolean {
  return typeof action === "string" && DAILY_WATERMARK_SUCCESS_ACTIONS.has(action);
}

export function shouldAdvanceDailyWatermark(opts: {
  mode: "daily" | "weekly";
  dryRun?: boolean;
  explicitDate?: string;
  action: string;
  publicationFailed?: boolean;
  rollbackRedeployed?: boolean;
}): boolean {
  return (
    opts.mode === "daily" &&
    !opts.dryRun &&
    !opts.explicitDate &&
    !opts.publicationFailed &&
    opts.rollbackRedeployed !== false &&
    DAILY_WATERMARK_SUCCESS_ACTIONS.has(opts.action)
  );
}

type HardenScope = "global" | "project";

function hardenKey(suggestion: HardenSuggestion, scope: HardenScope): string {
  const { targetMistakeClass, mechanism } = suggestion;
  const relatedPrincipleId = suggestion.relatedPrincipleId ?? "";
  // Persisted queues have distinct historical identity rules.
  if (scope === "project") return [mistakeClassKey(targetMistakeClass), mechanism, relatedPrincipleId].join("|");
  return `${targetMistakeClass.toLowerCase()}|${mechanism}|${relatedPrincipleId.toLowerCase()}`;
}

function proposalSuggestions(proposal: EvolutionProposal | undefined, scope: HardenScope): HardenSuggestion[] {
  return (proposal?.hardenSuggestions ?? []).map((s) => {
    const id = `harden-prop-${s.targetMistakeClass}-${s.mechanism}`;
    if (scope === "project") return { ...s, id, createdAt: new Date().toISOString() };
    return {
      id,
      title: s.title,
      targetMistakeClass: s.targetMistakeClass,
      mechanism: s.mechanism,
      description: s.description,
      relatedPrincipleId: s.relatedPrincipleId,
      createdAt: new Date().toISOString(),
    };
  });
}

function storeUnique(
  queue: Map<string, HardenSuggestion>,
  suggestions: HardenSuggestion[],
  scope: HardenScope,
  validate: boolean,
): void {
  for (const suggestion of suggestions) {
    if (validate && (!suggestion || typeof suggestion !== "object" || typeof suggestion.targetMistakeClass !== "string")) continue;
    const key = hardenKey(suggestion, scope);
    if (!queue.has(key)) queue.set(key, suggestion);
  }
}

/** Dedup-merge scorecard and proposal hardening suggestions (scorecard first). */
export function mergeHardenSuggestions(scorecard: VersionScorecard, proposal?: EvolutionProposal): HardenSuggestion[] {
  const queue = new Map<string, HardenSuggestion>();
  storeUnique(queue, scorecard.hardenSuggestions ?? [], "global", false);
  storeUnique(queue, proposalSuggestions(proposal, "global"), "global", false);
  return [...queue.values()];
}

/** Existing entries win over newly generated suggestions. Never called during dryRun. */
export function persistHardenSuggestions(
  paths: { hardenSuggestionsFile: string },
  scorecard: VersionScorecard,
  proposal?: EvolutionProposal,
  scope: HardenScope = "global",
): void {
  // A project with no additions historically does not create or rewrite its queue.
  const projectAdditions = scope === "project"
    ? [...(scorecard.hardenSuggestions ?? []), ...proposalSuggestions(proposal, scope)]
    : undefined;
  if (projectAdditions?.length === 0) return;

  const existing = readJson<HardenSuggestion[]>(paths.hardenSuggestionsFile, []);
  const queue = new Map<string, HardenSuggestion>();
  storeUnique(queue, Array.isArray(existing) ? existing : [], scope, true);
  storeUnique(queue, projectAdditions ?? mergeHardenSuggestions(scorecard, proposal), scope, scope === "project");
  writeJsonAtomic(paths.hardenSuggestionsFile, [...queue.values()]);
}

export function promotedMistakeClasses(proposal: EvolutionProposal, scope: HardenScope = "global"): string[] {
  const actions = scope === "project" ? ["add", "promote"] : ["add", "update", "merge", "promote"];
  return proposal.principleChanges
    .filter((change) => actions.includes(change.action))
    .map((change) => change.targetMistakeClass);
}
