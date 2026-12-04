import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import type { RunLogCommand, RunLogEntry, RunTrigger } from "../types.js";
import { writeFileAtomic } from "./fs.js";
import { withFileLockSync } from "./lock.js";

export const RUN_TRIGGERS = ["cli", "scheduler", "paseo", "hook"] as const satisfies readonly RunTrigger[];
export const RUN_LOG_COMMANDS = ["sync", "collect", "eval", "evolve", "rollback", "subscribe", "scheduler", "project", "review"] as const satisfies readonly RunLogCommand[];

export function readLogText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

export function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim().length > 0);
}

/** Serialize every writer against log rotation. Callers supply only pre-sanitized data. */
export function appendStoredRunLog(paths: Pick<EvolverPaths, "logsDir" | "runsLogFile">,
  entryInput: Omit<RunLogEntry, "id">): RunLogEntry {
  const entry = { ...entryInput, id: crypto.randomBytes(6).toString("hex") };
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
