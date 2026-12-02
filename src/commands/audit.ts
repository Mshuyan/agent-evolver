import fs from "node:fs";
import path from "node:path";
import { collectSessionsAndIncidents, type CollectSummary } from "../collect/collector.js";
import { unquoteJsonString } from "../collect/adapters/shared.js";
import { isVerificationCommand } from "../collect/detectors.js";
import {
  classifyToolCall, classifyUserTurnOrigin, cleanUserText, isHumanUserTurn,
  isInternalEvolverSession, startsWithProtocolEnvelope,
} from "../collect/normalize.js";
import { compileDenylistPattern, containsHostMountPath, replaceKnownPath } from "../collect/redactor.js";
import { getGlobalDenylistPatterns } from "../config.js";
import { loadCandidates } from "../evolve/candidates.js";
import { evaluateVersionEfficacy, loadRecentIncidents, loadRecentRetros, loadRecentScorecards } from "../evolve/eval.js";
import { buildProjectEvolutionPrompt, collectCrossProjectSignals, evaluateProjectEfficacy } from "../evolve/project-evolver.js";
import { buildEvolutionPrompt, MAX_EVOLUTION_PROMPT_CHARS } from "../evolve/prompts.js";
import { buildRunnerCliInvocation } from "../evolve/runners.js";
import { readManifest } from "../pack/manifest.js";
import { extractProjectBlockBody, readProjectManifest, renderProjectCharterMarkdown } from "../pack/project-pack.js";
import { expandTilde, resolveProjectPrivatePaths, resolveProjectRepoPaths, type EvolverPaths } from "../paths.js";
import { checkSchedulerHealth } from "../sync/scheduler.js";
import type { EvolverConfig, RedactedIncident } from "../types.js";
import { findExecutable, planCliInvocation } from "../utils/proc.js";
import { addDaysToDateString, formatDateInTimezone, isValidDateString } from "../utils/time.js";
import type { DoctorCheck } from "./doctor.js";

const CHECKS = [
  "canonical-tool-payloads", "human-turn-purity", "self-session-isolation", "redaction-hygiene",
  "arc-bounds", "excerpt-cleanliness", "prompt-budget-and-transport", "runner-and-scheduler-preflight",
] as const;
type CheckName = typeof CHECKS[number];

export interface AuditViolation {
  check: CheckName;
  location: string;
  reason: string;
}

export interface AuditOptions {
  since?: string;
  date?: string;
}

function quotedPayload(value: string): boolean {
  if (!(value.startsWith('"') && value.endsWith('"'))) return false;
  return value !== unquoteJsonString(value);
}

const CORRECTION_PREFIX = "User correction: ";

function auditCollectedData(
  result: CollectSummary,
  config: EvolverConfig,
  paths: EvolverPaths,
  report: (check: CheckName, location: string, reason: string) => void,
): void {
  result.sessions.forEach((session, i) => {
    const location = "session[" + i + "]";
    if (isInternalEvolverSession(session)) report("self-session-isolation", location, "Internal run retained");
    for (const turn of session.turns) {
      const at = location + ".turn[" + turn.index + "]";
      for (const tool of turn.toolCalls) {
        const kind = classifyToolCall(tool, isVerificationCommand);
        if (tool.command && quotedPayload(tool.command)) {
          report("canonical-tool-payloads", at, "Command still has a JSON string envelope");
        }
        if (tool.filePaths?.some((file) => /^"|"$/.test(file))) {
          report("canonical-tool-payloads", at, "File path still has an outer quote");
        }
        if (kind === "bookkeeping" && tool.filePaths?.length) {
          report("canonical-tool-payloads", at, "Bookkeeping tool contributed file paths");
        }
      }
    }
    for (const signal of session.frictionSignals) {
      const turn = session.turns.find((item) => item.index === signal.turnIndex);
      if (signal.type === "USER_CORRECTION") {
        const leading = signal.evidenceExcerpt.split("\n", 1)[0] ?? "";
        const human = turn && isHumanUserTurn(turn) && turn.origin === "human";
        const excerpt = leading.slice(CORRECTION_PREFIX.length).replace(/…$/, "").trimEnd();
        if (!human || !leading.startsWith(CORRECTION_PREFIX) || !excerpt || !cleanUserText(turn).startsWith(excerpt)) {
          report("human-turn-purity", location, "Correction or its leading excerpt lacks human-turn provenance");
        }
      } else if (signal.type === "EDIT_REVERT_THRASHING") {
        const editedFiles = new Set(turn?.toolCalls.flatMap((tool) => {
          const kind = classifyToolCall(tool, isVerificationCommand);
          return !tool.isError && (kind === "code_edit" || kind === "doc_edit") ? tool.filePaths ?? [] : [];
        }));
        if (!signal.filePaths?.length || signal.filePaths.some((file) => !editedFiles.has(file))) {
          report("canonical-tool-payloads", location, "Thrashing evidence lacks a matching successful edit");
        }
      }
    }
  });

  result.arcs.forEach((arc, i) => {
    if (arc.sessions.length > 12) report("arc-bounds", "arc[" + i + "]", "Arc exceeds 12 sessions");
  });

  const denylist = getGlobalDenylistPatterns(config).filter(Boolean).map(compileDenylistPattern);
  const checkIncident = (incident: RedactedIncident, location: string, global: boolean) => {
    const excerpt = incident.contextExcerpt;
    if (global) {
      const text = incident.summary + "\n" + excerpt;
      if (containsHostMountPath(text)) report("redaction-hygiene", location, "Host mount path remains");
      if (replaceKnownPath(text, paths.homeDir, "<HOME>") !== text) {
        report("redaction-hygiene", location, "Raw home path remains");
      }
      // Exclude redaction labels from literal/regex checks.
      const unmasked = text.replace(/<(?:REDACTED:[^>]+|HOME|HOST_PATH|WORKSPACE_\d+|EMAIL|IP|INTERNAL_HOST)>/g, "");
      if (denylist.some((pattern) => unmasked.search(pattern) !== -1)) {
        report("redaction-hygiene", location, "Global denylist match remains");
      }
    }
    const leading = excerpt.replace(/^(?:User correction:|Initial goal:)\s*/, "");
    if (startsWithProtocolEnvelope(leading)) {
      report("excerpt-cleanliness", location, "Excerpt starts with a raw protocol envelope");
    }
    if (incident.signalType === "USER_CORRECTION" &&
        (!excerpt.startsWith(CORRECTION_PREFIX) ||
          classifyUserTurnOrigin(leading.split("\n", 1)[0] ?? "") !== "human")) {
      report("human-turn-purity", location, "Redacted correction lacks a human leading excerpt");
    }
  };
  result.incidents.forEach((incident, i) => checkIncident(incident, "global.incident[" + i + "]", true));
  Object.values(result.projectIncidents ?? {}).forEach((incidents, project) =>
    incidents.forEach((incident, i) => checkIncident(incident, "project[" + project + "].incident[" + i + "]", false)));
}

function promptIncidents(
  dir: string,
  fresh: RedactedIncident[],
  days: number,
  date: string,
  timezone: string,
): RedactedIncident[] {
  const first = addDaysToDateString(date, 1 - days);
  return [...new Map([...loadRecentIncidents(dir, days, date, timezone), ...fresh]
    .filter((incident) => incident.date >= first && incident.date <= date)
    .map((incident) => [incident.id, incident])).values()];
}

export async function runPipelineAudit(config: EvolverConfig, paths: EvolverPaths, opts: AuditOptions = {}) {
  const timezone = config.schedule.timezone;
  const date = opts.date ?? formatDateInTimezone(new Date(), timezone);
  if (!isValidDateString(date)) throw new Error("Invalid audit date");
  const result = await collectSessionsAndIncidents(config, paths, {
    since: opts.since, dryRun: true, ignoreWatermarks: true,
  });
  const violations: AuditViolation[] = [];
  const report = (check: CheckName, location: string, reason: string) => {
    violations.push({ check, location, reason });
  };
  auditCollectedData(result, config, paths, report);

  const runner = config.runner.primary;
  const command = buildRunnerCliInvocation(runner, "")?.command;
  const executable = command ? findExecutable(command) : null;
  let prompts = 0;
  let maxPromptChars = 0;
  const checkPrompt = (location: string, build: () => string) => {
    try {
      const prompt = build();
      prompts++;
      maxPromptChars = Math.max(maxPromptChars, prompt.length);
      if (prompt.length > MAX_EVOLUTION_PROMPT_CHARS) {
        report("prompt-budget-and-transport", location, "Prompt exceeds the character budget");
      }
      const invocation = buildRunnerCliInvocation(runner, prompt);
      if (executable && invocation) {
        try {
          planCliInvocation(executable, invocation.args, invocation.windowsPrompt);
        } catch {
          report("prompt-budget-and-transport", location, "Prompt does not fit configured runner transport");
        }
      }
    } catch {
      report("prompt-budget-and-transport", location, "Could not build prompt from installed pack");
    }
  };

  const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
  const enabledProjects = (config.projects?.registered ?? []).filter((project) => project.enabled);
  for (const mode of ["daily", "weekly"] as const) {
    const days = mode === "weekly" ? 7 : 2;
    if (fs.existsSync(path.join(packDir, "manifest.json"))) {
      checkPrompt("global." + mode, () => buildEvolutionPrompt({
        mode, date, coreMarkdown: fs.readFileSync(path.join(packDir, "CORE.md"), "utf8"),
        manifest: readManifest(packDir),
        incidents: promptIncidents(paths.incidentsDir, result.incidents, days, date, timezone),
        candidates: loadCandidates(paths.candidatesFile),
        scorecard: evaluateVersionEfficacy({
          config, paths, packDir, date, dryRun: true, collectedArcs: result.arcs,
        }),
        recentScorecards: mode === "weekly" ? loadRecentScorecards(paths.evalsDir, date, days) : [],
        recentRetros: mode === "weekly" ? loadRecentRetros(paths.retrosDir, date, days) : [],
        crossProjectSignals: mode === "weekly" ? collectCrossProjectSignals(config, paths, date) : [],
      }));
    }
    enabledProjects.forEach((project, i) => {
      const { manifestFile, agentsMdFile } = resolveProjectRepoPaths(project.rootPath);
      if (!fs.existsSync(manifestFile)) return;
      const privatePaths = resolveProjectPrivatePaths(paths, project.id);
      checkPrompt("project[" + i + "]." + mode, () => {
        const manifest = readProjectManifest(manifestFile);
        const coreMarkdown = (fs.existsSync(agentsMdFile)
          ? extractProjectBlockBody(fs.readFileSync(agentsMdFile, "utf8")) : "") ||
          renderProjectCharterMarkdown(project.name, manifest.packVersion, []);
        return buildProjectEvolutionPrompt({
          config, paths, project, mode, date, coreMarkdown, manifest,
          incidents: promptIncidents(privatePaths.incidentsDir, result.projectIncidents?.[project.id] ?? [], days, date, timezone),
          candidates: loadCandidates(privatePaths.candidatesFile),
          scorecard: evaluateProjectEfficacy({ config, paths, project, date, dryRun: true, collectedArcs: result.arcs }),
          recentScorecards: mode === "weekly" ? loadRecentScorecards(privatePaths.evalsDir, date, days) : [],
          recentRetros: mode === "weekly" ? loadRecentRetros(privatePaths.retrosDir, date, days) : [],
        });
      });
    });
  }

  const scheduler = checkSchedulerHealth(config, { paths });
  const preflightStatus = (command && !executable) || (scheduler.backend !== "none" && !scheduler.ok)
    ? "warn" : scheduler.backend === "none" ? "info" : "ok";
  const violationCounts = new Map<CheckName, number>();
  for (const item of violations) violationCounts.set(item.check, (violationCounts.get(item.check) ?? 0) + 1);
  const checks: DoctorCheck[] = CHECKS.map((name) => {
    if (name === "runner-and-scheduler-preflight") {
      return {
        name, status: preflightStatus,
        detail: "runner=" + runner.adapter + (command ? executable ? " (found)" : " (not found)" : "") +
          "; scheduler backend=" + scheduler.backend + (scheduler.backend === "none" ? "" : scheduler.ok ? " (healthy)" : " (unhealthy)"),
      };
    }
    const count = violationCounts.get(name) ?? 0;
    return {
      name,
      status: count ? "fail" : name === "prompt-budget-and-transport" && !prompts ? "info" : "ok",
      detail: count + " violation(s)" + (name === "prompt-budget-and-transport"
        ? "; " + prompts + " prompt(s) built" + (command && !executable ? "; transport unavailable" : "") : ""),
    };
  });
  return {
    ok: violations.length === 0,
    summary: {
      sessions: result.sessionsCollected,
      arcs: result.arcsStitched,
      globalIncidents: result.incidentsCreated,
      projectIncidents: Object.values(result.byProject ?? {}).reduce((sum, count) => sum + count, 0),
      prompts, maxPromptChars,
      adapterWarnings: result.warnings?.length ?? 0,
    },
    checks,
    violations,
  };
}
