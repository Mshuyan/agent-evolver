import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { mergeText } from "../sync/reconcile-content.js";
import type { RevertedVersionRange } from "../types.js";
import { writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";
import { parseSemverTuple } from "../utils/git.js";

type Fields = Record<string, unknown>;

function record(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const own = (object: Fields, key: string) => Object.hasOwn(object, key) ? object[key] : undefined;

function inverse(current: unknown, selected: unknown, parent: unknown, field: string): unknown {
  if (equal(selected, parent)) return current;
  if (equal(current, selected)) return parent;
  if (equal(current, parent)) return current;

  if (record(current) && record(selected) && record(parent)) {
    return Object.fromEntries([...new Set([...Object.keys(current), ...Object.keys(parent), ...Object.keys(selected)])]
      .map((key) => [key, inverse(own(current, key), own(selected, key), own(parent, key), field + "." + key)])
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
        .map((key) => inverse(a.get(key), b.get(key), c.get(key), field + "." + key))
        .filter((entry) => entry !== undefined);
    }
  }
  throw new Error("Forward rollback overlaps a later change at " + field);
}

const releaseFields = new Set(["packVersion", "updatedAt", "changelogSummary", "revertedVersionRanges"]);

/** Keep the current release and rollback ledger while reversing the selected content delta. */
export function reverseManifest<T extends object>(current: T, selected: T, parent: T): T {
  const content = (value: T) => Object.fromEntries(Object.entries(value).filter(([key]) => !releaseFields.has(key)));
  const release = Object.fromEntries(Object.entries(current).filter(([key]) => releaseFields.has(key)));
  return { ...release, ...inverse(content(current), content(selected), content(parent), "manifest") as Fields } as T;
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

/** Apply the inverse to a staged current tree. Refuse unresolved overlap before any live write. */
export function reversePackTree<T extends object>(
  staging: string, selectedDir: string, parentDir: string, temp: string, readManifest: (dir: string) => T,
): void {
  const manifest = reverseManifest(readManifest(staging), readManifest(selectedDir), readManifest(parentDir));
  const now = files(staging), selected = files(selectedDir), parent = files(parentDir);
  for (const relative of new Set([...selected.keys(), ...parent.keys()])) {
    // Keep historical changelog entries as audit evidence.
    if (relative === "manifest.json" || relative === "CHANGELOG.md") continue;
    const a = now.get(relative), b = selected.get(relative), c = parent.get(relative);
    if (equal(b, c) || equal(a, c)) continue;
    verifyParentDirectories(staging, relative);
    const destination = path.join(staging, relative);
    if (equal(a, b)) {
      if (!c) fs.unlinkSync(destination);
      else if (c.link !== undefined || a?.link !== undefined) {
        throw new Error("Cannot automatically reverse a symbolic link change: " + relative);
      } else {
        writeFileAtomic(destination, c.bytes);
        fs.chmodSync(destination, c.mode);
      }
      continue;
    }
    if (!a || !b || !c || [a, b, c].some((entry) => entry.link !== undefined ||
        !Buffer.from(entry.bytes.toString("utf8")).equals(entry.bytes) || entry.bytes.includes(0)) ||
        (a.mode !== b.mode && b.mode !== c.mode && a.mode !== c.mode)) {
      throw new Error("Forward rollback overlaps a later change at " + relative);
    }
    const textual = (entry: FileEntry) => relative === "CORE.md" ? stripCoreVersion(entry.bytes.toString("utf8")) : entry.bytes.toString("utf8");
    const merged = mergeText(textual(b), textual(a), textual(c), temp);
    if (merged === null) throw new Error("Forward rollback overlaps a later change at " + relative);
    const marker = /\bv(\d+\.\d+\.\d+)\b/.exec(a.bytes.toString("utf8"))?.[1];
    writeFileAtomic(destination, relative === "CORE.md" && marker ? merged.replace("v<version>", "v" + marker) : merged);
    fs.chmodSync(destination, a.mode === b.mode ? c.mode : a.mode);
  }
  writeJsonAtomic(path.join(staging, "manifest.json"), manifest);
}
