import fs from "node:fs";
import path from "node:path";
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
  extractText,
  normalizeTimestamp,
} from "./shared.js";

export function collectCodexSessions(
  sessionsDir: string,
  watermarks: WatermarkStore,
  opts?: AdapterOptions
): NormalizedSession[] {
  if (!fs.existsSync(sessionsDir)) return [];

  const rolloutFiles: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 5) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) rolloutFiles.push(full);
    }
  };
  walk(sessionsDir, 0);

  const sessions: NormalizedSession[] = [];
  for (const filePath of rolloutFiles) {
    const stat = fs.statSync(filePath);
    const wmKey = `codex:${filePath}`;
    const prevWm = watermarks.entries[wmKey];
    if (
      !opts?.ignoreWatermarks &&
      prevWm &&
      prevWm.mtimeMs === stat.mtimeMs &&
      prevWm.size === stat.size
    ) {
      continue;
    }

    const parsed = parseCodexRollout(filePath, opts?.paseoIndex);
    if (!parsed) continue;
    if (opts?.sinceMs && Date.parse(parsed.endedAt) < opts.sinceMs) continue;

    sessions.push(parsed);
    if (!opts?.ignoreWatermarks) {
      watermarks.entries[wmKey] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        lastTimestamp: parsed.endedAt,
      };
    }
  }
  return sessions;
}

function rolloutPayload(record: Record<string, unknown>): Record<string, unknown> {
  return (record.payload as Record<string, unknown> | undefined) ?? record;
}

function rolloutMessage(record: Record<string, unknown>): Pick<NormalizedTurn, "role" | "text"> | undefined {
  const payload = rolloutPayload(record);
  if (record.type === "response_item" && payload.type === "message") {
    if (payload.role === "user" || payload.role === "assistant") {
      return { role: payload.role, text: extractText(payload.content) };
    }
  } else if (record.type === "event_msg" && (payload.type === "user_message" || payload.type === "agent_message")) {
    return {
      role: payload.type === "user_message" ? "user" : "assistant",
      text: extractText(payload.message ?? payload.text),
    };
  }
  return undefined;
}

/** Pair mirrors one-to-one; an unmatched event is still a real message. */
function mirroredEventIndexes(records: Array<Record<string, unknown>>): Set<number> {
  const events = new Map<string, number[]>();
  const responses: Array<{ index: number; key: string }> = [];
  for (const [index, record] of records.entries()) {
    const message = rolloutMessage(record);
    if (!message?.text.trim()) continue;
    const key = JSON.stringify([message.role, message.text.normalize("NFC").trim().replace(/\s+/g, " ")]);
    if (record.type === "event_msg") {
      const matches = events.get(key) ?? [];
      matches.push(index);
      events.set(key, matches);
    } else {
      responses.push({ index, key });
    }
  }
  const mirrored = new Set<number>();
  for (const { index, key } of responses) {
    let closest: number | undefined;
    for (const event of events.get(key) ?? []) {
      if (!mirrored.has(event) && (closest === undefined || Math.abs(event - index) < Math.abs(closest - index))) {
        closest = event;
      }
    }
    if (closest !== undefined) mirrored.add(closest);
  }
  return mirrored;
}

function decodeToolInput(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw; // apply_patch-style input can be raw patch text.
  }
}

function toolOutputFailed(payload: Record<string, unknown>, output: string): boolean {
  const decoded = decodeToolInput(payload.output);
  const envelope = decoded && typeof decoded === "object" ? decoded as Record<string, unknown> : {};
  if (payload.is_error === true || envelope.is_error === true) return true;
  const exitCode = payload.exit_code ?? payload.exitCode ?? envelope.exit_code ?? envelope.exitCode ??
    /(?:exit code|exited with code)[:\s]+(-?\d+)\b/i.exec(output)?.[1];
  if (typeof exitCode === "number" || (typeof exitCode === "string" && /^-?\d+$/.test(exitCode))) {
    return Number(exitCode) !== 0;
  }
  return /^(?:(?:Error|FATAL):(?![ \t]*none[ \t]*\r?$)|Traceback\b|Command failed\b|Permission denied\b|apply_patch verification failed\b)/im.test(output);
}

function parseCodexRollout(
  filePath: string,
  paseoIndex?: AdapterOptions["paseoIndex"]
): NormalizedSession | null {
  const raw = fs.readFileSync(filePath, "utf8");
  const objs: Array<Record<string, unknown>> = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed) as Record<string, unknown> | null;
      if (value && typeof value === "object" && !Array.isArray(value)) objs.push(value);
    } catch {
      // Skip malformed line
    }
  }

  const mirroredEvents = mirroredEventIndexes(objs);

  const agentIdMap = agentIdToSessionIdFromIndex(paseoIndex);
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd: string | null = null;
  let model: string | null = null;
  let startedAt = "";
  let endedAt = "";
  const turns: NormalizedTurn[] = [];
  const callById = new Map<string, ToolEvent>();
  const refIds = new Set<string>();

  for (const [index, obj] of objs.entries()) {
    const ts = obj.timestamp ? normalizeTimestamp(obj.timestamp) : "";
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts;
    if (ts && (!endedAt || ts > endedAt)) endedAt = ts;

    const type = typeof obj.type === "string" ? obj.type : "";
    const payload = rolloutPayload(obj);

    if (type === "session_meta") {
      if (typeof payload.id === "string") sessionId = payload.id;
      if (typeof payload.cwd === "string") cwd = payload.cwd;
      if (typeof payload.model === "string") model = payload.model;
    } else if (type === "turn_context") {
      if (typeof payload.model === "string" && payload.model) model = payload.model;
    } else if (type === "response_item" || type === "event_msg") {
      if (mirroredEvents.has(index)) continue;
      const message = rolloutMessage(obj);
      if (message?.text) {
        for (const r of extractReferencedSessionIds(message.text, sessionId, agentIdMap)) refIds.add(r);
        turns.push({
          ...message,
          index: turns.length,
          timestamp: ts || startedAt || new Date(0).toISOString(),
          toolCalls: [],
        });
      }
      if (type !== "response_item") continue;
      const pType = typeof payload.type === "string" ? payload.type : "";
      if (pType === "function_call" || pType === "custom_tool_call") {
        const callId = typeof payload.call_id === "string" ? payload.call_id : undefined;
        const name = typeof payload.name === "string" ? payload.name : "tool";
        const args = decodeToolInput(payload.input ?? payload.arguments ?? payload.patch);
        const te: ToolEvent = {
          callId,
          name,
          command: extractCommandFromArgs(args, { toolName: name }),
          filePaths: extractFilePathsFromArgs(args, { toolName: name }),
          isError: false,
          timestamp: ts || undefined,
        };
        if (callId) callById.set(callId, te);
        if (turns.length > 0 && turns[turns.length - 1]!.role === "assistant") {
          turns[turns.length - 1]!.toolCalls.push(te);
        } else {
          turns.push({
            index: turns.length,
            role: "assistant",
            timestamp: ts || startedAt || new Date(0).toISOString(),
            text: "",
            toolCalls: [te],
          });
        }
      } else if (pType === "function_call_output" || pType === "custom_tool_call_output") {
        const callId = typeof payload.call_id === "string" ? payload.call_id : undefined;
        const output = typeof payload.output === "string" ? payload.output : extractText(payload.output);
        const existing = callId ? callById.get(callId) : undefined;
        if (existing) {
          if (toolOutputFailed(payload, output)) existing.isError = true;
          if (output) existing.outputPreview = output.slice(0, 300);
        }
      }
    } else if (obj.role === "user" || obj.role === "assistant") {
      const text = extractText(obj.content);
      if (text) {
        turns.push({
          index: turns.length,
          role: obj.role,
          timestamp: ts || startedAt || new Date(0).toISOString(),
          text,
          toolCalls: [],
        });
      }
    }
  }

  if (turns.length === 0) return null;
  const paseoMeta = paseoIndex?.get(sessionId);
  const allTools = turns.flatMap((t) => t.toolCalls);
  const skillReads = extractSkillReads(turns);

  const session: NormalizedSession = {
    source: "codex",
    sessionId,
    cwd: cwd ?? paseoMeta?.cwd ?? null,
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
  return session;
}
