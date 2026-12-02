import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_MANAGED_MARKER = "AGENT-METHODOLOGY";

function escapeMarkerRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMarkerRegexes(markerPrefix = DEFAULT_MANAGED_MARKER): {
  beginReG: RegExp;
  endReG: RegExp;
} {
  const escaped = escapeMarkerRegex(markerPrefix);
  return {
    beginReG: new RegExp(`<!--\\s*${escaped}:BEGIN(?:\\s+[^>]*)?\\s*-->`, "g"),
    endReG: new RegExp(`<!--\\s*${escaped}:END\\s*-->`, "g"),
  };
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function writeFileAtomic(filePath: string, content: string | Buffer): void {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export type ReadJsonStrictResult<T> =
  | { ok: true; value: T }
  | { ok: false; missing: boolean; error: string };

/**
 * Strict JSON reader that distinguishes a missing file from corrupt JSON.
 * Unlike `readJson`, it never silently falls back: callers decide how to
 * handle absence (`missing: true`) versus parse/read errors.
 */
export function readJsonStrict<T>(filePath: string): ReadJsonStrictResult<T> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const missing = code === "ENOENT" || code === "ENOTDIR";
    return {
      ok: false,
      missing,
      error: `Cannot read ${filePath}: ${(err as Error).message}`,
    };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as T };
  } catch (err) {
    return {
      ok: false,
      missing: false,
      error: `Invalid JSON in ${filePath}: ${(err as Error).message}`,
    };
  }
}

export function writeJsonAtomic(filePath: string, obj: unknown): void {
  writeFileAtomic(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

export function appendJsonl(filePath: string, record: unknown): void {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

export function readJsonl<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // Skip malformed partial lines safely
    }
  }
  return out;
}

/**
 * Atomically replace destDir with a fresh copy of srcDir without relying on symlinks.
 */
export function copyDirAtomic(srcDir: string, destDir: string): void {
  const parent = path.dirname(destDir);
  ensureDir(parent);
  const token = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpDir = path.join(parent, `.tmp-${path.basename(destDir)}-${token}`);
  const bakDir = path.join(parent, `.bak-${path.basename(destDir)}-${token}`);

  fs.cpSync(srcDir, tmpDir, { recursive: true, dereference: true });
  let hadDest = false;
  try {
    if (fs.existsSync(destDir)) {
      fs.renameSync(destDir, bakDir);
      hadDest = true;
    }
    fs.renameSync(tmpDir, destDir);
    if (hadDest) {
      fs.rmSync(bakDir, { recursive: true, force: true });
    }
  } catch (err) {
    if (hadDest && !fs.existsSync(destDir) && fs.existsSync(bakDir)) {
      try {
        fs.renameSync(bakDir, destDir);
      } catch {
        // Best-effort restore
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export function formatManagedBlock(
  version: string,
  body: string,
  eol: string = "\n",
  markerPrefix = DEFAULT_MANAGED_MARKER
): string {
  const cleanBody = body.trim().replace(/\r\n/g, "\n").replace(/\n/g, eol);
  return [
    `<!-- ${markerPrefix}:BEGIN version="${version}" -->`,
    cleanBody,
    `<!-- ${markerPrefix}:END -->`,
  ].join(eol);
}

interface ManagedRegion {
  start: number;
  end: number;
}

/**
 * Locate every managed region for `markerPrefix` in `content`:
 * - complete BEGIN..END blocks (paired in document order), and
 * - orphan BEGIN markers lacking a matching END.
 *
 * Regions are expanded to whole lines only when the markers occupy their
 * lines entirely (modulo leading/trailing whitespace), so user text sharing
 * a line with a marker is never swallowed. Overlapping regions are merged.
 * Orphan END markers are left untouched as ordinary user content.
 */
function findManagedRegions(
  content: string,
  markerPrefix = DEFAULT_MANAGED_MARKER
): ManagedRegion[] {
  const { beginReG, endReG } = buildMarkerRegexes(markerPrefix);
  const begins: Array<{ start: number; end: number }> = [];
  const ends: Array<{ start: number; end: number }> = [];
  for (const m of content.matchAll(beginReG)) {
    const start = m.index ?? 0;
    begins.push({ start, end: start + m[0].length });
  }
  for (const m of content.matchAll(endReG)) {
    const start = m.index ?? 0;
    ends.push({ start, end: start + m[0].length });
  }

  const regions: ManagedRegion[] = [];
  const usedEnds = new Set<number>();
  for (const b of begins) {
    const eIdx = ends.findIndex((e, i) => !usedEnds.has(i) && e.start >= b.end);
    if (eIdx !== -1) {
      usedEnds.add(eIdx);
      regions.push({ start: b.start, end: ends[eIdx]!.end });
    } else {
      regions.push({ start: b.start, end: b.end });
    }
  }

  // Expand each side to full-line boundaries when safe.
  const expanded = regions.map((r) => {
    let start = r.start;
    let end = r.end;
    const lineStart = content.lastIndexOf("\n", r.start - 1) + 1;
    if (/^[ \t]*$/.test(content.slice(lineStart, r.start))) {
      start = lineStart;
    }
    const nl = content.indexOf("\n", r.end);
    const lineRest = content.slice(r.end, nl === -1 ? content.length : nl);
    if (/^[ \t\r]*$/.test(lineRest)) {
      end = nl === -1 ? content.length : nl + 1;
    }
    return { start, end };
  });

  expanded.sort((a, b) => a.start - b.start);
  const merged: ManagedRegion[] = [];
  for (const r of expanded) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/**
 * Extract the inner Markdown body of the first paired `BEGIN..END` block for
 * `markerPrefix`, or `null` if no complete block is present.
 */
export function extractManagedBlockBody(
  existingContent: string,
  markerPrefix = DEFAULT_MANAGED_MARKER
): string | null {
  const { beginReG, endReG } = buildMarkerRegexes(markerPrefix);
  const beginMatch = beginReG.exec(existingContent);
  if (!beginMatch) return null;
  const bodyStart = beginMatch.index + beginMatch[0].length;
  endReG.lastIndex = bodyStart;
  const endMatch = endReG.exec(existingContent);
  if (!endMatch) return null;
  return existingContent.slice(bodyStart, endMatch.index).trim();
}

function spliceOutRegions(content: string, regions: ManagedRegion[]): string {
  let out = content;
  for (let i = regions.length - 1; i >= 0; i--) {
    const r = regions[i]!;
    out = out.slice(0, r.start) + out.slice(r.end);
  }
  return out;
}

/**
 * Insert or refresh the single managed block for `markerPrefix`.
 *
 * Guarantees:
 * - the file's existing newline style (\r\n vs \n) is preserved;
 * - user content (and other marker blocks) outside the markers is preserved
 *   byte-for-byte: no blank-line folding, no trimming of user layout;
 * - multiple BEGIN..END blocks for this markerPrefix are deduplicated into one
 *   clean block at the position of the first managed region;
 * - an orphan BEGIN (missing END) is removed/replaced line-safely without
 *   swallowing any user rules that follow it.
 */
export function upsertManagedBlock(
  existingContent: string,
  version: string,
  body: string,
  markerPrefix = DEFAULT_MANAGED_MARKER
): string {
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const block = formatManagedBlock(version, body, eol, markerPrefix);
  const regions = findManagedRegions(existingContent, markerPrefix);

  if (regions.length === 0) {
    if (existingContent.trim().length === 0) {
      return `${block}${eol}`;
    }
    let prefix = existingContent;
    if (!prefix.endsWith("\n")) prefix += eol;
    // Exactly one blank separator line before the block; user bytes untouched.
    return `${prefix}${eol}${block}${eol}`;
  }

  const insertAt = regions[0]!.start;
  const stripped = spliceOutRegions(existingContent, regions);
  let result = stripped.slice(0, insertAt) + block + stripped.slice(insertAt);
  if (!result.endsWith("\n")) result += eol;
  return result;
}

/**
 * Remove every managed block (and any orphan BEGIN line) for `markerPrefix`
 * while preserving the user's own leading/trailing/blank-line layout and any
 * distinct marker blocks outside the markers.
 */
export function removeManagedBlock(
  existingContent: string,
  markerPrefix = DEFAULT_MANAGED_MARKER
): {
  content: string;
  changed: boolean;
  isEmpty: boolean;
} {
  const regions = findManagedRegions(existingContent, markerPrefix);
  if (regions.length === 0) {
    return {
      content: existingContent,
      changed: false,
      isEmpty: existingContent.trim().length === 0,
    };
  }

  const last = regions[regions.length - 1]!;
  const atEof = /^[ \t\r\n]*$/.test(existingContent.slice(last.end));
  let content = spliceOutRegions(existingContent, regions);

  if (atEof) {
    const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
    if (content.endsWith(`${eol}${eol}`)) {
      content = content.slice(0, content.length - eol.length);
    }
  }

  return {
    content,
    changed: true,
    isEmpty: content.trim().length === 0,
  };
}

export function listFilesRecursive(
  dirPath: string,
  opts?: { skipDirs?: Set<string> }
): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const skip = opts?.skipDirs ?? new Set([".git", "node_modules"]);
  const results: string[] = [];

  const walk = (current: string) => {
    for (const ent of fs.readdirSync(current, { withFileTypes: true })) {
      if (skip.has(ent.name)) continue;
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) results.push(full);
    }
  };
  walk(dirPath);
  return results;
}
