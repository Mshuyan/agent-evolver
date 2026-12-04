import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import type { RevertedVersionRange } from "../types.js";
import { writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";
import { parseSemverTuple } from "../utils/git.js";

type Fields = Record<string, unknown>;
export type InverseChoices = ReadonlyMap<string, "keep" | "undo">;

export interface InverseConflict {
  id: string;
  path: string;
  current: unknown;
  publication: unknown;
  predecessor: unknown;
}

export class ForwardRevertOverlap extends Error {
  constructor(readonly conflict: InverseConflict) {
    super("Forward rollback overlaps a later change at " + conflict.path);
  }
}

/** A rejected staged artifact has not performed any live write. */
export class ForwardRevertValidationError extends Error {}

function choose(field: string, current: unknown, publication: unknown, predecessor: unknown, choices?: InverseChoices) {
  const id = createHash("sha256").update(JSON.stringify([field, ...[current, publication, predecessor].map((v) => [v !== undefined, v])])).digest("hex");
  const selection = choices?.get(id);
  if (!selection) throw new ForwardRevertOverlap({ id, path: field, current, publication, predecessor });
  return selection;
}

function record(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const own = (object: Fields, key: string) => Object.hasOwn(object, key) ? object[key] : undefined;

function inverse(current: unknown, selected: unknown, parent: unknown, field: string, choices?: InverseChoices): unknown {
  if (equal(selected, parent)) return current;
  if (equal(current, selected)) return parent;
  if (equal(current, parent)) return current;

  if (record(current) && record(selected) && record(parent)) {
    return Object.fromEntries([...new Set([...Object.keys(current), ...Object.keys(parent), ...Object.keys(selected)])]
      .map((key) => [key, inverse(own(current, key), own(selected, key), own(parent, key), field + "." + key, choices)])
      .filter(([, value]) => value !== undefined));
  }
  if (Array.isArray(current) && Array.isArray(selected) && Array.isArray(parent)) {
    const id = field === "manifest.principles" ? "id" : field === "manifest.skills" ? "name" : null;
    if (id) {
      const keyed = (items: unknown[]) => {
        const map = new Map<string, Fields>();
        for (const value of items) {
          if (!record(value) || typeof value[id] !== "string" || map.has(value[id])) {
            throw new Error("Cannot identify unique entries in " + field);
          }
          map.set(value[id], value);
        }
        return map;
      };
      const a = keyed(current), b = keyed(selected), c = keyed(parent);
      return [...new Set([...a.keys(), ...c.keys(), ...b.keys()])]
        .map((key) => inverse(a.get(key), b.get(key), c.get(key), field + "." + key, choices))
        .filter((entry) => entry !== undefined);
    }
  }
  return choose(field, current, selected, parent, choices) === "undo" ? parent : current;
}

const releaseFields = new Set(["packVersion", "updatedAt", "changelogSummary", "revertedVersionRanges"]);

/** Keep the current release and rollback ledger while reversing the selected content delta. */
export function reverseManifest<T extends object>(current: T, selected: T, parent: T, choices?: InverseChoices): T {
  const content = (value: T) => Object.fromEntries(Object.entries(value).filter(([key]) => !releaseFields.has(key)));
  const release = Object.fromEntries(Object.entries(current).filter(([key]) => releaseFields.has(key)));
  return { ...release, ...inverse(content(current), content(selected), content(parent), "manifest", choices) as Fields } as T;
}

export function singleRevertedVersion(version: string): RevertedVersionRange {
  const tuple = parseSemverTuple(version);
  if (!tuple?.every(Number.isSafeInteger) || tuple[2] === Number.MAX_SAFE_INTEGER) {
    throw new Error("Cannot encode this publication version in the existing rollback ledger");
  }
  const [major, minor, patch] = tuple;
  const max = Number.MAX_SAFE_INTEGER;
  const after = patch > 0 ? [major, minor, patch - 1] :
    minor > 0 ? [major, minor - 1, max] :
    major > 0 ? [major - 1, max, max] : undefined;
  if (!after) throw new Error("Cannot precisely record rollback of the initial zero version");
  return { after: after.join("."), before: [major, minor, patch + 1].join(".") };
}

interface FileEntry { bytes: Buffer; mode: number; link?: string }

function files(root: string): Map<string, FileEntry> {
  const found = new Map<string, FileEntry>();
  function visit(dir: string, prefix: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      const filename = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(filename, relative + "/");
      else if (entry.isSymbolicLink()) {
        const link = fs.readlinkSync(filename);
        found.set(relative, { bytes: Buffer.from(link), mode: 0, link });
      } else if (entry.isFile()) {
        found.set(relative, { bytes: fs.readFileSync(filename), mode: fs.lstatSync(filename).mode & 0o777 });
      } else throw new Error("Unsupported rollback entry: " + relative);
    }
  }
  visit(root, "");
  return found;
}

function stripCoreVersion(text: string): string {
  return text.replace(/(\bv)\d+\.\d+\.\d+\b/, "$1<version>");
}

function verifyParentDirectories(staging: string, relative: string): void {
  let parent = staging;
  for (const component of relative.split("/").slice(0, -1)) {
    parent = path.join(parent, component);
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error("Cannot reverse content through a non-directory path: " + relative);
  }
}

/** Let Git do the textual three-way merge, but expose only each actual
 * overlapping hunk to the decision runner, not the surrounding document. */
function reverseText(relative: string, current: string, publication: string, predecessor: string,
  temp: string, choices?: InverseChoices): string {
  const inputs = ["rollback-current", "rollback-publication", "rollback-predecessor"].map((name) => path.join(temp, name));
  const values = [current, publication, predecessor];
  values.forEach((value, i) => fs.writeFileSync(inputs[i]!, value));
  const nonce = randomUUID();
  const labels = ["current-", "publication-", "predecessor-"].map((label) => label + nonce);
  let width = 24;
  while (values.some((value) => value.includes("=".repeat(width)))) width *= 2;
  const result = spawnSync("git", ["merge-file", "-p", "--diff3", "--marker-size=" + width,
    ...labels.flatMap((label) => ["-L", label]), ...inputs], {
    encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (result.status === null || result.status < 1 || result.status > 127) throw new Error("Git could not perform rollback text merge");

  const begin = "<".repeat(width) + " " + labels[0], base = "|".repeat(width) + " " + labels[1];
  const middle = "=".repeat(width), end = ">".repeat(width) + " " + labels[2];
  const lines = result.stdout.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let i = 0, hunk = 0;
  const lineText = (line?: string) => line?.replace(/\r?\n$/, "");
  const readUntil = (marker: string): string => {
    const start = i;
    while (i < lines.length && lineText(lines[i]) !== marker) i++;
    if (i === lines.length) throw new Error("Git returned invalid rollback conflict markers");
    return lines.slice(start, i++).join("");
  };
  const merged: string[] = [];
  while (i < lines.length) {
    const line = lines[i++]!;
    if (lineText(line) !== begin) {
      merged.push(line);
      continue;
    }
    const now = readUntil(base), selected = readUntil(middle), prior = readUntil(end);
    const choice = choose(relative + "#hunk-" + ++hunk, now, selected, prior, choices);
    merged.push(choice === "undo" ? prior : now);
  }
  if (hunk === 0) throw new Error("Git did not identify the overlapping rollback text");
  return merged.join("");
}

/** Apply the inverse to a staged current tree. Refuse unresolved overlap before any live write. */
export function reversePackTree<T extends object>(
  staging: string, selectedDir: string, parentDir: string, temp: string, readManifest: (dir: string) => T,
  choices?: InverseChoices,
): void {
  const manifest = reverseManifest(readManifest(staging), readManifest(selectedDir), readManifest(parentDir), choices);
  const now = files(staging), selected = files(selectedDir), parent = files(parentDir);
  for (const relative of new Set([...selected.keys(), ...parent.keys()])) {
    // Keep historical changelog entries as audit evidence.
    if (relative === "manifest.json" || relative === "CHANGELOG.md") continue;
    const a = now.get(relative), b = selected.get(relative), c = parent.get(relative);
    if (equal(b, c) || equal(a, c)) continue;
    verifyParentDirectories(staging, relative);
    const destination = path.join(staging, relative);
    const restore = () => {
      if (!c) { if (a) fs.unlinkSync(destination); }
      else if (c.link !== undefined || a?.link !== undefined) {
        throw new Error("Cannot automatically reverse a symbolic link change: " + relative);
      } else {
        writeFileAtomic(destination, c.bytes);
        fs.chmodSync(destination, c.mode);
      }
    };
    if (equal(a, b)) {
      restore();
      continue;
    }
    if (!a || !b || !c || [a, b, c].some((entry) => entry.link !== undefined ||
        !Buffer.from(entry.bytes.toString("utf8")).equals(entry.bytes) || entry.bytes.includes(0)) ||
        (a.mode !== b.mode && b.mode !== c.mode && a.mode !== c.mode)) {
      const describe = (entry?: FileEntry) => entry && { mode: entry.mode, contentHash: createHash("sha256").update(entry.bytes).digest("hex") };
      if (choose(relative, describe(a), describe(b), describe(c), choices) === "undo") restore();
      continue;
    }
    const textual = (entry: FileEntry) => relative === "CORE.md" ? stripCoreVersion(entry.bytes.toString("utf8")) : entry.bytes.toString("utf8");
    const merged = reverseText(relative, textual(a), textual(b), textual(c), temp, choices);
    const marker = /\bv(\d+\.\d+\.\d+)\b/.exec(a.bytes.toString("utf8"))?.[1];
    writeFileAtomic(destination, relative === "CORE.md" && marker ? merged.replace("v<version>", "v" + marker) : merged);
    fs.chmodSync(destination, a.mode === b.mode ? c.mode : a.mode);
  }
  writeJsonAtomic(path.join(staging, "manifest.json"), manifest);
}
