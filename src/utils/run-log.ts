import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactText } from "../collect/redactor.js";
import { getGlobalDenylistPatterns } from "../config.js";
import { writeRuntimeMetadata, type EvolverPaths } from "../paths.js";
import type { EvolverConfig, RunLogCommand, RunLogEntry, RunLogStatus, RunTrigger, RuntimeMetadata } from "../types.js";
import { writeFileAtomic } from "./fs.js";
import { withFileLockSync } from "./lock.js";
import { resolveStandaloneNode } from "./standalone-node.mjs";

const TRIGGERS = ["cli", "scheduler", "paseo", "hook"] as const satisfies readonly RunTrigger[];
const STATUSES = ["ok", "warn", "error", "skipped"] as const satisfies readonly RunLogStatus[];
const COMMANDS = ["sync", "collect", "eval", "evolve", "rollback", "subscribe", "scheduler", "project", "review"] as const satisfies readonly RunLogCommand[];

export function resolveRunTrigger(flagValue?: unknown): RunTrigger {
  const trigger = TRIGGERS.find((item) => item === flagValue);
  if (trigger !== undefined) return trigger;
  if (flagValue !== undefined) throw new Error("Invalid --trigger: expected cli|scheduler|paseo|hook");
  return TRIGGERS.find((item) => item === process.env.AGENT_EVOLVER_TRIGGER) ?? "cli";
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

function readLogText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim().length > 0);
}

export const RUNNER_STDERR_TAIL_LIMIT = 2048;

export function appendRunLog(
  paths: EvolverPaths,
  config: EvolverConfig,
  entryInput: Omit<RunLogEntry, "id">,
): RunLogEntry {
  const redaction = { homeDir: paths.homeDir, denylistPatterns: getGlobalDenylistPatterns(config), maxLen: 400 };
  const entry: RunLogEntry = {
    ...entryInput,
    id: crypto.randomBytes(6).toString("hex"),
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
  };
  // Serialize writers so an append cannot get lost during an atomic trim.
  withFileLockSync(path.join(paths.logsDir, "runs.lock"), () => {
    const existing = readLogText(paths.runsLogFile);
    const lines = nonEmptyLines(existing);
    const line = JSON.stringify(entry);
    if (lines.length + 1 > 600) {
      writeFileAtomic(paths.runsLogFile, [...lines.slice(-499), line].join("\n") + "\n");
    } else {
      const separator = existing && !existing.endsWith("\n") ? "\n" : "";
      fs.appendFileSync(paths.runsLogFile, separator + line + "\n", "utf8");
    }
  });
  return entry;
}

function parseEntry(line: string): RunLogEntry | undefined {
  try {
    const value = JSON.parse(line) as Partial<RunLogEntry> | null;
    if (value && typeof value.id === "string" && /^[0-9a-f]{12}$/.test(value.id) &&
        typeof value.startedAt === "string" && typeof value.finishedAt === "string" &&
        typeof value.durationMs === "number" && Number.isFinite(value.durationMs) &&
        typeof value.summary === "string" &&
        COMMANDS.some((item) => value.command === item) &&
        STATUSES.some((item) => value.status === item) &&
        TRIGGERS.some((item) => value.trigger === item)) return value as RunLogEntry;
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
