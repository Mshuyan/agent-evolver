import fs from "node:fs";
import path from "node:path";
import type { ToolEvent } from "../../types.js";

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isJsonObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeTimestamp(raw: unknown): string {
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  return new Date(0).toISOString();
}

const INTERNAL_TEXT_TYPES = new Set(["thinking", "reasoning", "redacted_thinking"]);

export function unquoteJsonString(raw: string): string {
  let value = raw.trim();
  for (let pass = 0; pass < 2 && value.startsWith('"') && value.endsWith('"'); pass++) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed !== "string") break;
      value = parsed.trim();
    } catch {
      break;
    }
  }
  return value;
}

export function normalizeFilePath(raw: string): string {
  let value = unquoteJsonString(raw);
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if (
      (first === '"' || first === "'") &&
      last === first &&
      value.indexOf(first, 1) === value.length - 1
    ) {
      value = value.slice(1, -1).trim();
    }
  }
  return value;
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        if (typeof obj.type === "string" && INTERNAL_TEXT_TYPES.has(obj.type)) continue;
        if (typeof obj.text === "string") parts.push(obj.text);
        else if (typeof obj.content === "string") parts.push(obj.content);
      }
    }
    return parts.join("\n").trim();
  }
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.type === "string" && INTERNAL_TEXT_TYPES.has(obj.type)) return "";
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.content === "string") return obj.content;
  }
  return "";
}

/** Headers declared at line start inside apply_patch-style patch text. */
const PATCH_BEGIN_RE = /^\*\*\* Begin Patch[ \t]*\r?$/m;
const PATCH_FILE_RE = /^\*\*\* (?:(?:Update|Add|Delete) File|Move to): ([^\r\n]+)\r?$/gm;

function extractPatchPaths(text: string, opts?: { requireBegin?: boolean }): string[] {
  if (opts?.requireBegin && !PATCH_BEGIN_RE.test(text)) return [];
  const out: string[] = [];
  for (const m of text.matchAll(PATCH_FILE_RE)) {
    const p = m[1] ? normalizeFilePath(m[1]) : "";
    if (p) out.push(p);
  }
  return out;
}

export function extractFilePathsFromArgs(args: unknown, opts?: { toolName?: string }): string[] {
  const isPatchTool = Boolean(opts?.toolName && /patch/i.test(opts.toolName));
  // apply_patch arguments may be the raw patch text itself.
  if (typeof args === "string") {
    return [...new Set(extractPatchPaths(unquoteJsonString(args), { requireBegin: !isPatchTool }))];
  }
  if (!args || typeof args !== "object") return [];
  const obj = args as Record<string, unknown>;
  const out: string[] = [];
  for (const key of [
    "file_path",
    "path",
    "Path",
    "target_file",
    "TargetFile",
    "file",
    "notebook_path",
    "dir_path",
  ]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) out.push(normalizeFilePath(v));
  }
  for (const arrKey of ["paths", "files", "filePaths"]) {
    const arr = obj[arrKey];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === "string" && item.trim()) out.push(normalizeFilePath(item));
      }
    }
  }
  // Patch text embedded in object arguments (apply_patch / shell heredocs).
  for (const key of ["patch", "input", "command"]) {
    const v = obj[key];
    if (typeof v === "string" && v.includes("*** ")) {
      out.push(
        ...extractPatchPaths(unquoteJsonString(v), {
          requireBegin: key === "command" || (!isPatchTool && key !== "patch"),
        })
      );
    }
  }
  return [...new Set(out.filter(Boolean))];
}

export function extractCommandFromArgs(args: unknown, opts?: { toolName?: string }): string | undefined {
  if (typeof args === "string") {
    if (
      opts?.toolName &&
      /(?:exec|shell|bash|command|terminal|powershell|cmd)/i.test(opts.toolName) &&
      !/patch/i.test(opts.toolName)
    ) {
      return unquoteJsonString(args) || undefined;
    }
    return undefined;
  }
  if (!args || typeof args !== "object") return undefined;
  const obj = args as Record<string, unknown>;
  for (const key of ["command", "CommandLine", "cmd"]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return unquoteJsonString(v) || undefined;
  }
  return undefined;
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const SOURCE_AGENT_RE = /source-agent-id="([^"]+)"/gi;

export function extractReferencedSessionIds(
  text: string,
  ownSessionId: string,
  agentIdToSessionId?: Map<string, string>
): string[] {
  const refs = new Set<string>();
  for (const match of text.matchAll(SOURCE_AGENT_RE)) {
    const raw = match[1];
    if (!raw) continue;
    // `<paseo-message source-agent-id="...">` carries an agent id; resolve it
    // to the underlying session id when the Paseo metadata index knows it.
    const resolved = agentIdToSessionId?.get(raw) ?? raw;
    if (resolved !== ownSessionId) refs.add(resolved);
  }
  if (
    /handoff|接力|接管|session|会话|source-agent-id/i.test(text)
  ) {
    for (const match of text.matchAll(UUID_RE)) {
      if (match[0] !== ownSessionId) refs.add(match[0]);
    }
  }
  return [...refs];
}

export function collectTouchedFiles(toolCalls: ToolEvent[]): string[] {
  const files = new Set<string>();
  for (const tc of toolCalls) {
    for (const fp of tc.filePaths ?? []) files.add(fp);
  }
  return [...files];
}

export interface PaseoAgentIndexEntry {
  sessionId: string;
  cwd: string | null;
  workspaceId: string | null;
  /** Paseo agent id when this entry was keyed by (or derived from) an agent record. */
  agentId?: string;
}

/**
 * Optional read-only Paseo agent metadata enrichment; returns empty map when Paseo is absent.
 * The index is keyed by session id AND by agent id; agent-keyed entries carry
 * the resolved underlying sessionId plus the originating `agentId`.
 */
export function loadPaseoAgentIndex(
  paseoAgentsDir: string
): Map<string, PaseoAgentIndexEntry> {
  const index = new Map<string, PaseoAgentIndexEntry>();
  if (!fs.existsSync(paseoAgentsDir)) return index;

  const walk = (dir: string, depth: number) => {
    if (depth > 2) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".json")) {
        try {
          const obj = parseJsonObject(fs.readFileSync(full, "utf8"));
          if (!obj) continue;
          const cwd = typeof obj.cwd === "string" ? obj.cwd : null;
          const workspaceId = typeof obj.workspaceId === "string" ? obj.workspaceId : null;
          const persistence = isJsonObject(obj.persistence) ? obj.persistence : undefined;
          const rawSessionId = persistence?.sessionId;
          let resolvedSessionId: string | null = null;
          if (typeof rawSessionId === "string") {
            resolvedSessionId = rawSessionId;
            index.set(rawSessionId, { sessionId: rawSessionId, cwd, workspaceId });
            if (rawSessionId.startsWith("plugin:")) {
              const payload = parseJsonObject(rawSessionId.slice("plugin:".length))?.data;
              const innerId = isJsonObject(payload) ? payload.sessionId : undefined;
              if (typeof innerId === "string" && innerId) {
                resolvedSessionId = innerId;
                index.set(innerId, { sessionId: innerId, cwd, workspaceId });
              }
            }
          }
          if (typeof obj.id === "string") {
            // Agent-id key: point at the real underlying session when known,
            // and record the agentId so handoff anchors can be resolved.
            index.set(obj.id, {
              sessionId: resolvedSessionId ?? obj.id,
              cwd,
              workspaceId,
              agentId: obj.id,
            });
          }
        } catch {
          // Ignore malformed agent metadata JSON
        }
      }
    }
  };
  walk(paseoAgentsDir, 0);
  return index;
}

/**
 * Build the `agentId -> sessionId` translation table from a Paseo agent index.
 * Used to resolve `<paseo-message source-agent-id="...">` handoff anchors into
 * session ids that the arc stitcher can link.
 */
export function agentIdToSessionIdFromIndex(
  index?: Map<string, PaseoAgentIndexEntry>
): Map<string, string> {
  const out = new Map<string, string>();
  if (!index) return out;
  for (const entry of index.values()) {
    if (entry.agentId && entry.sessionId && entry.agentId !== entry.sessionId) {
      out.set(entry.agentId, entry.sessionId);
    }
  }
  return out;
}
