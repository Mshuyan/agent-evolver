import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  NormalizedSession,
  NormalizedTurn,
  ToolEvent,
  WatermarkStore,
} from "../../types.js";
import { extractSkillReads } from "../detectors.js";
import type { AdapterOptions } from "./claude.js";
import {
  agentIdToSessionIdFromIndex,
  collectTouchedFiles,
  extractCommandFromArgs,
  extractFilePathsFromArgs,
  extractReferencedSessionIds,
  normalizeTimestamp,
} from "./shared.js";

export function collectAntigravitySessions(
  brainDir: string,
  watermarks: WatermarkStore,
  opts?: AdapterOptions
): NormalizedSession[] {
  if (!fs.existsSync(brainDir)) return [];

  const sessions: NormalizedSession[] = [];
  for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const convId = ent.name;
    const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
    const transcriptPath = path.join(logsDir, "transcript.jsonl");
    if (!fs.existsSync(transcriptPath)) continue;

    const fullPath = path.join(logsDir, "transcript_full.jsonl");
    const stat = fs.statSync(transcriptPath);
    const fullStat = fs.existsSync(fullPath) ? fs.statSync(fullPath) : null;
    const wmKey = `antigravity:${transcriptPath}`;
    const fullWmKey = `antigravity-full:${fullPath}`;
    const prevWm = watermarks.entries[wmKey];
    const prevFullWm = watermarks.entries[fullWmKey];

    // The expanded transcript can grow independently of the summary file;
    // both mtimes participate in the change detection so late expansions
    // are not missed.
    const mainUnchanged =
      prevWm && prevWm.mtimeMs === stat.mtimeMs && prevWm.size === stat.size;
    const fullUnchanged =
      !fullStat ||
      (prevFullWm &&
        prevFullWm.mtimeMs === fullStat.mtimeMs &&
        prevFullWm.size === fullStat.size);
    if (!opts?.ignoreWatermarks && mainUnchanged && fullUnchanged) {
      continue;
    }

    const parsed = parseAntigravityTranscript(
      convId,
      transcriptPath,
      fullPath,
      opts?.paseoIndex
    );
    if (!parsed) continue;
    if (opts?.sinceMs && Date.parse(parsed.endedAt) < opts.sinceMs) continue;

    sessions.push(parsed);
    if (!opts?.ignoreWatermarks) {
      watermarks.entries[wmKey] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        lastTimestamp: parsed.endedAt,
      };
      if (fullStat) {
        watermarks.entries[fullWmKey] = {
          mtimeMs: fullStat.mtimeMs,
          size: fullStat.size,
        };
      }
    }
  }
  return sessions;
}

/**
 * Stream transcript_full.jsonl line by line (chunked reads, no full-file
 * split into an array) and collect only the wanted step_index rows.
 * Stops early once every wanted step has been found.
 */
function loadFullStepsByIndex(
  fullPath: string,
  wantedIndices: Set<number>
): Map<number, Record<string, unknown>> {
  const out = new Map<number, Record<string, unknown>>();
  if (wantedIndices.size === 0 || !fs.existsSync(fullPath)) return out;

  const considerLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('"step_index"')) return;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof obj.step_index === "number" && wantedIndices.has(obj.step_index)) {
        out.set(obj.step_index, obj);
      }
    } catch {
      // Ignore malformed line
    }
  };

  const fd = fs.openSync(fullPath, "r");
  try {
    const CHUNK = 64 * 1024;
    const buf = Buffer.alloc(CHUNK);
    const decoder = new StringDecoder("utf8");
    let leftover = "";
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, CHUNK, null)) > 0) {
      const text = leftover + decoder.write(buf.subarray(0, bytesRead));
      const lines = text.split("\n");
      leftover = lines.pop() ?? "";
      for (const line of lines) {
        considerLine(line);
        if (out.size === wantedIndices.size) return out;
      }
    }
    considerLine(leftover + decoder.end());
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

/** True when a row carries any token-usage field. */
function hasTokenFields(obj: Record<string, unknown>): boolean {
  return (
    obj.input_tokens !== undefined ||
    obj.output_tokens !== undefined ||
    obj.usage !== undefined ||
    obj.token_usage !== undefined
  );
}

/** Accumulate input/output token counters from a transcript row, if present. */
function addTokenUsage(
  obj: Record<string, unknown>,
  acc: { input: number; output: number; seen: boolean }
): void {
  const usage = (obj.usage ?? obj.token_usage) as Record<string, unknown> | undefined;
  const pick = (...values: unknown[]): number | null => {
    for (const v of values) {
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return null;
  };
  const input = pick(obj.input_tokens, usage?.input_tokens, usage?.prompt_tokens);
  const output = pick(obj.output_tokens, usage?.output_tokens, usage?.completion_tokens);
  if (input !== null) {
    acc.input += input;
    acc.seen = true;
  }
  if (output !== null) {
    acc.output += output;
    acc.seen = true;
  }
}

function parseAntigravityTranscript(
  convId: string,
  transcriptPath: string,
  fullPath: string,
  paseoIndex?: AdapterOptions["paseoIndex"]
): NormalizedSession | null {
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const rows: Array<Record<string, unknown>> = [];
  const truncatedSteps = new Set<number>();
  const agentIdMap = agentIdToSessionIdFromIndex(paseoIndex);

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      rows.push(obj);
      // Any row type may carry truncated fields (USER_INPUT, PLANNER_RESPONSE,
      // GENERIC, ERROR, ...); expand them all from the full transcript.
      if (
        Array.isArray(obj.truncated_fields) &&
        obj.truncated_fields.length > 0 &&
        typeof obj.step_index === "number"
      ) {
        truncatedSteps.add(obj.step_index);
      }
    } catch {
      // Skip malformed line
    }
  }

  const fullMap = loadFullStepsByIndex(fullPath, truncatedSteps);
  const turns: NormalizedTurn[] = [];
  let startedAt = "";
  let endedAt = "";
  let model: string | null = null;
  let inferredCwd: string | null = null;
  const refIds = new Set<string>();
  const tokens = { input: 0, output: 0, seen: false };

  for (const rawRow of rows) {
    const stepIdx = typeof rawRow.step_index === "number" ? rawRow.step_index : -1;
    const fullRow = fullMap.get(stepIdx);
    const obj = fullRow ?? rawRow;
    const type = typeof obj.type === "string" ? obj.type : "";
    const ts = obj.created_at ? normalizeTimestamp(obj.created_at) : "";
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts;
    if (ts && (!endedAt || ts > endedAt)) endedAt = ts;

    if (typeof obj.model === "string" && obj.model) model = obj.model;
    // Token counters may live on the summary row even when the expanded full
    // row replaces it; prefer the full row's usage when it has one.
    addTokenUsage(fullRow && hasTokenFields(fullRow) ? fullRow : rawRow, tokens);

    if (type === "USER_INPUT") {
      const content = typeof obj.content === "string" ? obj.content.trim() : "";
      if (!inferredCwd) {
        const cwdHint = /(?:Working Directory|工作区|workspace)[:\s]+((?:\/|[A-Za-z]:[\\/])[^\s\n]+)/i.exec(
          content
        );
        if (cwdHint?.[1]) inferredCwd = cwdHint[1];
      }
      for (const r of extractReferencedSessionIds(content, convId, agentIdMap)) refIds.add(r);
      if (content) {
        turns.push({
          index: turns.length,
          role: "user",
          timestamp: ts || startedAt || new Date(0).toISOString(),
          text: content,
          toolCalls: [],
        });
      }
    } else if (type === "PLANNER_RESPONSE") {
      const rawCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const toolCalls: ToolEvent[] = [];
      for (const item of rawCalls) {
        if (!item || typeof item !== "object") continue;
        const tc = item as Record<string, unknown>;
        const name = typeof tc.name === "string" ? tc.name : "tool";
        const isErr =
          tc.status === "ERROR" ||
          tc.is_error === true ||
          typeof tc.error === "string";
        toolCalls.push({
          name,
          command: extractCommandFromArgs(tc.args),
          filePaths: extractFilePathsFromArgs(tc.args),
          isError: isErr,
          outputPreview:
            typeof tc.error === "string"
              ? tc.error.slice(0, 300)
              : typeof tc.result === "string"
                ? tc.result.slice(0, 300)
                : undefined,
          timestamp: ts || undefined,
        });
      }
      const text =
        typeof obj.content === "string"
          ? obj.content.trim()
          : typeof obj.response === "string"
            ? obj.response.trim()
            : "";
      const apiError =
        obj.status === "ERROR" && typeof obj.error === "string"
          ? obj.error
          : undefined;
      for (const r of extractReferencedSessionIds(text, convId, agentIdMap)) refIds.add(r);

      if (text || toolCalls.length > 0 || apiError) {
        turns.push({
          index: turns.length,
          role: "assistant",
          timestamp: ts || startedAt || new Date(0).toISOString(),
          text,
          toolCalls,
          apiError,
        });
      }
    } else if (type === "GENERIC" && obj.status === "ERROR") {
      const content = typeof obj.content === "string" ? obj.content.trim() : "";
      if (turns.length > 0 && turns[turns.length - 1]!.role === "assistant") {
        turns[turns.length - 1]!.toolCalls.push({
          name: "step_error",
          isError: true,
          outputPreview: content.slice(0, 300),
          timestamp: ts || undefined,
        });
      }
    }
  }

  if (turns.length === 0) return null;
  const paseoMeta = paseoIndex?.get(convId);
  const allTools = turns.flatMap((t) => t.toolCalls);
  const skillReads = extractSkillReads(turns);

  const session: NormalizedSession = {
    source: "antigravity",
    sessionId: convId,
    cwd: paseoMeta?.cwd ?? inferredCwd ?? null,
    paseoWorkspaceId: paseoMeta?.workspaceId ?? null,
    startedAt: startedAt || turns[0]!.timestamp,
    endedAt: endedAt || turns[turns.length - 1]!.timestamp,
    effectiveVersion: null,
    model,
    turns,
    frictionSignals: [],
    touchedFiles: collectTouchedFiles(allTools),
    referencedSessionIds: [...refIds],
  };
  if (skillReads.length > 0) session.skillReads = skillReads;
  if (tokens.seen) session.tokenUsage = { input: tokens.input, output: tokens.output };
  return session;
}
