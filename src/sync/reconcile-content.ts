import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { bumpSemver } from "../pack/manifest.js";
import type { PackManifest } from "../types.js";
import { compareSemverStrings, parseSemverTuple } from "../utils/git.js";

export function nextMergeVersion(versions: string[]): string {
  if (versions.some((v) => !parseSemverTuple(v)?.every(Number.isSafeInteger))) {
    throw new Error("Pack version exceeds the supported numeric range");
  }
  const next = bumpSemver(versions.reduce((max, v) => compareSemverStrings(v, max) > 0 ? v : max), "patch");
  if (!parseSemverTuple(next)?.every(Number.isSafeInteger)) throw new Error("Pack patch version overflow");
  return next;
}

function threeWay<T>(base: T, local: T, remote: T, conflict: () => T): T {
  if (equal(local, base)) return remote;
  if (equal(remote, base) || equal(local, remote)) return local;
  return conflict();
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface MetadataMerge {
  conflicts: string[];
  validating: boolean;
  collidingBodies?: ReadonlySet<string>;
}

function fixed(value: unknown, draft: unknown, field: string, ctx: MetadataMerge): unknown {
  if (ctx.validating && !equal(value, draft)) throw new Error("Preserve automatically merged manifest field " + field);
  return value;
}

function mergeMetadata(base: unknown, local: unknown, remote: unknown, field: string, ctx: MetadataMerge, draft: unknown): unknown {
  if (equal(local, base)) return fixed(remote, draft, field, ctx);
  if (equal(remote, base) || equal(local, remote)) return fixed(local, draft, field, ctx);
  if (record(base) && record(local) && record(remote)) {
    if (ctx.validating && !record(draft)) throw new Error("Manifest field must remain an object: " + field);
    return mergeFields(base, local, remote, field, ctx, record(draft) ? draft : {});
  }
  if (field.endsWith(".lastTouchedIn") && typeof local === "string" && typeof remote === "string" &&
      parseSemverTuple(local) && parseSemverTuple(remote)) {
    return fixed(compareSemverStrings(local, remote) > 0 ? local : remote, draft, field, ctx);
  }
  ctx.conflicts.push(field);
  return ctx.validating ? draft : remote;
}

function mergeFields(
  base: Record<string, unknown>, local: Record<string, unknown>, remote: Record<string, unknown>,
  prefix: string, ctx: MetadataMerge, draft: Record<string, unknown>,
) {
  const own = (obj: Record<string, unknown>, key: string) => Object.hasOwn(obj, key) ? obj[key] : undefined;
  return Object.fromEntries([...new Set([...Object.keys(remote), ...Object.keys(local), ...Object.keys(base), ...Object.keys(draft)])]
    .map((key) => [key, mergeMetadata(own(base, key), own(local, key), own(remote, key), prefix + "." + key, ctx, own(draft, key))])
    .filter(([, value]) => value !== undefined));
}

function mergeEntries<T>(
  base: T[], local: T[], remote: T[], key: (entry: T) => string, field: string, ctx: MetadataMerge, draft: T[],
): T[] {
  const map = (entries: T[]) => {
    const values = new Map(entries.map((entry) => [key(entry), entry]));
    if (values.size !== entries.length) throw new Error("Duplicate entries in manifest " + field);
    return values;
  };
  const b = map(base), l = map(local), r = map(remote), d = map(draft);
  const ids = new Set([...r.keys(), ...l.keys(), ...b.keys()]);
  const additions = [...d.keys()].filter((id) => !ids.has(id));
  const collisions = field === "principles" ? [...ids].filter((id) =>
    !b.has(id) && l.has(id) && r.has(id) && (!equal(l.get(id), r.get(id)) || ctx.collidingBodies?.has(id))) : [];
  if (additions.length > collisions.length || (ctx.validating && collisions.some((id) => !d.has(id)))) {
    throw new Error("Unexpected manifest entries in " + field + "; retain each colliding ID and only add renumbered colliding principles");
  }
  return [...[...ids]
    .map((id) => {
      if (field === "principles" && ctx.collidingBodies?.has(id) && equal(l.get(id), r.get(id))) {
        ctx.conflicts.push(field + "." + id);
        return ctx.validating ? d.get(id) : r.get(id);
      }
      return mergeMetadata(b.get(id), l.get(id), r.get(id), field + "." + id, ctx, d.get(id)) as T | undefined;
    }),
    ...additions.map((id) => d.get(id))]
    .filter((entry): entry is T => entry !== undefined);
}

export function mergeManifests(
  base: PackManifest, local: PackManifest, remote: PackManifest, version: string, note: string,
  collidingBodies: ReadonlySet<string>, draft?: PackManifest,
): { manifest: PackManifest; conflicts: string[] } {
  const ctx: MetadataMerge = { conflicts: [], validating: draft !== undefined, collidingBodies };
  const rest = ({ packVersion, updatedAt, principles, skills, changelogSummary, revertedVersionRanges, ...fields }: PackManifest) => fields;
  const ranges = mergeEntries(base.revertedVersionRanges ?? [], local.revertedVersionRanges ?? [],
    remote.revertedVersionRanges ?? [], (r) => r.after + ":" + r.before, "revertedVersionRanges", ctx, draft?.revertedVersionRanges ?? []);
  const manifest = {
    ...mergeFields(rest(base), rest(local), rest(remote), "manifest", ctx, draft ? rest(draft) : {}),
    packVersion: version,
    updatedAt: new Date().toISOString(),
    principles: mergeEntries(base.principles, local.principles, remote.principles, (p) => p.id, "principles", ctx, draft?.principles ?? []),
    skills: mergeEntries(base.skills, local.skills, remote.skills, (s) => s.name, "skills", ctx, draft?.skills ?? []),
    changelogSummary: note,
    ...(ranges.length ? { revertedVersionRanges: ranges } : {}),
  } as PackManifest;
  return { manifest, conflicts: ctx.conflicts };
}

function changelogParts(text: string) {
  const headings = [...text.matchAll(/^##[ \t]+\[?v?(\d+\.\d+\.\d+)\]?(?=[ \t\r\n]|$).*$/gm)];
  const header = text.slice(0, headings[0]?.index ?? text.length).trimEnd();
  const releases = headings.map((heading, i) =>
    [parseSemverTuple(heading[1]!)!.join("."), text.slice(heading.index, headings[i + 1]?.index).trimEnd()] as const);
  return { header, releases };
}

function changelogItems(text: string): string[] {
  // A top-level bullet owns its continuations and nested bullets. Loose prose
  // is also preserved rather than discarded when the version heading matches.
  return text.replace(/\r\n/g, "\n").split(/(?=^(?: {0,3}[-*+]\s|#{1,6} ))|\n[ \t]*\n+(?=\S)/m)
    .map((item) => item.trim()).filter(Boolean);
}

function carryNotes(label: string, local: string, remote: string): string[] {
  const seen = new Set(changelogItems(remote));
  const distinct = [...new Set(changelogItems(local))].filter((item) => !seen.has(item));
  if (!distinct.length) return [];
  return [label + "\n" + distinct.map((item) =>
    "  - " + item.replace(/^[-*+]\s+/, "").replace(/\n/g, "\n    ")).join("\n")];
}

export function mergeChangelogs(base: string, local: string, remote: string, temp: string): { content: string; notes: string[] } {
  const b = changelogParts(base), l = changelogParts(local), r = changelogParts(remote);
  const notes: string[] = [];
  const header = threeWay(b.header, l.header, r.header, () => {
    const merged = mergeText(b.header, l.header, r.header, temp);
    if (merged === null) {
      notes.push(...carryNotes("本机未标版本的改动：", l.header, r.header));
      return r.header;
    }
    return merged.trimEnd();
  });
  const releases = new Map<string, string>();
  for (const [version, section] of [...r.releases, ...l.releases]) {
    const kept = releases.get(version);
    if (kept === undefined) releases.set(version, section);
    else if (kept !== section) {
      const body = (text: string) => text.replace(/^[^\n]*\n?/, "");
      notes.push(...carryNotes("本机 v" + version + " 的改动：", body(section), body(kept)));
    }
  }
  return { content: [header, ...releases.values()].filter(Boolean).join("\n\n") + "\n", notes };
}

/** Returns null only for an actual Git content conflict. */
export function mergeText(base: string, local: string, remote: string, temp: string): string | null {
  const inputs = ["local", "base", "remote"].map((name) => path.join(temp, name));
  [local, base, remote].forEach((content, i) => fs.writeFileSync(inputs[i]!, content));
  const result = spawnSync("git", ["merge-file", "-p", "--diff3", ...inputs], {
    encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (result.status !== null && result.status > 0 && result.status < 128) return null;
  throw new Error("Git could not perform a three-way text merge");
}
