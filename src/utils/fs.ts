import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_MANAGED_MARKER = "AGENT-METHODOLOGY";

function escapeMarkerRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try { fs.rmSync(tmpPath, { force: true }); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Atomic write and temporary file cleanup failed", { cause: error });
    }
    throw error;
  }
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

/** Copy links as links, including Windows junctions and cyclic links. */
export function copySymbolicLink(source: string, dest: string): void {
  const target = fs.readlinkSync(source);
  if (process.platform !== "win32") {
    fs.symlinkSync(target, dest);
    return;
  }
  let directory = false;
  try { directory = fs.statSync(source, { throwIfNoEntry: false })?.isDirectory() ?? false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
  }
  try { fs.symlinkSync(target, dest, directory ? "dir" : "file"); }
  catch (error) {
    if (!directory || !path.isAbsolute(target) ||
        !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    fs.symlinkSync(target, dest, "junction");
  }
}

/** Recursively copy an owned tree without following any symlink or junction. */
export function copyTreePreservingLinks(src: string, dest: string, filter?: (source: string) => boolean): void {
  if (filter && !filter(src)) return;
  const entry = fs.lstatSync(src);
  if (entry.isSymbolicLink()) {
    ensureDir(path.dirname(dest));
    copySymbolicLink(src, dest);
  } else if (entry.isDirectory()) {
    ensureDir(dest);
    for (const child of fs.readdirSync(src)) {
      copyTreePreservingLinks(path.join(src, child), path.join(dest, child), filter);
    }
  } else if (entry.isFile()) {
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
  } else {
    throw new Error("Unsupported copy source: " + src);
  }
  if (!entry.isSymbolicLink() && process.platform !== "win32") fs.chmodSync(dest, entry.mode & 0o777);
}

/**
 * Atomically replace destDir with a fresh copy of srcDir, preserving links by default.
 */
export function copyDirAtomic(srcDir: string, destDir: string, opts?: { preserveSymlinks?: boolean }): void {
  const parent = path.dirname(destDir);
  ensureDir(parent);
  const token = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpDir = path.join(parent, `.tmp-${path.basename(destDir)}-${token}`);
  const bakDir = path.join(parent, `.bak-${path.basename(destDir)}-${token}`);

  let hadDest = false;
  try {
    if (opts?.preserveSymlinks === false) fs.cpSync(srcDir, tmpDir, { recursive: true, dereference: true });
    else copyTreePreservingLinks(srcDir, tmpDir);
    if (fs.lstatSync(destDir, { throwIfNoEntry: false })) {
      fs.renameSync(destDir, bakDir);
      hadDest = true;
    }
    fs.renameSync(tmpDir, destDir);
  } catch (err) {
    const errors = [err];
    if (hadDest) {
      try { fs.renameSync(bakDir, destDir); } catch (restoreError) { errors.push(restoreError); }
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (cleanupError) { errors.push(cleanupError); }
    if (errors.length > 1) throw new AggregateError(errors, "Directory swap and recovery failed: " + destDir);
    throw err;
  }
  if (hadDest) {
    try { fs.rmSync(bakDir, { recursive: true, force: true }); }
    catch { /* The new directory is already active. */ }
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
  paired: boolean;
}

interface ContentLine {
  text: string;
  eol: string;
}

function findManagedRegions(
  content: string,
  markerPrefix = DEFAULT_MANAGED_MARKER
): { bom: string; lines: ContentLine[]; regions: ManagedRegion[] } {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  content = content.slice(bom.length);
  const prefix = escapeMarkerRegex(markerPrefix);
  const begin = new RegExp(`^[ \\t]*<!--[ \\t]*${prefix}:BEGIN(?:[ \\t]+[^>\\r\\n]*)?[ \\t]*-->[ \\t]*$`);
  const end = new RegExp(`^[ \\t]*<!--[ \\t]*${prefix}:END[ \\t]*-->[ \\t]*$`);
  const lines: ContentLine[] = [];
  const regions: ManagedRegion[] = [];
  let open: number | undefined;
  for (const match of content.matchAll(/([^\n]*?)(\r?\n|$)/g)) {
    if (!match[0]) continue;
    const line = { text: match[1]!, eol: match[2]! };
    const index = lines.length;
    lines.push(line);
    if (begin.test(line.text)) {
      if (open !== undefined) regions.push({ start: open, end: open + 1, paired: false });
      open = index;
    } else if (open !== undefined && end.test(line.text)) {
      regions.push({ start: open, end: index + 1, paired: true });
      open = undefined;
    }
  }
  if (open !== undefined) regions.push({ start: open, end: open + 1, paired: false });
  return { bom, lines, regions };
}

function joinLines(lines: ContentLine[]): string {
  return lines.map(({ text, eol }) => text + eol).join("");
}

function replaceManagedRegions(lines: ContentLine[], regions: ManagedRegion[], replacement = ""): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const region of regions) {
    chunks.push(joinLines(lines.slice(cursor, region.start)));
    if (cursor === 0) chunks.push(replacement);
    cursor = region.end;
  }
  chunks.push(joinLines(lines.slice(cursor)));
  return chunks.join("");
}

/**
 * Extract the inner Markdown body of the first paired `BEGIN..END` block for
 * `markerPrefix`, or `null` if no complete block is present.
 */
export function extractManagedBlockBody(
  existingContent: string,
  markerPrefix = DEFAULT_MANAGED_MARKER
): string | null {
  const { lines, regions } = findManagedRegions(existingContent, markerPrefix);
  const region = regions.find((candidate) => candidate.paired);
  return region ? joinLines(lines.slice(region.start + 1, region.end - 1)).trim() : null;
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
  const { bom, lines, regions } = findManagedRegions(existingContent, markerPrefix);

  if (regions.length === 0) {
    if (existingContent.length === bom.length) {
      return `${bom}${block}${eol}`;
    }
    let prefix = existingContent;
    if (!prefix.endsWith("\n")) prefix += eol;
    return `${prefix}${block}${eol}`;
  }

  return bom + replaceManagedRegions(lines, regions, block + eol);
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
  const { bom, lines, regions } = findManagedRegions(existingContent, markerPrefix);
  const content = bom + replaceManagedRegions(lines, regions);

  return {
    content,
    changed: regions.length > 0,
    isEmpty: !bom && content.trim().length === 0,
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
