import fs from "node:fs";
import type {
  CandidateItem,
  EvolutionProposal,
  EvolveResult,
  PrincipleMeta,
  PrincipleVerdict,
  CrossProjectSignal,
  RedactedIncident,
} from "../types.js";
import { matchesTargetMistakeClass } from "../collect/detectors.js";
import { writeFileAtomic } from "../utils/fs.js";
import { parseCandidatesYaml, patchCandidatesYaml, stringifyCandidatesYaml } from "../utils/yaml.js";

export function loadCandidates(candidatesFile: string): CandidateItem[] {
  if (!fs.existsSync(candidatesFile)) return [];
  return parseCandidatesYaml(fs.readFileSync(candidatesFile, "utf8"));
}

export function saveCandidates(candidatesFile: string, items: CandidateItem[]): void {
  const content = fs.existsSync(candidatesFile)
    ? patchCandidatesYaml(fs.readFileSync(candidatesFile, "utf8"), items, mistakeClassKey)
    : stringifyCandidatesYaml(items);
  writeFileAtomic(candidatesFile, content);
}

/**
 * Deterministic promotion gate, enforced in code (never bypassable by an LLM
 * proposal): `high` severity requires >= 1 independent session, `normal`
 * severity strictly requires >= 2 independent sessions reproducing the mistake.
 */
export function meetsPromotionSessionThreshold(
  severity: "normal" | "high",
  independentSessionCount: number
): boolean {
  return severity === "high"
    ? independentSessionCount >= 1
    : independentSessionCount >= 2;
}

export function isCandidateEligibleForPromotion(item: CandidateItem): boolean {
  if (item.status === "promoted" || item.status === "rejected") return false;
  const independentSessions = new Set(item.sessionIds).size;
  if (item.severity === "high") {
    return item.occurrences >= 1 && meetsPromotionSessionThreshold("high", independentSessions);
  }
  return item.occurrences >= 2 && meetsPromotionSessionThreshold("normal", independentSessions);
}

type Finding = EvolutionProposal["l0ToL3Findings"][number];
type GatedDowngrades = NonNullable<EvolveResult["gatedDowngrades"]>;

export function mistakeClassKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

export function incidentMatchesClass(incident: RedactedIncident, mistakeClass: string): boolean {
  const key = mistakeClassKey(mistakeClass);
  return Boolean(key) && (mistakeClassKey(incident.signalType) === key ||
    mistakeClassKey(incident.inferredMistakeClass ?? "") === key ||
    mistakeClassKey(incident.summary).includes(key) ||
    matchesTargetMistakeClass(incident.signalType, incident.inferredMistakeClass, mistakeClass));
}

export function linkFindingIncidents(incidents: RedactedIncident[], finding: Finding): RedactedIncident[] {
  const ids = finding.evidenceIncidentIds;
  const explicit = ids !== undefined;
  const selected = explicit ? new Set(Array.isArray(ids) ? ids : []) : null;
  return incidents.filter((incident) =>
    (selected ? selected.has(incident.id) : incidentMatchesClass(incident, finding.mistakeClass)) &&
    (incident.signalType !== "SESSION_REVIEW_SAMPLE" ||
      (explicit && Boolean(finding.recommendedAction) && finding.recommendedAction !== "no_change")));
}

function independentIds(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))];
}

function isFreshEvidence(incident: RedactedIncident, candidate?: CandidateItem): boolean {
  if (!candidate?.evidenceAfter) return true;
  const occurredAt = incident.occurredAt ?? (incident.signalType === "MANUAL_RECORD" ? incident.createdAt : "");
  return Date.parse(occurredAt) > Date.parse(candidate.evidenceAfter);
}

export function gateNewPrinciples(
  proposal: EvolutionProposal,
  incidents: RedactedIncident[],
  candidates: CandidateItem[],
  crossProjectSignals: CrossProjectSignal[],
  now: string,
  opts?: { existingPrinciples?: PrincipleMeta[]; verdicts?: PrincipleVerdict[]; promotionBlockedReason?: string },
): { proposal: EvolutionProposal; candidates: CandidateItem[]; gatedDowngrades: GatedDowngrades } {
  const pool = new Map(candidates.map((candidate) => [mistakeClassKey(candidate.mistakeClass), candidate]));
  const existingIds = new Set(opts?.existingPrinciples?.map((principle) => principle.id) ?? []);
  const promoteIds = new Set(opts?.verdicts?.filter(({ verdict }) => verdict === "promote").map(({ principleId }) => principleId));
  const gatedDowngrades: GatedDowngrades = [];
  const principleChanges = proposal.principleChanges.filter((change) => {
    if (change.action === "promote" &&
        (opts?.promotionBlockedReason || (opts?.verdicts !== undefined && !promoteIds.has(change.id)))) {
      gatedDowngrades.push({
        id: change.id, action: change.action, targetMistakeClass: change.targetMistakeClass,
        reason: opts.promotionBlockedReason ?? "Promotion requires a matching promote verdict in the scorecard",
      });
      return false;
    }
    const createsPrinciple = change.action === "add" ||
      ((change.action === "update" || change.action === "merge") &&
        opts?.existingPrinciples !== undefined && !existingIds.has(change.id));
    if (!createsPrinciple) return true;
    const key = mistakeClassKey(change.targetMistakeClass);
    const previous = pool.get(key);
    const eligibleIncidents = incidents.filter((incident) => isFreshEvidence(incident, previous));
    const findings = proposal.l0ToL3Findings.filter((finding) => mistakeClassKey(finding.mistakeClass) === key);
    const linked = findings.map((finding) => ({ finding, incidents: linkFindingIncidents(eligibleIncidents, finding) }));
    const direct = eligibleIncidents.filter((inc) => inc.signalType !== "SESSION_REVIEW_SAMPLE" && incidentMatchesClass(inc, key));
    // Cross-project summaries do not carry an occurrence time per session;
    // they cannot establish that evidence postdates this candidate's rollback.
    const cross = previous?.evidenceAfter ? [] :
      crossProjectSignals.filter((signal) => mistakeClassKey(signal.targetMistakeClass) === key);
    const evidence = [...direct, ...linked.flatMap((entry) => entry.incidents)];
    const sessionIds = independentIds([
      ...(previous?.sessionIds ?? []), ...evidence.flatMap((inc) => inc.sessionIds),
      ...cross.flatMap((signal) => signal.sessionIds ?? []),
    ]);
    const hasSessions = (ids: string[]) => independentIds(ids).length > 0;
    const severity = (previous?.severity === "high" && hasSessions(previous.sessionIds)) ||
      evidence.some((inc) => inc.severity === "high" && hasSessions(inc.sessionIds)) ||
      linked.some((entry) => entry.finding.severity === "high" && entry.incidents.some((inc) => hasSessions(inc.sessionIds))) ||
      cross.some((signal) => signal.severity === "high" && hasSessions(signal.sessionIds ?? []))
      ? "high" : "normal";
    if (meetsPromotionSessionThreshold(severity, sessionIds.length)) return true;
    const reason = `${severity} evidence has ${sessionIds.length} independent session(s), requires ${severity === "high" ? 1 : 2}`;
    gatedDowngrades.push({ id: change.id, action: change.action, targetMistakeClass: change.targetMistakeClass, reason });
    if (key) pool.set(key, {
      mistakeClass: previous?.mistakeClass ?? change.targetMistakeClass,
      severity, sessionIds, occurrences: sessionIds.length,
      firstSeen: previous?.firstSeen ?? now, lastSeen: now,
      status: "observing", proposedDomain: previous?.proposedDomain ?? change.domain,
      summary: previous?.summary ?? change.title, l3RootCause: previous?.l3RootCause,
      ...(previous?.evidenceAfter ? { evidenceAfter: previous.evidenceAfter } : {}),
    });
    return false;
  });
  if (!gatedDowngrades.length) return { proposal, candidates, gatedDowngrades };
  const notes = gatedDowngrades.map((item) => `${item.id} (${item.targetMistakeClass}): ${item.reason}`).join("\n");
  return {
    proposal: {
      ...proposal, principleChanges,
      bumpLevel: principleChanges.length || proposal.skillUpdates.length ? proposal.bumpLevel : "none",
      selfCritiquePass: { ...proposal.selfCritiquePass, notes: [proposal.selfCritiquePass.notes, "Principle changes blocked by the evidence or scorecard gate:", notes].filter(Boolean).join("\n") },
    },
    candidates: [...pool.values()].sort((a, b) => a.mistakeClass.localeCompare(b.mistakeClass)),
    gatedDowngrades,
  };
}

export function updateCandidatesFromRun(
  candidatesFile: string,
  incidents: RedactedIncident[],
  findings?: EvolutionProposal["l0ToL3Findings"],
  opts?: { persist?: boolean }
): CandidateItem[] {
  const existing = loadCandidates(candidatesFile);
  const byClass = new Map<string, CandidateItem>(
    existing.map((item) => [mistakeClassKey(item.mistakeClass), item])
  );

  if (findings && findings.length > 0) {
    const now = new Date().toISOString();
    for (const f of findings) {
      const classKey = mistakeClassKey(f.mistakeClass);
      if (!classKey) continue;
      const prev = byClass.get(classKey);
      const matchingIncidents = linkFindingIncidents(incidents, f).filter((inc) => isFreshEvidence(inc, prev));
      if (prev?.evidenceAfter && !matchingIncidents.length) continue;
      if (!matchingIncidents.length && incidents.length > 0 &&
          incidents.every((inc) => inc.signalType === "SESSION_REVIEW_SAMPLE")) continue;
      const sessionIds = independentIds([...(prev?.sessionIds ?? []), ...matchingIncidents.flatMap((i) => i.sessionIds)]);
      const severity = (f.severity === "high" && matchingIncidents.some((inc) => independentIds(inc.sessionIds).length)) ||
        prev?.severity === "high" || matchingIncidents.some((inc) => inc.severity === "high" && independentIds(inc.sessionIds).length)
        ? "high" : "normal";
      const occurrences = Math.max(prev?.occurrences ?? 0, sessionIds.length || 1);

      // Deterministic gate: an LLM `promote_principle` recommendation NEVER
      // marks a candidate "promoted" here. "promoted" is only set by the
      // evolver after lint + publish + sync all succeed. Below the independent-
      // session threshold the candidate stays "observing" regardless of the
      // recommendation; at/above it becomes "ready" for the gated pipeline.
      const independentSessions = new Set(sessionIds).size;
      const gatePassed =
        meetsPromotionSessionThreshold(severity, independentSessions) &&
        occurrences >= (severity === "high" ? 1 : 2);
      const nextStatus: CandidateItem["status"] =
        prev?.status === "promoted" || prev?.status === "rejected"
          ? prev.status
          : gatePassed
            ? "ready"
            : "observing";

      byClass.set(classKey, {
        mistakeClass: f.mistakeClass,
        severity,
        occurrences,
        sessionIds,
        firstSeen: prev?.firstSeen ?? now,
        lastSeen: now,
        status: nextStatus,
        proposedDomain: prev?.proposedDomain ?? "diagnosis",
        summary: f.l0Symptom || prev?.summary || f.mistakeClass,
        l3RootCause: f.l3CognitiveRootCause,
        ...(prev?.evidenceAfter ? { evidenceAfter: prev.evidenceAfter } : {}),
      });
    }
  } else {
    for (const inc of incidents) {
      if (inc.signalType === "SESSION_REVIEW_SAMPLE") continue;
      const key = inc.signalType.toLowerCase();
      const prev = byClass.get(mistakeClassKey(key));
      if (!isFreshEvidence(inc, prev)) continue;
      const sessionIds = [
        ...new Set([...(prev?.sessionIds ?? []), ...inc.sessionIds]),
      ];
      const severity =
        inc.severity === "high" || prev?.severity === "high" ? "high" : "normal";
      const occurrences = Math.max(prev?.occurrences ?? 0, sessionIds.length);
      const independentSessions = new Set(sessionIds).size;
      const gatePassed =
        meetsPromotionSessionThreshold(severity, independentSessions) &&
        occurrences >= (severity === "high" ? 1 : 2);
      const status: CandidateItem["status"] =
        prev?.status === "promoted" || prev?.status === "rejected"
          ? prev.status
          : gatePassed
            ? "ready"
            : "observing";

      byClass.set(mistakeClassKey(key), {
        mistakeClass: key,
        severity,
        occurrences,
        sessionIds,
        firstSeen: prev?.firstSeen ?? inc.createdAt,
        lastSeen: prev && prev.lastSeen > inc.createdAt ? prev.lastSeen : inc.createdAt,
        status,
        proposedDomain: prev?.proposedDomain ?? "diagnosis",
        summary: prev?.summary ?? inc.summary,
        l3RootCause: prev?.l3RootCause,
        ...(prev?.evidenceAfter ? { evidenceAfter: prev.evidenceAfter } : {}),
      });
    }
  }

  const updated = [...byClass.values()].sort((a, b) =>
    a.mistakeClass.localeCompare(b.mistakeClass)
  );
  if (opts?.persist !== false) saveCandidates(candidatesFile, updated);
  return updated;
}

export function markCandidatesPromoted(
  candidatesFile: string,
  mistakeClasses: string[]
): void {
  if (mistakeClasses.length === 0 || !fs.existsSync(candidatesFile)) return;
  const target = new Set(mistakeClasses.map(mistakeClassKey));
  const items = loadCandidates(candidatesFile).map((item) =>
    target.has(mistakeClassKey(item.mistakeClass))
      ? { ...item, status: "promoted" as const }
      : item
  );
  saveCandidates(candidatesFile, items);
}

/**
 * Return rolled-back principles to the incubator candidate pool after an
 * automatic rollback, recording the negative rollback reason and date so the
 * next evolution cycles can re-analyze the failure instead of re-promoting the
 * same prose rule blindly.
 *
 * Pure function: returns the updated, sorted candidate list; the caller
 * persists it via {@link saveCandidates}. Returned items are reset to
 * "observing" so they must re-accumulate evidence before any new promotion.
 */
export function returnPrinciplesToIncubator(
  items: CandidateItem[],
  principleIds: string[],
  reason: string,
  dateStr: string,
  existingPrinciples?: PrincipleMeta[],
  rolledBackAt = dateStr,
): CandidateItem[] {
  if (principleIds.length === 0) return items;
  const metaById = new Map((existingPrinciples ?? []).map((p) => [p.id, p]));
  const byClass = new Map<string, CandidateItem>(
    items.map((item) => [mistakeClassKey(item.mistakeClass), item])
  );

  for (const pid of principleIds) {
    const meta = metaById.get(pid);
    const mistakeClass = (meta?.targetMistakeClass ?? pid).toLowerCase();
    const key = mistakeClassKey(mistakeClass);
    const rollbackNote = `[auto-rollback ${dateStr}] ${reason} (principle ${pid}${meta ? `: ${meta.title}` : ""})`;
    const prev = byClass.get(key);
    if (prev) {
      const combined = `${rollbackNote}; ${prev.summary}`.trim();
      byClass.set(key, {
        ...prev,
        status: "observing",
        sessionIds: [],
        occurrences: 0,
        severity: "normal",
        evidenceAfter: rolledBackAt,
        lastSeen: dateStr,
        summary: combined.length > 600 ? `${combined.slice(0, 600)}…` : combined,
        l3RootCause: prev.l3RootCause ?? reason,
      });
    } else {
      byClass.set(key, {
        mistakeClass,
        severity: "normal",
        occurrences: 0,
        sessionIds: [],
        evidenceAfter: rolledBackAt,
        firstSeen: dateStr,
        lastSeen: dateStr,
        status: "observing",
        proposedDomain: meta?.domain ?? "diagnosis",
        summary: rollbackNote,
        l3RootCause: reason,
      });
    }
  }

  return [...byClass.values()].sort((a, b) =>
    a.mistakeClass.localeCompare(b.mistakeClass)
  );
}
