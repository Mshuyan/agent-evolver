import fs from "node:fs";
import path from "node:path";
import type {
  NormalizedSession,
  NormalizedTurn,
  ToolEvent,
  WatermarkStore,
} from "../../types.js";
import { extractSkillReads } from "../detectors.js";
import {
  agentIdToSessionIdFromIndex,
  collectTouchedFiles,
  extractCommandFromArgs,
  extractFilePathsFromArgs,
  extractReferencedSessionIds,
  extractText,
  normalizeTimestamp,
  type PaseoAgentIndexEntry,
} from "./shared.js";

export interface AdapterOptions {
  sinceMs?: number;
  ignoreWatermarks?: boolean;
  paseoIndex?: Map<string, PaseoAgentIndexEntry>;
  /** Sink for non-fatal adapter warnings (e.g. undecodable session files). */
  warnings?: string[];
}

export function collectClaudeSessions(
  projectsDir: string,
  watermarks: WatermarkStore,
  opts?: AdapterOptions
): NormalizedSession[] {
  if (!fs.existsSync(projectsDir)) return [];

  const jsonlFiles: Array<{ filePath: string; isSubagent: boolean }> = [];
  const walk = (dir: string, depth: number, inSubagents: boolean) => {
    if (depth > 3) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1, inSubagents || ent.name === "subagents");
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        jsonlFiles.push({ filePath: full, isSubagent: inSubagents });
      }
    }
  };
  walk(projectsDir, 0, false);

  const sessions: NormalizedSession[] = [];
  for (const { filePath, isSubagent } of jsonlFiles) {
    const stat = fs.statSync(filePath);
    const wmKey = `claude:${filePath}`;
    const prevWm = watermarks.entries[wmKey];
    if (
      !opts?.ignoreWatermarks &&
      prevWm &&
      prevWm.mtimeMs === stat.mtimeMs &&
      prevWm.size === stat.size
    ) {
      continue;
    }

    const parsed = parseClaudeJsonlFile(filePath, opts?.paseoIndex, isSubagent);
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

function parseClaudeJsonlFile(
  filePath: string,
  paseoIndex?: AdapterOptions["paseoIndex"],
  isSubagent = false
): NormalizedSession | null {
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split("\n");
  const agentIdMap = agentIdToSessionIdFromIndex(paseoIndex);

  const fileStem = path.basename(filePath, ".jsonl");
  let sessionId = fileStem;
  let recordedSessionId: string | undefined;
  let cwd: string | null = null;
  let model: string | null = null;
  let gitBranch: string | null = null;
  let startedAt = "";
  let endedAt = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let sawUsage = false;
  const turns: NormalizedTurn[] = [];
  const toolUseById = new Map<string, ToolEvent>();
  const refIds = new Set<string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    if (typeof obj.sessionId === "string" && obj.sessionId) {
      recordedSessionId = obj.sessionId;
      if (!isSubagent) sessionId = recordedSessionId;
    }
    if (typeof obj.cwd === "string" && obj.cwd && !cwd) {
      cwd = obj.cwd;
    }
    if (typeof obj.gitBranch === "string" && obj.gitBranch) {
      gitBranch = obj.gitBranch;
    }
    const ts = obj.timestamp ? normalizeTimestamp(obj.timestamp) : "";
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts;
    if (ts && (!endedAt || ts > endedAt)) endedAt = ts;

    if (obj.type !== "user" && obj.type !== "assistant") continue;
    const msg = (obj.message as Record<string, unknown> | undefined) ?? {};
    if (typeof msg.model === "string" && msg.model) model = msg.model;

    const usage = msg.usage as Record<string, unknown> | undefined;
    if (usage) {
      const input = usage.input_tokens;
      const output = usage.output_tokens;
      if (typeof input === "number" && Number.isFinite(input)) {
        inputTokens += input;
        sawUsage = true;
      }
      if (typeof output === "number" && Number.isFinite(output)) {
        outputTokens += output;
        sawUsage = true;
      }
    }

    const role: "user" | "assistant" = obj.type === "assistant" ? "assistant" : "user";
    const content = msg.content;
    const toolCalls: ToolEvent[] = [];
    const textParts: string[] = [];

    if (typeof content === "string") {
      textParts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") {
          textParts.push(b.text);
        } else if (b.type === "tool_use" && typeof b.name === "string") {
          const id = typeof b.id === "string" ? b.id : undefined;
          const te: ToolEvent = {
            callId: id,
            name: b.name,
            command: extractCommandFromArgs(b.input),
            filePaths: extractFilePathsFromArgs(b.input),
            isError: false,
            timestamp: ts || undefined,
          };
          toolCalls.push(te);
          if (id) toolUseById.set(id, te);
        } else if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
          const target = toolUseById.get(b.tool_use_id);
          const isErr = b.is_error === true;
          const outText = extractText(b.content).slice(0, 300);
          if (target) {
            if (isErr) target.isError = true;
            if (outText) target.outputPreview = outText;
          } else if (isErr) {
            toolCalls.push({
              callId: b.tool_use_id,
              name: "tool_result",
              isError: true,
              outputPreview: outText,
              timestamp: ts || undefined,
            });
          }
        }
      }
    }

    const text = textParts.join("\n").trim();
    const apiError =
      typeof obj.apiError === "string"
        ? obj.apiError
        : obj.isApiErrorMessage === true
          ? text || "Claude API error"
          : undefined;

    for (const r of extractReferencedSessionIds(text, sessionId, agentIdMap)) {
      refIds.add(r);
    }

    if (text || toolCalls.length > 0 || apiError) {
      turns.push({
        index: turns.length,
        role,
        origin: role === "user" && (obj.isMeta === true || typeof obj.sourceToolUseID === "string")
          ? (/^Base directory for this skill:/i.test(text) ? "skill" : "system")
          : undefined,
        timestamp: ts || startedAt || new Date(0).toISOString(),
        text,
        toolCalls,
        apiError,
      });
    }
  }

  if (turns.length === 0) return null;
  // Isolate nested subagent transcripts so they can never collide with (or
  // overwrite) the parent session's identity during stitching/dedup.
  if (isSubagent) {
    if (recordedSessionId && recordedSessionId !== fileStem) {
      refIds.add(recordedSessionId);
      sessionId = `subagent:${recordedSessionId}:${fileStem}`;
    } else {
      sessionId = `subagent:${fileStem}`;
    }
  }
  const paseoMeta = paseoIndex?.get(sessionId) ?? (recordedSessionId ? paseoIndex?.get(recordedSessionId) : undefined);
  const allTools = turns.flatMap((t) => t.toolCalls);
  const skillReads = extractSkillReads(turns);

  const session: NormalizedSession = {
    source: "claude",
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
  if (gitBranch) session.gitBranch = gitBranch;
  if (sawUsage) session.tokenUsage = { input: inputTokens, output: outputTokens };
  return session;
}
