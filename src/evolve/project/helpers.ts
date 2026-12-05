import fs from "node:fs";
import path from "node:path";
import { redactProjectText } from "../../collect/collector.js";
import { bumpSemver } from "../../pack/manifest.js";
import {
  applyProjectChangesToStaging,
  lintProjectPack,
  listProjectSnapshots,
  PROJECT_PRINCIPLE_ID_RE,
  readProjectManifest,
  stageCurrentProjectPack,
  writeProjectManifest,
} from "../../pack/project-pack.js";
import { resolveProjectPrivatePaths, resolveProjectRepoPaths, type EvolverPaths, type ProjectPrivatePaths } from "../../paths.js";
import type { CandidateItem, CrossProjectSignal, EvolverConfig, EvolutionProposal, ProjectEvolutionEntry, ProjectPackManifest, RedactedIncident, VersionScorecard } from "../../types.js";
import { copyDirAtomic, readJson, writeFileAtomic, writeJsonAtomic } from "../../utils/fs.js";
import { addDaysToDateString, formatDateInTimezone } from "../../utils/time.js";
import { incidentMatchesClass, linkFindingIncidents, loadCandidates, mistakeClassKey as classKey, saveCandidates } from "../candidates.js";
import { loadRecentIncidents, loadRecentRetros, loadRecentScorecards, uniqueIncidents } from "../eval.js";
import { loadIncidentsInWindow, usesRecordedTimeWindow, type DailyReviewWindow } from "../evolve-state.js";

export function optionalManifest(project: ProjectEvolutionEntry): ProjectPackManifest | null {
  const { manifestFile } = resolveProjectRepoPaths(project.rootPath);
  return fs.existsSync(manifestFile) ? readProjectManifest(manifestFile) : null;
}

interface ElevateCandidate {
  mistakeClass: string;
  l3RootCause: string;
  summary: string;
  severity: "normal" | "high";
  recordedAt: string;
  sessionIds?: string[];
  elevateToGlobal?: boolean;
}

function elevateFile(privatePaths: ProjectPrivatePaths): string {
  return path.join(privatePaths.rootDir, "elevates", "findings.json");
}

function loadElevates(privatePaths: ProjectPrivatePaths): ElevateCandidate[] {
  const byClass = new Map<string, ElevateCandidate>();
  for (const file of [path.join(privatePaths.rootDir, "elevate-candidates.json"), elevateFile(privatePaths)]) {
    const items = readJson<ElevateCandidate[]>(file, []);
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (typeof item?.mistakeClass !== "string") continue;
      const key = classKey(item.mistakeClass);
      if (key) byClass.set(key, item);
    }
  }
  return [...byClass.values()];
}

export function persistProjectFindings(
  privatePaths: ProjectPrivatePaths,
  incidents: RedactedIncident[],
  proposal: EvolutionProposal,
  candidates: CandidateItem[],
): void {
  saveCandidates(privatePaths.candidatesFile, candidates);
  const findings = proposal.l0ToL3Findings.filter((finding) => finding.elevateToGlobal === true);
  if (!findings.length) return;
  const items = new Map(loadElevates(privatePaths).map((item) => [classKey(item.mistakeClass), item]));
  for (const finding of findings) {
    const key = classKey(finding.mistakeClass);
    if (!key) continue;
    const previous = items.get(key);
    const candidate = candidates.find((item) => classKey(item.mistakeClass) === key);
    const evidence = linkFindingIncidents(incidents, finding);
    const sessionIds = [...new Set([...(previous?.sessionIds ?? []), ...(candidate?.sessionIds ?? []),
      ...evidence.flatMap((incident) => incident.sessionIds)])];
    items.set(key, {
      mistakeClass: key,
      l3RootCause: finding.l3CognitiveRootCause,
      summary: finding.l0Symptom,
      severity: candidate?.severity === "high" || (previous?.severity === "high" && previous.sessionIds?.length) ? "high" : "normal",
      recordedAt: new Date().toISOString(),
      sessionIds,
      elevateToGlobal: true,
    });
  }
  writeJsonAtomic(elevateFile(privatePaths), Array.from(items.values()));
}

export function readProjectWork(
  project: ProjectEvolutionEntry,
  privatePaths: ProjectPrivatePaths,
  { mode }: { mode: "daily" | "weekly" },
  date: string,
  timezone: string,
  previewIncidents: RedactedIncident[],
  scorecard: VersionScorecard,
  dailyWindow?: DailyReviewWindow,
) {
  const lookback = mode === "weekly" ? 7 : 2;
  const from = addDaysToDateString(date, -(lookback - 1));
  const useWatermark = mode === "daily" && usesRecordedTimeWindow(dailyWindow);
  const loaded = useWatermark
    ? loadIncidentsInWindow(privatePaths.incidentsDir, dailyWindow.fromMs, dailyWindow.toMs, timezone)
    : loadRecentIncidents(privatePaths.incidentsDir, lookback, date, timezone);
  const previewFiltered = useWatermark
    ? previewIncidents.filter((inc) => {
        const ts = Date.parse(inc.createdAt || inc.occurredAt || `${inc.date}T12:00:00.000Z`);
        return Number.isFinite(ts) && ts > dailyWindow.fromMs && ts <= dailyWindow.toMs;
      })
    : previewIncidents;
  const incidents = uniqueIncidents([...loaded, ...previewFiltered]).filter((incident) =>
    (useWatermark || (incident.date >= from && incident.date <= date)) &&
    (!incident.projectId || incident.projectId === project.id) && incident.scope !== "global"
  );
  const candidates = loadCandidates(privatePaths.candidatesFile);
  const recentScorecards = mode === "weekly" ?
    loadRecentScorecards(privatePaths.evalsDir, date, 7) : [];
  const recentRetros = mode === "weekly" ? loadRecentRetros(privatePaths.retrosDir, date, 7) : [];
  const pending = scorecard.verdicts.some((verdict) => ["promote", "demote", "harden"].includes(verdict.verdict));
  const noWork = incidents.length === 0 && !candidates.some((c) => c.status === "ready") &&
    (mode === "daily" || (!pending && candidates.length === 0 && recentScorecards.length === 0 && recentRetros.length === 0));
  return { incidents, candidates, recentScorecards, recentRetros, noWork };
}

interface ProjectStageContext {
  stagingRoot: string;
  assertCurrentBase: () => void;
  manifest: ProjectPackManifest | null;
  currentManifest: ProjectPackManifest;
  project: ProjectEvolutionEntry;
  privatePaths: ProjectPrivatePaths;
  core: string;
  dryRun?: boolean;
  evidenceNote: string | undefined;
  scorecard: VersionScorecard;
  lintOptions: Parameters<typeof lintProjectPack>[1];
}

export function stageProjectProposal(
  context: ProjectStageContext,
  attempt: string,
  proposal: EvolutionProposal,
) {
  const { stagingRoot, assertCurrentBase, manifest, currentManifest, project, privatePaths, core,
    dryRun, evidenceNote, scorecard, lintOptions } = context;
  const attemptRoot = path.join(stagingRoot, attempt);
  assertCurrentBase();
  const stagingPack = path.join(attemptRoot, "pack");
  // stageCurrentProjectPack seeds a missing live manifest. A preview or
  // pending review is not authorization to create one.
  const stagedCurrent = manifest ? stageCurrentProjectPack(project, stagingPack) : structuredClone(currentManifest);
  if (!manifest) writeFileAtomic(path.join(stagingPack, "CORE.md"), core);
  writeProjectManifest(path.join(stagingPack, "manifest.json"), stagedCurrent);
  const snapshots = listProjectSnapshots(privatePaths);
  const baseline = !dryRun && !evidenceNote && project.publishMode === "auto" && snapshots.length === 0
    ? path.join(attemptRoot, "baseline") : undefined;
  if (baseline) copyDirAtomic(stagingPack, baseline);
  let nextVersion = bumpSemver(stagedCurrent.packVersion, proposal.bumpLevel === "minor" ? "minor" : "patch");
  while (snapshots.includes("v" + nextVersion)) nextVersion = bumpSemver(nextVersion, "patch");

  // Validate operations that disappear from the final staged manifest (e.g.
  // a malformed removal), in addition to linting the resulting pack.
  const invalidChanges = proposal.principleChanges.filter((change) =>
    !PROJECT_PRINCIPLE_ID_RE.test(change.id) ||
    change.replacesIds?.some((id) => !PROJECT_PRINCIPLE_ID_RE.test(id)) ||
    (change.action === "demote" && (!change.demoteToSkill?.trim() || !change.demotedGuidance?.trim())) ||
    (change.action === "promote" && !scorecard.verdicts.some((v) => v.principleId === change.id && v.verdict === "promote")));
  const blockedSkills = !project.syncSkills &&
    (proposal.skillUpdates.length > 0 || proposal.principleChanges.some((change) => change.action === "demote"));
  const summary = proposal.changelogBullets[0] ?? proposal.analysisSummary;
  if (invalidChanges.length || blockedSkills) {
    const lint = lintProjectPack(stagingPack, lintOptions);
    lint.issues.push(...invalidChanges.map((change) => ({
      severity: "error" as const, code: "INVALID_PROJECT_CHANGE", file: "proposal",
      message: "Invalid project principle operation: " + change.action + " " + change.id,
    })));
    if (blockedSkills) lint.issues.push({
      severity: "error", code: "PROJECT_SKILL_SYNC_DISABLED", file: "proposal",
      message: "Publishing these changes would require project Skill syncing",
    });
    lint.ok = false;
    return { stagingPack, stagedCurrent, stagedManifest: stagedCurrent, nextVersion, baseline, lint, summary };
  }
  const stagedManifest = applyProjectChangesToStaging(
    stagingPack, proposal.principleChanges, proposal.skillUpdates, nextVersion, { changelogSummary: summary }
  );
  const lint = lintProjectPack(stagingPack, lintOptions);
  return { stagingPack, stagedCurrent, stagedManifest, nextVersion, baseline, lint, summary };
}

function addSessions(map: Map<string, Set<string>>, key: string, ids: string[]): void {
  const sessions = map.get(key) ?? new Set<string>();
  for (const id of ids) sessions.add(id);
  map.set(key, sessions);
}

export function collectCrossProjectSignals(
  config: EvolverConfig,
  paths: EvolverPaths,
  date = formatDateInTimezone(new Date(), config.schedule.timezone),
): CrossProjectSignal[] {
  const projects = (config.projects?.registered ?? []).filter((project) => project.enabled);
  const signals = new Map<string, {
    projects: Map<string, string>;
    domains: Map<string, Set<string>>;
    titles: Set<string>;
    summaries: Set<string>;
    sessionIds: Set<string>;
    explicitElevation: boolean;
    high: boolean;
  }>();
  for (const project of projects) {
    const opts = {
      homeDir: paths.homeDir,
      workspaceRoots: projects.map((entry) => entry.rootPath),
      denylistPatterns: config.redaction.denylistPatterns,
      maxLen: 250,
    };
    const clean = (value: unknown) => typeof value === "string"
      ? redactProjectText(value, project.rootPath, opts).replace(/\s+/g, " ").trim() : "";
    const privatePaths = resolveProjectPrivatePaths(paths, project.id);
    const candidates = loadCandidates(privatePaths.candidatesFile);
    const projectIncidents = loadRecentIncidents(privatePaths.incidentsDir, 7, date, config.schedule.timezone)
      .filter((inc) => inc.signalType !== "SESSION_REVIEW_SAMPLE");
    const add = (mistakeClass: string, domain: string, title: string, summary: string, elevate?: ElevateCandidate) => {
      const target = classKey(clean(mistakeClass));
      if (!target) return;
      const signal = signals.get(target) ?? {
        projects: new Map<string, string>(), domains: new Map<string, Set<string>>(),
        titles: new Set<string>(), summaries: new Set<string>(),
        sessionIds: new Set<string>(), explicitElevation: false, high: false,
      };
      signal.projects.set(project.id, project.name);
      signal.explicitElevation ||= elevate !== undefined;
      const key = classKey(mistakeClass);
      const evidence = [
        ...candidates.filter((candidate) => classKey(candidate.mistakeClass) === key),
        ...projectIncidents.filter((incident) => incidentMatchesClass(incident, key)),
        ...(elevate ? [elevate] : []),
      ];
      for (const item of evidence) {
        const ids = (item.sessionIds ?? []).filter((id) => typeof id === "string" && id.trim());
        for (const id of ids) signal.sessionIds.add(id);
        if (ids.length && item.severity === "high") signal.high = true;
      }
      if (domain) addSessions(signal.domains, domain, [project.id]);
      if (title) signal.titles.add(title);
      if (summary) signal.summaries.add(summary);
      signals.set(target, signal);
    };
    let manifest: ProjectPackManifest | null = null;
    try {
      manifest = optionalManifest(project);
    } catch {
      // A broken or absent manifest must not suppress private evidence.
    }
    for (const principle of manifest?.principles ?? []) {
      if (PROJECT_PRINCIPLE_ID_RE.test(principle.id) && (principle.status === "active" || principle.status === "probation")) {
        add(principle.targetMistakeClass, clean(principle.domain), clean(principle.title), "");
      }
    }
    for (const item of loadElevates(privatePaths)) {
      if (item.elevateToGlobal === false) continue;
      add(item.mistakeClass, "", "", [clean(item.summary), clean(item.l3RootCause)].filter(Boolean).join(" — "), item);
    }
  }
  const threshold = config.projects?.crossProjectPromoteMinProjects ?? 2;
  return [...signals].filter(([, signal]) => signal.explicitElevation || signal.projects.size >= threshold)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([targetMistakeClass, signal]) => {
      const entries = [...signal.projects].sort(([a], [b]) => a.localeCompare(b));
      const domain = [...signal.domains].sort(([a, pa], [b, pb]) => pb.size - pa.size || a.localeCompare(b))[0]?.[0] ?? "diagnosis";
      return {
        targetMistakeClass, domain,
        projectIds: entries.map(([id]) => id),
        projectNames: entries.map(([, name]) => name),
        ...(signal.explicitElevation ? { explicitElevation: true } : {}),
        sessionIds: [...signal.sessionIds].sort(),
        severity: signal.high ? "high" : "normal",
        principleTitles: [...signal.titles].sort(),
        summary: [...signal.summaries].sort().join(" / ") || "Repeated mistake class across " + entries.length + " projects",
      };
    });
}
