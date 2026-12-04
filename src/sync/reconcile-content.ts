import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { bumpSemver } from "../pack/manifest.js";
import type { PackManifest } from "../types.js";
import { compareSemverStrings, gitCommandArgs, parseSemverTuple } from "../utils/git.js";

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
const own = (object: Record<string, unknown>, key: string) => Object.hasOwn(object, key) ? object[key] : undefined;

const manifestRootFields = ["schemaVersion", "packVersion", "updatedAt", "changelogSummary"] as const;
const budgetFields = ["maxChineseChars", "maxPrinciples", "maxBytes"] as const;
const principleFields = ["id", "title", "domain", "status", "introducedIn", "lastTouchedIn", "targetMistakeClass", "playbook"] as const;
const skillFields = ["name", "path", "description"] as const;

function pick(value: unknown, fields: readonly string[]): Record<string, unknown> {
  return record(value) ? Object.fromEntries(fields.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]])) : {};
}

function rawManifest(text: string | null | undefined): Record<string, unknown> {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return record(parsed) ? parsed : {};
  } catch { return {}; }
}

function entriesOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

/** Fields outside the repair contract never need to be sent to a model. */
export function repairManifestProjection(text: string | null | undefined): string | null | undefined {
  if (!text) return text;
  const value = rawManifest(text);
  return JSON.stringify({
    ...pick(value, manifestRootFields),
    coreBudget: pick(value.coreBudget, budgetFields),
    principles: entriesOf(value.principles).map((entry) => pick(entry, principleFields)),
    skills: entriesOf(value.skills).map((entry) => pick(entry, skillFields)),
    revertedVersionRanges: entriesOf(value.revertedVersionRanges).map((entry) => pick(entry, ["after", "before"])),
  });
}

function overlayRaw(left: Record<string, unknown>, right: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries([...new Set([...Object.keys(left), ...Object.keys(right)])].map((key) => {
    const old = Object.hasOwn(left, key) ? left[key] : undefined;
    const exists = Object.hasOwn(right, key);
    const value = exists ? right[key] : old;
    return [key, record(old) && record(value) ? overlayRaw(old, value) : value];
  }));
}

/**
 * A damaged side may still carry intact metadata. Keep the original structure
 * even when it does not pass the typed manifest reader (e.g. duplicate IDs).
 * The model can repair supported fields, not manufacture future metadata.
 */
export function applyManifestRepair(draft: PackManifest, rawSources: Array<string | null>): PackManifest {
  const sources = rawSources.map(rawManifest);
  const raw = sources.reduce(overlayRaw, {});
  const healthy = (key: string, value: unknown) => {
    if (key === "status") return value === "active" || value === "probation" || value === "deprecated";
    if (key === "introducedIn" || key === "lastTouchedIn") return typeof value === "string" && Boolean(parseSemverTuple(value));
    if (key === "path") return typeof value === "string" && /^skills\/[^/]+\/SKILL\.md$/.test(value);
    return typeof value === "string" && (value.trim().length > 0 || key === "description");
  };
  const corrected = (kind: "principles" | "skills", identity: string, fields: readonly string[]) => {
    const originals = new Map<unknown, Record<string, unknown>>();
    for (const source of sources) for (const item of entriesOf(source[kind])) {
      const id = item[identity];
      if (typeof id === "string") originals.set(id, overlayRaw(originals.get(id) ?? {}, item));
    }
    const repairs = new Map(entriesOf(draft[kind]).map((item) => [item[identity], item]));
    const ids = originals.size ? [...originals.keys()] : [...repairs.keys()];
    return ids.map((id) => {
      const original = originals.get(id) ?? {};
      const fix = pick(repairs.get(id), fields);
      const permitted = Object.fromEntries(Object.entries(fix).filter(([field]) => !healthy(field, own(original, field))));
      return { ...original, ...permitted };
    });
  };
  const budget = record(raw.coreBudget) ? raw.coreBudget : {};
  const ceilings = { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 };
  const missingBudget = Object.fromEntries(budgetFields.filter((field) => {
    const value = own(budget, field);
    return typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > ceilings[field];
  }).map((field) => [field, draft.coreBudget[field]]));
  return {
    ...raw,
    ...pick(draft, manifestRootFields),
    coreBudget: { ...budget, ...missingBudget },
    principles: corrected("principles", "id", principleFields),
    skills: corrected("skills", "name", skillFields),
  } as unknown as PackManifest;
}

interface MetadataMerge {
  conflicts: string[];
  validating: boolean;
  collidingBodies?: ReadonlySet<string>;
}

function modelField(field: string): boolean {
  const [scope, key, property, ...rest] = field.split(".");
  if (rest.length) return false;
  if (scope === "manifest") return key === "coreBudget"
    ? property === undefined || (budgetFields as readonly string[]).includes(property)
    : property === undefined && (manifestRootFields as readonly string[]).includes(key ?? "");
  if (scope === "revertedVersionRanges") return true;
  const fields = scope === "principles" ? principleFields : scope === "skills" ? skillFields : [];
  return property === undefined || (fields as readonly string[]).includes(property);
}

function mergeOpaque(base: unknown, local: unknown, remote: unknown): unknown {
  if (equal(local, base)) return remote;
  if (equal(remote, base) || equal(local, remote)) return local;
  if (record(local) && record(remote)) {
    const prior = record(base) ? base : {};
    return Object.fromEntries([...new Set([...Object.keys(local), ...Object.keys(remote)])]
      .map((key) => [key, mergeOpaque(own(prior, key), own(local, key), own(remote, key))])
      .filter(([, value]) => value !== undefined));
  }
  return local === undefined ? remote : local;
}

function matchesKnown(value: unknown, draft: unknown, field: string): boolean {
  if (equal(value, draft)) return true;
  if (!record(value) || !record(draft)) return false;
  return [...new Set([...Object.keys(value), ...Object.keys(draft)])].every((key) =>
    !modelField(field + "." + key) || matchesKnown(own(value, key), own(draft, key), field + "." + key));
}

function fixed(value: unknown, draft: unknown, field: string, ctx: MetadataMerge): unknown {
  if (ctx.validating && !matchesKnown(value, draft, field)) throw new Error("Preserve automatically merged manifest field " + field);
  return value;
}

function mergeMetadata(base: unknown, local: unknown, remote: unknown, field: string, ctx: MetadataMerge, draft: unknown): unknown {
  if (!modelField(field)) return mergeOpaque(base, local, remote);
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
export function mergeText(base: string, local: string, remote: string, temp: string, favor?: "ours" | "theirs"): string | null {
  const inputs = ["local", "base", "remote"].map((name) => path.join(temp, name));
  [local, base, remote].forEach((content, i) => fs.writeFileSync(inputs[i]!, content));
  const result = spawnSync("git", gitCommandArgs(["merge-file", "-p", ...(favor ? ["--" + favor] : ["--diff3"]), ...inputs]), {
    encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (result.status !== null && result.status > 0 && result.status < 128) return null;
  throw new Error("Git could not perform a three-way text merge");
}
