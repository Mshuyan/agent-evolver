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
  normalizeTimestamp,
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
  if (signature.size === 0) return [];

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
      return [];
    }

    const lastWatermarkMs =
      !opts?.ignoreWatermarks && prevWm?.lastTimestamp
        ? Date.parse(prevWm.lastTimestamp)
        : 0;

    // Push the incremental cutoff down into SQL. Detect the storage unit of
    // time_updated (epoch seconds vs milliseconds) from the newest row so
    // the comparison stays correct; the JS-side guard below remains the
    // authoritative filter regardless.
    const sessionColumns = new Set(
      (db.prepare("PRAGMA table_info(session)").all() as Array<{ name: string }>).map(({ name }) => name)
    );
    const optionalColumns = ["path", "model"].map((name) => sessionColumns.has(name) ? name : `NULL AS ${name}`);
    let sessionSql = `SELECT id, directory, ${optionalColumns.join(", ")}, time_created, time_updated FROM session`;
    const sessionParams: number[] = [];
    if (lastWatermarkMs > 0) {
      const sample = db
        .prepare("SELECT time_updated FROM session ORDER BY time_updated DESC LIMIT 1")
        .get() as { time_updated?: unknown } | undefined;
      const newest = sample?.time_updated;
      if (typeof newest === "number" && Number.isFinite(newest)) {
        const threshold = newest > 1e12 ? lastWatermarkMs : Math.floor(lastWatermarkMs / 1000);
        sessionSql += " WHERE time_updated > ?";
        sessionParams.push(threshold);
      }
      // String-typed timestamps: keep the full scan; JS filter handles them.
    }
    sessionSql += " ORDER BY time_updated ASC";
    const sessionRows = db
      .prepare(sessionSql)
      .all(...sessionParams) as unknown as OpenCodeSessionRow[];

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

    let maxUpdatedIso = prevWm?.lastTimestamp ?? "";

    for (const s of sessionRows) {
      const endedAt = normalizeTimestamp(s.time_updated);
      const startedAt = normalizeTimestamp(s.time_created);
      if (endedAt > maxUpdatedIso) maxUpdatedIso = endedAt;

      const endedMs = Date.parse(endedAt);
      if (lastWatermarkMs && endedMs <= lastWatermarkMs) continue;
      if (opts?.sinceMs && endedMs < opts.sinceMs) continue;

      const messages = msgStmt.all(s.id) as unknown as OpenCodeMessageRow[];
      const parts = partStmt ? (partStmt.all(s.id) as unknown as OpenCodePartRow[]) : [];
      const partsByMsg = new Map<string, Array<Record<string, unknown>>>();
      for (const p of parts) {
        try {
          const parsed = JSON.parse(p.data) as Record<string, unknown>;
          const arr = partsByMsg.get(p.message_id) ?? [];
          arr.push(parsed);
          partsByMsg.set(p.message_id, arr);
        } catch {
          // Ignore malformed part
        }
      }

      const turns: NormalizedTurn[] = [];
      const refIds = new Set<string>();
      let inputTokens = 0;
      let outputTokens = 0;
      let sawUsage = false;

      for (const m of messages) {
        let msgData: Record<string, unknown> = {};
        try {
          msgData = JSON.parse(m.data) as Record<string, unknown>;
        } catch {
          // Ignore malformed message
        }
        const role: "user" | "assistant" =
          msgData.role === "user" ? "user" : "assistant";
        const ts = normalizeTimestamp(m.time_created);
        const msgParts = partsByMsg.get(m.id) ?? [];
        const textChunks: string[] = [];
        const toolCalls: ToolEvent[] = [];

        const tokens = (msgData.tokens ?? msgData.usage) as
          | Record<string, unknown>
          | undefined;
        if (tokens) {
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
            const state = (p.state as Record<string, unknown> | undefined) ?? {};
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
