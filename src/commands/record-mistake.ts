import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { attributeVersion, loadDeployments, projectExposureDeployments } from "../collect/attribution.js";
import { redactProjectText } from "../collect/collector.js";
import { inferMistakeClass } from "../collect/detectors.js";
import { redactText } from "../collect/redactor.js";
import { getGlobalDenylistPatterns } from "../config.js";
import { updateCandidatesFromRun } from "../evolve/candidates.js";
import { readProjectManifest } from "../pack/project-pack.js";
import { resolveProjectPrivatePaths, resolveProjectRepoPaths, type EvolverPaths } from "../paths.js";
import type { EvolverConfig, RedactedIncident, SourceName } from "../types.js";
import { appendJsonl, readJsonl } from "../utils/fs.js";
import { withFileLockSync } from "../utils/lock.js";
import { formatDateInTimezone } from "../utils/time.js";
import { findRegisteredProject } from "./project.js";

export interface RecordMistakeOptions {
  config: EvolverConfig;
  paths: EvolverPaths;
  summary: string;
  severity?: "normal" | "high";
  suspectedPrincipleId?: string;
  sessionId?: string;
  context?: string;
  /** Origin of the record (e.g. "manual", "claude", "dsh"). Defaults to "manual". */
  source?: string;
  scope?: "global" | "project";
  projectDir?: string;
}

export function recordMistake(opts: RecordMistakeOptions): RedactedIncident {
  const severity = opts.severity ?? "normal";
  if (severity !== "normal" && severity !== "high") {
    throw new Error(`Invalid severity "${String(severity)}": expected "normal" or "high"`);
  }
  const source = opts.source ?? "manual";
  const scope = opts.scope ?? "global";
  if (scope !== "global" && scope !== "project") {
    throw new Error("Invalid record-mistake scope: " + String(scope) + ". Expected global or project.");
  }
  const project = scope === "project" ? findRegisteredProject(opts.config, opts.projectDir) : undefined;
  if (scope === "project" && !project) {
    throw new Error("Project is not registered. Run 'agent-evolver project enable <dir>' first.");
  }
  if (project && !project.enabled) throw new Error("Project evolution is disabled for " + project.name);
  const ledger = project ? resolveProjectPrivatePaths(opts.paths, project.id) : opts.paths;

  const now = new Date();
  // Calendar date in the configured schedule timezone, not UTC: a mistake
  // recorded at 01:00 Asia/Shanghai belongs to the local day, not yesterday.
  const dateStr = formatDateInTimezone(now, opts.config.schedule.timezone);
  const deployments = loadDeployments(ledger.deploymentsFile);
  const manifestFile = project ? resolveProjectRepoPaths(project.rootPath).manifestFile : undefined;
  const exposure = manifestFile && deployments.length === 0 && fs.existsSync(manifestFile)
    ? projectExposureDeployments(deployments, readProjectManifest(manifestFile)) : deployments;
  const effectiveVersion = attributeVersion(now.toISOString(), exposure) ??
    (project ? null : deployments.at(-1)?.version ?? null);

  const redactOpts = {
    homeDir: opts.paths.homeDir,
    denylistPatterns: scope === "global"
      ? getGlobalDenylistPatterns(opts.config)
      : opts.config.redaction.denylistPatterns,
  };

  const redact = (text: string) => project
    ? redactProjectText(text, project.rootPath, {
        ...redactOpts,
        workspaceRoots: opts.config.projects?.registered.map((entry) => entry.rootPath),
      })
    : redactText(text, redactOpts);
  const summary = redact(opts.summary);
  const contextExcerpt = redact(opts.context ?? opts.summary);

  // Explicit session IDs distinguish independent evidence. Without one, retries
  // use the same hash while the persisted row retains its generated session ID.
  const incidentId = crypto
    .createHash("sha256")
    .update(JSON.stringify([dateStr, "manual-record", severity, summary, opts.sessionId ?? null]))
    .digest("hex")
    .slice(0, 16);

  const incidentFile = path.join(ledger.incidentsDir, dateStr + ".jsonl");
  const occurredAt = now.toISOString();

  const sessionId = opts.sessionId ?? `manual-${dateStr}-${crypto.randomBytes(3).toString("hex")}`;

  const incident: RedactedIncident = {
    id: incidentId,
    date: dateStr,
    arcId: sessionId,
    // "manual" (and other free-form origins) are not collector SourceNames;
    // the incident contract keeps the array shape for downstream consumers.
    sources: [source as SourceName],
    sessionIds: [sessionId],
    effectiveVersion,
    signalType: "MANUAL_RECORD",
    severity,
    summary,
    contextExcerpt,
    violatedPrincipleId: opts.suspectedPrincipleId,
    createdAt: occurredAt,
    occurredAt,
    inferredMistakeClass: inferMistakeClass("MANUAL_RECORD", contextExcerpt),
    scope,
    ...(project ? { projectId: project.id, projectRoot: project.rootPath } : {}),
  };

  const save = (): RedactedIncident => {
    const existing = readJsonl<RedactedIncident>(incidentFile).find((inc) => inc.id === incidentId);
    if (!existing) appendJsonl(incidentFile, incident);
    const recorded = existing ?? incident;
    updateCandidatesFromRun(ledger.candidatesFile, [recorded]);
    return recorded;
  };
  return withFileLockSync(ledger.lockFile, save);
}
