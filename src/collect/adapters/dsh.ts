import fs from "node:fs";
import path from "node:path";
import type {
  NormalizedSession,
  NormalizedTurn,
  ToolEvent,
  WatermarkStore,
} from "../../types.js";
import { decompressMultiFrameZstd } from "../../utils/zstd.js";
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

export function collectDshSessions(
  sessionsDir: string,
  watermarks: WatermarkStore,
  opts?: AdapterOptions
): NormalizedSession[] {
  if (!fs.existsSync(sessionsDir)) return [];

  const zstdFiles: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && ent.name.endsWith(".jsonl.zstd")) zstdFiles.push(full);
    }
  };
  walk(sessionsDir, 0);

  const sessions: NormalizedSession[] = [];
  for (const filePath of zstdFiles) {
    const stat = fs.statSync(filePath);
    const wmKey = `dsh:${filePath}`;
    const prevWm = watermarks.entries[wmKey];
    if (
      !opts?.ignoreWatermarks &&
      prevWm &&
      prevWm.mtimeMs === stat.mtimeMs &&
      prevWm.size === stat.size
    ) {
      continue;
    }

    const parsed = parseDshSessionFile(filePath, opts);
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

function parseDshSessionFile(
  filePath: string,
  opts?: AdapterOptions
): NormalizedSession | null {
  const paseoIndex = opts?.paseoIndex;
  let raw: string;
  try {
    raw = decompressMultiFrameZstd(filePath);
  } catch (err) {
    // Surface decode failures instead of silently dropping the session.
    opts?.warnings?.push(
      `dsh: failed to decompress ${filePath}: ${(err as Error).message}`
    );
    return null;
  }

  const agentIdMap = agentIdToSessionIdFromIndex(paseoIndex);
  let sessionId = path.basename(path.dirname(filePath));
  let cwd: string | null = null;
  let model: string | null = null;
  let startedAt = "";
  let endedAt = "";
  const turns: NormalizedTurn[] = [];
  const callById = new Map<string, ToolEvent>();
  const refIds = new Set<string>();

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === "string" ? obj.type : "";
    const ts = obj.time
      ? normalizeTimestamp(obj.time)
      : obj.createdAt
        ? normalizeTimestamp(obj.createdAt)
        : "";
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts;
    if (ts && (!endedAt || ts > endedAt)) endedAt = ts;

    const data = (obj.data as Record<string, unknown> | undefined) ?? {};

    if (type === "session") {
      if (typeof obj.id === "string" && obj.id) sessionId = obj.id;
      if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
    } else if (type === "model/selection") {
      if (typeof data.model === "string") model = data.model;
    } else if (type === "user/message") {
      const text = extractText(data.content);
      for (const r of extractReferencedSessionIds(text, sessionId, agentIdMap)) refIds.add(r);
      if (text) {
        turns.push({
          index: turns.length,
          role: "user",
          timestamp: ts || startedAt || new Date(0).toISOString(),
          text,
          toolCalls: [],
        });
      }
    } else if (type === "assistant/message") {
      const msg = (data.message as Record<string, unknown> | undefined) ?? data;
      const text = extractText(msg.content);
      for (const r of extractReferencedSessionIds(text, sessionId, agentIdMap)) refIds.add(r);
      if (text) {
        turns.push({
          index: turns.length,
          role: "assistant",
          timestamp: ts || startedAt || new Date(0).toISOString(),
          text,
          toolCalls: [],
        });
      }
    } else if (type === "tool/call") {
      const name = typeof data.name === "string" ? data.name : "tool";
      const callId = typeof data.callId === "string" ? data.callId : undefined;
      let parsedArgs: unknown = data.arguments;
      if (typeof data.arguments === "string") {
        try {
          parsedArgs = JSON.parse(data.arguments);
        } catch {
          parsedArgs = {};
        }
      }
      const te: ToolEvent = {
        callId,
        name,
        command: extractCommandFromArgs(parsedArgs),
        filePaths: extractFilePathsFromArgs(parsedArgs),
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
    } else if (type === "tool/result") {
      const msg = (data.message as Record<string, unknown> | undefined) ?? data;
      const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
      const isError = msg.isError === true;
      const preview = extractText(msg.content).slice(0, 300);
      const existing = callId ? callById.get(callId) : undefined;
      if (existing) {
        if (isError) existing.isError = true;
        if (preview) existing.outputPreview = preview;
      } else if (isError) {
        turns.push({
          index: turns.length,
          role: "assistant",
          timestamp: ts || startedAt || new Date(0).toISOString(),
          text: "",
          toolCalls: [
            {
              callId,
              name: "tool_result",
              isError: true,
              outputPreview: preview,
              timestamp: ts || undefined,
            },
          ],
        });
      }
    }
  }

  if (turns.length === 0) return null;
  const paseoMeta = paseoIndex?.get(sessionId);
  const allTools = turns.flatMap((t) => t.toolCalls);
  const skillReads = extractSkillReads(turns);

  const session: NormalizedSession = {
    source: "dsh",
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
