import fs from "node:fs";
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
  isJsonObject,
  normalizeTimestamp,
  parseJsonObject,
} from "./shared.js";

interface OpenCodeSessionRow {
  id: string;
  directory: string | null;
  path: string | null;
  model: string | null;
  time_created: number | string;
  time_updated: number | string;
}

interface OpenCodeMessageRow {
  id: string;
  session_id: string;
  time_created: number | string;
  data: string;
}

interface OpenCodePartRow {
  id: string;
  message_id: string;
  session_id: string;
  data: string;
}

const OVERLAP_MS = 1_000;
const EPOCH_MS_THRESHOLD = 1e12;

/**
 * Composite change signature over the main DB plus its WAL/SHM sidecars.
 * In WAL mode the main file's mtime/size can stay frozen while new data
 * lives in `-wal`; including both sidecars prevents missed collections.
 */
function dbChangeSignature(dbPath: string): { mtimeMs: number; size: number } {
  let mtimeMs = 0;
  let size = 0;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const st = fs.statSync(p);
      mtimeMs = Math.max(mtimeMs, st.mtimeMs);
      size += st.size;
    } catch {
      // Sidecar absent (non-WAL mode or checkpointed) — ignore.
    }
  }
  return { mtimeMs, size };
}

export async function collectOpenCodeSessions(
  dbPath: string,
  watermarks: WatermarkStore,
  opts?: AdapterOptions
): Promise<NormalizedSession[]> {
  if (!fs.existsSync(dbPath)) return [];
  const signature = dbChangeSignature(dbPath);
  // In WAL mode the main file may be empty while data lives in the sidecars.
  if (signature.size === 0) throw new Error("OpenCode database is empty (0 bytes)");

  const wmKey = `opencode:${dbPath}`;
  const prevWm = watermarks.entries[wmKey];
  if (
    !opts?.ignoreWatermarks &&
    prevWm &&
    prevWm.mtimeMs === signature.mtimeMs &&
    prevWm.size === signature.size
  ) {
    return [];
  }

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });

  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    const tableSet = new Set(tables.map((t) => t.name));
    if (!tableSet.has("session") || !tableSet.has("message")) {
      throw new Error("OpenCode database is missing session or message tables");
    }

    const savedWatermarkMs =
      !opts?.ignoreWatermarks && prevWm?.lastTimestamp
        ? Date.parse(prevWm.lastTimestamp)
        : 0;

    // Numeric SQLite timestamps can be seconds or milliseconds. For text
    // timestamps, derive the maximum after normalization (offsets can differ).
    const maximum = db.prepare("SELECT MAX(time_updated) AS value FROM session").get()?.value;
    let maxUpdatedIso = typeof maximum === "number" ? normalizeTimestamp(maximum) : "";
    let cutoffMs = maxUpdatedIso && Date.parse(maxUpdatedIso) >= savedWatermarkMs && savedWatermarkMs > 0
      ? savedWatermarkMs - OVERLAP_MS : 0;
    const sessionColumns = new Set(
      (db.prepare("PRAGMA table_info(session)").all() as Array<{ name: string }>).map(({ name }) => name)
    );
    const optionalColumns = ["path", "model"].map((name) => sessionColumns.has(name) ? name : `NULL AS ${name}`);
    let sessionSql = `SELECT id, directory, ${optionalColumns.join(", ")}, time_created, time_updated FROM session`;
    const sessionParams: number[] = [];
    if (cutoffMs > 0) {
      if (typeof maximum === "number" && maximum <= EPOCH_MS_THRESHOLD) {
        sessionSql += " WHERE time_updated >= ?";
        sessionParams.push(cutoffMs / 1000);
      } else {
        sessionSql += " WHERE time_updated >= ? OR (time_updated <= ? AND time_updated >= ?)";
        sessionParams.push(cutoffMs, EPOCH_MS_THRESHOLD, cutoffMs / 1000);
      }
    }
    sessionSql += " ORDER BY time_updated ASC";
    const sessionRows = db
      .prepare(sessionSql)
      .all(...sessionParams) as unknown as OpenCodeSessionRow[];
    if (typeof maximum !== "number") {
      for (const row of sessionRows) {
        const updated = normalizeTimestamp(row.time_updated);
        if (updated > maxUpdatedIso) maxUpdatedIso = updated;
      }
      if (savedWatermarkMs > 0 && Date.parse(maxUpdatedIso) >= savedWatermarkMs) {
        cutoffMs = savedWatermarkMs - OVERLAP_MS;
      }
    }

    const hasPartTable = tableSet.has("part");
    // Older schemas may lack part.time_created; fall back to insertion order.
    let partOrderBy = "rowid";
    if (hasPartTable) {
      const partCols = db.prepare("PRAGMA table_info(part)").all() as Array<{ name: string }>;
      if (partCols.some((c) => c.name === "time_created")) {
        partOrderBy = "time_created";
      }
    }
    const msgStmt = db.prepare(
      "SELECT id, session_id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC"
    );
    const partStmt = hasPartTable
      ? db.prepare(
          `SELECT id, message_id, session_id, data FROM part WHERE session_id = ? ORDER BY ${partOrderBy} ASC`
        )
      : null;

    const sessions: NormalizedSession[] = [];
    const agentIdMap = agentIdToSessionIdFromIndex(opts?.paseoIndex);

    for (const s of sessionRows) {
      const endedAt = normalizeTimestamp(s.time_updated);
      const startedAt = normalizeTimestamp(s.time_created);
      const endedMs = Date.parse(endedAt);
      if (cutoffMs && endedMs < cutoffMs) continue;
      if (opts?.sinceMs && endedMs < opts.sinceMs) continue;

      const messages = msgStmt.all(s.id) as unknown as OpenCodeMessageRow[];
      const parts = partStmt ? (partStmt.all(s.id) as unknown as OpenCodePartRow[]) : [];
      const partsByMsg = new Map<string, Array<Record<string, unknown>>>();
      for (const p of parts) {
        const parsed = parseJsonObject(p.data);
        if (!parsed) continue;
        const arr = partsByMsg.get(p.message_id) ?? [];
        arr.push(parsed);
        partsByMsg.set(p.message_id, arr);
      }

      const turns: NormalizedTurn[] = [];
      const refIds = new Set<string>();
      let inputTokens = 0;
      let outputTokens = 0;
      let sawUsage = false;

      for (const m of messages) {
        const msgData = parseJsonObject(m.data);
        if (!msgData) continue;
        const role: "user" | "assistant" =
          msgData.role === "user" ? "user" : "assistant";
        const ts = normalizeTimestamp(m.time_created);
        const msgParts = partsByMsg.get(m.id) ?? [];
        const textChunks: string[] = [];
        const toolCalls: ToolEvent[] = [];

        const tokens = msgData.tokens ?? msgData.usage;
        if (isJsonObject(tokens)) {
          const input = tokens.input ?? tokens.input_tokens;
          const output = tokens.output ?? tokens.output_tokens;
          if (typeof input === "number" && Number.isFinite(input)) {
            inputTokens += input;
            sawUsage = true;
          }
          if (typeof output === "number" && Number.isFinite(output)) {
            outputTokens += output;
            sawUsage = true;
          }
        }

        if (typeof msgData.content === "string") {
          textChunks.push(msgData.content);
        } else if (Array.isArray(msgData.content)) {
          textChunks.push(extractText(msgData.content));
        }

        for (const p of msgParts) {
          if (p.type === "text" && typeof p.text === "string") {
            textChunks.push(p.text);
          } else if (p.type === "tool" || typeof p.tool === "string") {
            const state = isJsonObject(p.state) ? p.state : {};
            const input = state.input ?? p.input;
            const status = typeof state.status === "string" ? state.status : "";
            const isErr = status === "error" || Boolean(state.error);
            toolCalls.push({
              callId: typeof p.callID === "string" ? p.callID : undefined,
              name: typeof p.tool === "string" ? p.tool : "tool",
              command: extractCommandFromArgs(input),
              filePaths: extractFilePathsFromArgs(input),
              isError: isErr,
              outputPreview:
                typeof state.error === "string"
                  ? state.error.slice(0, 300)
                  : typeof state.output === "string"
                    ? state.output.slice(0, 300)
                    : undefined,
              timestamp: ts,
            });
          }
        }

        const text = textChunks.join("\n").trim();
        for (const r of extractReferencedSessionIds(text, s.id, agentIdMap)) refIds.add(r);
        if (text || toolCalls.length > 0) {
          turns.push({
            index: turns.length,
            role,
            timestamp: ts,
            text,
            toolCalls,
          });
        }
      }

      if (turns.length === 0) continue;
      const paseoMeta = opts?.paseoIndex?.get(s.id);
      const allTools = turns.flatMap((t) => t.toolCalls);
      const skillReads = extractSkillReads(turns);

      const session: NormalizedSession = {
        source: "opencode",
        sessionId: s.id,
        cwd: s.directory ?? s.path ?? paseoMeta?.cwd ?? null,
        paseoWorkspaceId: paseoMeta?.workspaceId ?? null,
        startedAt,
        endedAt,
        effectiveVersion: null,
        model: s.model ?? null,
        turns,
        frictionSignals: [],
        touchedFiles: collectTouchedFiles(allTools),
        referencedSessionIds: [...refIds],
      };
      if (skillReads.length > 0) session.skillReads = skillReads;
      if (sawUsage) session.tokenUsage = { input: inputTokens, output: outputTokens };
      sessions.push(session);
    }

    if (!opts?.ignoreWatermarks) {
      watermarks.entries[wmKey] = {
        mtimeMs: signature.mtimeMs,
        size: signature.size,
        lastTimestamp: maxUpdatedIso || undefined,
      };
    }

    return sessions;
  } finally {
    db.close();
  }
}
