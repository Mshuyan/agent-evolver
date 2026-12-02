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
      objs.push(JSON.parse(trimmed) as Record<string, unknown>);
    } catch {
      // Skip malformed line
    }
  }

  // A rollout may carry BOTH response_item messages and event_msg mirrors of
  // the same conversation. Prefer response_item; only fall back to event_msg
  // when no response_item message exists, so turns are never double-counted.
  const hasResponseItemMessage = objs.some((o) => {
    if (o.type !== "response_item") return false;
    const p = o.payload as Record<string, unknown> | undefined;
    return p?.type === "message" && (p.role === "user" || p.role === "assistant");
  });

  const agentIdMap = agentIdToSessionIdFromIndex(paseoIndex);
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd: string | null = null;
  let model: string | null = null;
  let startedAt = "";
  let endedAt = "";
  const turns: NormalizedTurn[] = [];
  const callById = new Map<string, ToolEvent>();
  const refIds = new Set<string>();

  for (const obj of objs) {
    const ts = obj.timestamp ? normalizeTimestamp(obj.timestamp) : "";
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts;
    if (ts && (!endedAt || ts > endedAt)) endedAt = ts;

    const type = typeof obj.type === "string" ? obj.type : "";
    const payload = (obj.payload as Record<string, unknown> | undefined) ?? obj;

    if (type === "session_meta") {
      if (typeof payload.id === "string") sessionId = payload.id;
      if (typeof payload.cwd === "string") cwd = payload.cwd;
      if (typeof payload.model === "string") model = payload.model;
    } else if (type === "turn_context") {
      if (typeof payload.model === "string" && payload.model) model = payload.model;
    } else if (type === "response_item") {
      const pType = typeof payload.type === "string" ? payload.type : "";
      if (pType === "message") {
        const role = payload.role;
        if (role !== "user" && role !== "assistant") continue;
        const text = extractText(payload.content);
        for (const r of extractReferencedSessionIds(text, sessionId, agentIdMap)) refIds.add(r);
        if (text) {
          turns.push({
            index: turns.length,
            role,
            timestamp: ts || startedAt || new Date(0).toISOString(),
            text,
            toolCalls: [],
          });
        }
      } else if (pType === "function_call") {
        const callId = typeof payload.call_id === "string" ? payload.call_id : undefined;
        let args: unknown = payload.arguments;
        if (typeof payload.arguments === "string") {
          try {
            args = JSON.parse(payload.arguments);
          } catch {
            // apply_patch-style arguments are raw patch text, not JSON.
            args = payload.arguments;
          }
        }
        const te: ToolEvent = {
          callId,
          name: typeof payload.name === "string" ? payload.name : "tool",
          command: extractCommandFromArgs(args),
          filePaths: extractFilePathsFromArgs(args),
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
      } else if (pType === "function_call_output") {
        const callId = typeof payload.call_id === "string" ? payload.call_id : undefined;
        const output = typeof payload.output === "string" ? payload.output : extractText(payload.output);
        const isErr = !/(?:exit code|exited with code)[:\s]+0\b/i.test(output) &&
          (/(?:exit code|exited with code)[:\s]+[1-9]\d*/i.test(output) ||
            /^(?:Error|FATAL|Traceback|Command failed|Permission denied):(?![ \t]*none[ \t]*$)/im.test(output));
        const existing = callId ? callById.get(callId) : undefined;
        if (existing) {
          if (isErr) existing.isError = true;
          if (output) existing.outputPreview = output.slice(0, 300);
        }
      }
    } else if (type === "event_msg") {
      // Skip mirror messages when response_item already supplied the turns.
      if (hasResponseItemMessage) continue;
      const pType = typeof payload.type === "string" ? payload.type : "";
      if (pType === "user_message" || pType === "agent_message") {
        const text =
          typeof payload.message === "string"
            ? payload.message
            : typeof payload.text === "string"
              ? payload.text
              : "";
        if (text) {
          for (const r of extractReferencedSessionIds(text, sessionId, agentIdMap)) refIds.add(r);
          turns.push({
            index: turns.length,
            role: pType === "user_message" ? "user" : "assistant",
            timestamp: ts || startedAt || new Date(0).toISOString(),
            text,
            toolCalls: [],
          });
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
