import path from "node:path";
import { redactText } from "../collect/redactor.js";
import { getGlobalDenylistPatterns } from "../config.js";
import { writeRuntimeMetadata, type EvolverPaths } from "../paths.js";
import type { EvolverConfig, RunLogEntry, RunLogStatus, RunTrigger, RuntimeMetadata } from "../types.js";
import { appendStoredRunLog, nonEmptyLines, readLogText, RUN_LOG_COMMANDS, RUN_TRIGGERS } from "./run-log-storage.js";
import { resolveStandaloneNode } from "./standalone-node.mjs";

const STATUSES = ["ok", "warn", "error", "skipped"] as const satisfies readonly RunLogStatus[];

export function resolveRunTrigger(flagValue?: unknown): RunTrigger {
  const trigger = RUN_TRIGGERS.find((item) => item === flagValue);
  if (trigger !== undefined) return trigger;
  if (flagValue !== undefined) throw new Error("Invalid --trigger: expected cli|scheduler|paseo|hook");
  return RUN_TRIGGERS.find((item) => item === process.env.AGENT_EVOLVER_TRIGGER) ?? "cli";
}

export function recordRuntimeMetadata(
  paths: EvolverPaths,
  opts: { cliEntryPath: string; packageVersion: string },
): RuntimeMetadata {
  const metadata: RuntimeMetadata = {
    schemaVersion: 1,
    cliEntryPath: path.resolve(opts.cliEntryPath),
    nodeExecPath: resolveStandaloneNode(paths.evolverHome),
    platform: process.platform,
    packageVersion: opts.packageVersion,
    updatedAt: new Date().toISOString(),
  };
  writeRuntimeMetadata(paths, metadata);
  return metadata;
}

export const RUNNER_STDERR_TAIL_LIMIT = 2048;

export function appendRunLog(
  paths: EvolverPaths,
  config: EvolverConfig,
  entryInput: Omit<RunLogEntry, "id">,
): RunLogEntry {
  const redaction = { homeDir: paths.homeDir, denylistPatterns: getGlobalDenylistPatterns(config), maxLen: 400 };
  return appendStoredRunLog(paths, {
    ...entryInput,
    summary: redactText(entryInput.summary, redaction),
    ...(entryInput.error ? { error: redactText(entryInput.error, redaction) } : {}),
    ...(entryInput.runnerFailure ? {
      runnerFailure: {
        ...entryInput.runnerFailure,
        // Mask before taking the tail so a boundary cannot split a secret and evade redaction.
        stderrTail: redactText(entryInput.runnerFailure.stderrTail, {
          ...redaction, maxLen: Number.MAX_SAFE_INTEGER, maskUnknownHomes: true,
        }).trimEnd().slice(-RUNNER_STDERR_TAIL_LIMIT).trimStart(),
      },
    } : {}),
  });
}

function parseEntry(line: string): RunLogEntry | undefined {
  try {
    const value = JSON.parse(line) as Partial<RunLogEntry> | null;
    if (value && typeof value.id === "string" && /^[0-9a-f]{12}$/.test(value.id) &&
        typeof value.startedAt === "string" && typeof value.finishedAt === "string" &&
        typeof value.durationMs === "number" && Number.isFinite(value.durationMs) &&
        typeof value.summary === "string" &&
        (RUN_LOG_COMMANDS.some((item) => value.command === item) ||
          (value.command === "unknown" && value.trigger === "scheduler" && value.stage !== undefined)) &&
        STATUSES.some((item) => value.status === item) &&
        RUN_TRIGGERS.some((item) => value.trigger === item)) return value as RunLogEntry;
  } catch {
    // A killed writer or an edited file can leave a malformed line.
  }
  return undefined;
}

export function readRunLogs(
  paths: EvolverPaths,
  opts?: { limit?: number; command?: string; status?: string; trigger?: string; runnerFailure?: boolean },
): { total: number; entries: RunLogEntry[] } {
  const lines = nonEmptyLines(readLogText(paths.runsLogFile));
  const limit = Math.min(200, Math.max(1, opts?.limit ?? 50));
  const entries: RunLogEntry[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parseEntry(lines[i]!);
    if (!entry || (opts?.command !== undefined && entry.command !== opts.command) ||
        (opts?.status !== undefined && entry.status !== opts.status) ||
        (opts?.runnerFailure && typeof entry.runnerFailure?.stderrTail !== "string") ||
        (opts?.trigger !== undefined && entry.trigger !== opts.trigger)) continue;
    if (total < limit) entries.push(entry);
    total++;
  }
  return { total, entries };
}
