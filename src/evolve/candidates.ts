import fs from "node:fs";
import type {
  CandidateItem,
  EvolutionProposal,
  PrincipleMeta,
  RedactedIncident,
} from "../types.js";
import { writeFileAtomic } from "../utils/fs.js";
import { parseCandidatesYaml, stringifyCandidatesYaml } from "../utils/yaml.js";

export function loadCandidates(candidatesFile: string): CandidateItem[] {
  if (!fs.existsSync(candidatesFile)) return [];
  return parseCandidatesYaml(fs.readFileSync(candidatesFile, "utf8"));
}

export function saveCandidates(candidatesFile: string, items: CandidateItem[]): void {
  writeFileAtomic(candidatesFile, stringifyCandidatesYaml(items));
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

export function updateCandidatesFromRun(
  candidatesFile: string,
  incidents: RedactedIncident[],
  findings?: EvolutionProposal["l0ToL3Findings"]
): CandidateItem[] {
  const existing = loadCandidates(candidatesFile);
  const byClass = new Map<string, CandidateItem>(
    existing.map((item) => [item.mistakeClass, item])
  );

  if (findings && findings.length > 0) {
    const now = new Date().toISOString();
    for (const f of findings) {
      // Evidence must reproduce THIS mistake class: matching on severity alone
      // (or falling back to all incidents) would let unrelated sessions inflate
      // the independent-session count and bypass the normal >= 2 recurrence gate.
      const classKey = f.mistakeClass.toLowerCase();
      const matchingIncidents = incidents.filter(
        (inc) =>
          inc.signalType.toLowerCase() === classKey ||
          (inc.inferredMistakeClass ?? "").toLowerCase() === classKey ||
          inc.summary.toLowerCase().includes(classKey)
      );
      const sessionIds = [
        ...new Set([
          ...(byClass.get(f.mistakeClass)?.sessionIds ?? []),
          ...matchingIncidents.flatMap((i) => i.sessionIds),
        ]),
      ];

      const prev = byClass.get(f.mistakeClass);
      const severity =
        f.severity === "high" || prev?.severity === "high" ? "high" : "normal";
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

      byClass.set(f.mistakeClass, {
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
      });
    }
  } else {
    for (const inc of incidents) {
      const key = inc.signalType.toLowerCase();
      const prev = byClass.get(key);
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

      byClass.set(key, {
        mistakeClass: key,
        severity,
        occurrences,
        sessionIds,
        firstSeen: prev?.firstSeen ?? inc.createdAt,
        lastSeen: inc.createdAt,
        status,
        proposedDomain: prev?.proposedDomain ?? "diagnosis",
        summary: prev?.summary ?? inc.summary,
        l3RootCause: prev?.l3RootCause,
      });
    }
  }

  const updated = [...byClass.values()].sort((a, b) =>
    a.mistakeClass.localeCompare(b.mistakeClass)
  );
  saveCandidates(candidatesFile, updated);
  return updated;
}

export function markCandidatesPromoted(
  candidatesFile: string,
  mistakeClasses: string[]
): void {
  if (mistakeClasses.length === 0 || !fs.existsSync(candidatesFile)) return;
  const target = new Set(mistakeClasses.map((c) => c.toLowerCase()));
  const items = loadCandidates(candidatesFile).map((item) =>
    target.has(item.mistakeClass.toLowerCase())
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
  existingPrinciples?: PrincipleMeta[]
): CandidateItem[] {
  if (principleIds.length === 0) return items;
  const metaById = new Map((existingPrinciples ?? []).map((p) => [p.id, p]));
  const byClass = new Map<string, CandidateItem>(
    items.map((item) => [item.mistakeClass.toLowerCase(), item])
  );

  for (const pid of principleIds) {
    const meta = metaById.get(pid);
    const mistakeClass = (meta?.targetMistakeClass ?? pid).toLowerCase();
    const rollbackNote = `[auto-rollback ${dateStr}] ${reason} (principle ${pid}${meta ? `: ${meta.title}` : ""})`;
    const prev = byClass.get(mistakeClass);
    if (prev) {
      const combined = `${rollbackNote}; ${prev.summary}`.trim();
      byClass.set(mistakeClass, {
        ...prev,
        status: "observing",
        lastSeen: dateStr,
        summary: combined.length > 600 ? `${combined.slice(0, 600)}…` : combined,
        l3RootCause: prev.l3RootCause ?? reason,
      });
    } else {
      byClass.set(mistakeClass, {
        mistakeClass,
        severity: "normal",
        occurrences: 1,
        sessionIds: [],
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
