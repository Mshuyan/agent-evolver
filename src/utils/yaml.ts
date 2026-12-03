import type { CandidateItem } from "../types.js";
import { isDeepStrictEqual } from "node:util";

export interface ParsedFrontmatter {
  keys: string[];
  fields: Record<string, string>;
  body: string;
}

/**
 * Parses top-level YAML frontmatter from a SKILL.md document, tracking exact key names
 * for strict standard compatibility checks (`name` + `description`).
 */
export function parseSkillFrontmatter(markdown: string): ParsedFrontmatter | null {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return null;
  const endMarker = normalized.indexOf("\n---\n", 4);
  if (endMarker === -1) return null;

  const rawFm = normalized.slice(4, endMarker);
  const body = normalized.slice(endMarker + 5);
  const lines = rawFm.split("\n");

  const keys: string[] = [];
  const fields: Record<string, string> = {};

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith("#")) {
      i++;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):(.*)$/.exec(line);
    if (!kv) {
      i++;
      continue;
    }
    const key = kv[1]!;
    const rawVal = stripInlineComment(kv[2]!);
    keys.push(key);

    if (rawVal === ">-" || rawVal === ">" || rawVal === "|-" || rawVal === "|") {
      const folded = rawVal.startsWith(">");
      const blockLines: string[] = [];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i]!;
        if (nextLine.trim() === "" || /^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine.trim());
          i++;
        } else {
          break;
        }
      }
      fields[key] = blockLines
        .filter((l, idx, arr) => l !== "" || (idx > 0 && idx < arr.length - 1))
        .join(folded ? " " : "\n")
        .trim();
      continue;
    }

    fields[key] = decodeScalar(rawVal);
    i++;
  }

  return { keys, fields, body };
}

function stripInlineComment(raw: string): string {
  const first = raw.search(/[^ \t]/);
  const opening = raw[first];
  let quote = opening === '"' || opening === "'" ? opening : undefined;
  for (let i = Math.max(0, first + Number(quote !== undefined)); i < raw.length; i++) {
    const char = raw[i];
    if (quote) {
      if (quote === '"' && char === "\\") i++;
      else if (quote === "'" && char === "'" && raw[i + 1] === "'") i++;
      else if (char === quote) quote = undefined;
    } else if (char === "#" && /[ \t]/.test(raw[i - 1] ?? "")) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

export function stringifyYamlScalar(value: string): string {
  return JSON.stringify(value).replace(/[\u0085\u2028\u2029]/g, (char) =>
    "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")
  );
}

export function stringifyCandidatesYaml(items: CandidateItem[]): string {
  const lines: string[] = ["schemaVersion: 1", "candidates:"];
  if (items.length === 0) {
    lines[1] = "candidates: []";
    return `${lines.join("\n")}\n`;
  }
  for (const item of items) {
    lines.push(`  - mistakeClass: ${stringifyYamlScalar(item.mistakeClass)}`);
    lines.push(`    severity: ${stringifyYamlScalar(item.severity)}`);
    lines.push(`    occurrences: ${item.occurrences}`);
    lines.push(`    sessionIds:`);
    if (item.sessionIds.length === 0) {
      lines[lines.length - 1] = `    sessionIds: []`;
    } else {
      for (const sid of item.sessionIds) {
        lines.push(`      - ${stringifyYamlScalar(sid)}`);
      }
    }
    lines.push(`    firstSeen: ${stringifyYamlScalar(item.firstSeen)}`);
    lines.push(`    lastSeen: ${stringifyYamlScalar(item.lastSeen)}`);
    lines.push(`    status: ${stringifyYamlScalar(item.status)}`);
    lines.push(`    proposedDomain: ${stringifyYamlScalar(item.proposedDomain)}`);
    lines.push(`    summary: ${stringifyYamlScalar(item.summary)}`);
    if (item.l3RootCause) {
      lines.push(`    l3RootCause: ${stringifyYamlScalar(item.l3RootCause)}`);
    }
    if (item.evidenceAfter) lines.push(`    evidenceAfter: ${stringifyYamlScalar(item.evidenceAfter)}`);
  }
  return `${lines.join("\n")}\n`;
}

const candidateKeys = new Set<keyof CandidateItem>([
  "mistakeClass", "severity", "occurrences", "sessionIds", "firstSeen", "lastSeen",
  "status", "proposedDomain", "summary", "l3RootCause", "evidenceAfter",
]);

function splitAtMatches(text: string, starts: number[]): string[] {
  return starts.map((start, index) => text.slice(start, starts[index + 1]));
}

function candidateFields(item: string): Array<{ name: string; raw: string }> {
  const starts = [...item.matchAll(/^(?: {2}- | {4})([^ \t#][^\n]*?):/gm)];
  return splitAtMatches(item, starts.map(({ index }) => index))
    .map((raw, index) => ({ name: starts[index]![1]!, raw }));
}

/** Keep unknown YAML as opaque original text. Only known fields of retained IDs are writable. */
export function patchCandidatesYaml(
  input: string, items: CandidateItem[], stableId: (name: string) => string,
): string {
  const newline = input.includes("\r\n") ? "\r\n" : "\n";
  const source = input.replace(/\r\n/g, "\n");
  const section = /^candidates:[ \t]*(\[\])?([ \t]*(?:#.*)?)$/m.exec(source);
  if (!section) throw new Error("Cannot safely rewrite candidates YAML without a supported candidates section");
  const listStart = section.index + section[0].length + (source[section.index + section[0].length] === "\n" ? 1 : 0);
  const rest = source.slice(listStart);
  const nextRoot = /^[^ \t\r\n#][^\r\n]*:/m.exec(rest);
  const body = rest.slice(0, nextRoot?.index);
  const tail = rest.slice(body.length);
  const starts = [...body.matchAll(/^ {2}- /gm)].map(({ index }) => index);
  const blocks = splitAtMatches(body, starts);
  const original = new Map<string, { raw: string; item: CandidateItem }>();
  for (const raw of blocks) {
    const [item] = parseCandidatesYaml("candidates:\n" + raw);
    if (!item) throw new Error("Cannot safely rewrite an unidentified candidate");
    const id = stableId(item.mistakeClass);
    if (!id || original.has(id)) throw new Error("Cannot safely rewrite duplicate candidate IDs");
    original.set(id, { raw, item });
  }
  const patches = new Map<string, string>();
  for (const item of items) {
    const key = stableId(item.mistakeClass);
    if (!key || patches.has(key)) throw new Error("Cannot save duplicate or empty candidate IDs");
    const canonical = stringifyCandidatesYaml([item]).split("\n").slice(2).join("\n");
    const previous = original.get(key);
    if (!previous) {
      patches.set(key, canonical);
      continue;
    }
    const rendered = new Map(candidateFields(canonical).map(({ name, raw }) => [name, raw]));
    const updated = candidateFields(previous.raw).map(({ name, raw }) => {
      const field = name as keyof CandidateItem;
      if (!candidateKeys.has(field) || isDeepStrictEqual(previous.item[field], item[field])) {
        rendered.delete(name);
        return raw;
      }
      const comments = raw.split("\n").slice(1).filter((line) => /^\s*#/.test(line)).map((line) => line + "\n").join("");
      const prefix = raw.startsWith("  - ") ? "  - " : "    ";
      const replacement = (rendered.get(name) ?? "").replace(/^(?: {2}- | {4})/, prefix);
      rendered.delete(name);
      return replacement + comments;
    });
    patches.set(key, updated.join("") + [...rendered].filter(([name]) =>
      !isDeepStrictEqual(previous.item[name as keyof CandidateItem], item[name as keyof CandidateItem]))
      .map(([, raw]) => raw).join(""));
  }
  const ordered = [...new Set([...original.keys(), ...patches.keys()])].map((id) => patches.get(id) ?? "").join("");
  const prefix = body.slice(0, starts[0] ?? body.length);
  const comment = section[2]?.trim();
  const header = (items.length ? "candidates:" : "candidates: []") + (comment ? " " + comment : "");
  return (source.slice(0, section.index) + header + "\n" + prefix + ordered + tail).replaceAll("\n", newline);
}

export function parseCandidatesYaml(raw: string): CandidateItem[] {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const items: CandidateItem[] = [];
  let current: Partial<CandidateItem> | null = null;
  let inSessionIds = false;

  const flush = () => {
    if (!current || !current.mistakeClass) return;
    items.push({
      mistakeClass: current.mistakeClass,
      severity: current.severity === "high" ? "high" : "normal",
      occurrences: current.occurrences ?? 1,
      sessionIds: current.sessionIds ?? [],
      firstSeen: current.firstSeen ?? new Date(0).toISOString(),
      lastSeen: current.lastSeen ?? new Date(0).toISOString(),
      status: current.status ?? "observing",
      proposedDomain: current.proposedDomain ?? "diagnosis",
      summary: current.summary ?? "",
      l3RootCause: current.l3RootCause,
      ...(current.evidenceAfter ? { evidenceAfter: current.evidenceAfter } : {}),
    });
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const candidatesHeader = /^candidates:(.*)$/.exec(line);
    if (candidatesHeader && stripInlineComment(candidatesHeader[1]!) === "[]") return [];

    const itemMatch = /^[ \t]{2}-[ \t]+([A-Za-z0-9_]+):(.*)$/.exec(line);
    if (itemMatch) {
      flush();
      current = {};
      inSessionIds = false;
    }

    if (!current) continue;

    const sessionMatch = inSessionIds && /^[ \t]{6}-([ \t].*)$/.exec(line);
    if (sessionMatch) {
      const val = stripInlineComment(sessionMatch[1]!);
      if (val) current.sessionIds!.push(decodeScalar(val));
      continue;
    }
    inSessionIds = false;

    const propMatch = itemMatch ?? /^[ \t]{4}([A-Za-z0-9_]+):(.*)$/.exec(line);
    if (!propMatch) continue;
    const key = propMatch[1] ?? "";
    const rawVal = stripInlineComment(propMatch[2] ?? "");
    const value = decodeScalar(rawVal);
    if (key === "sessionIds") {
      current.sessionIds = [];
      inSessionIds = rawVal === "";
    } else if (key === "occurrences") {
      const count = /^\d+$/.test(value) ? Number.parseInt(value, 10) : NaN;
      current.occurrences = Number.isSafeInteger(count) ? count : 0;
    } else if (key === "severity") {
      current.severity = value === "high" ? "high" : "normal";
    } else if (key === "status") {
      if (value === "observing" || value === "ready" || value === "promoted" || value === "rejected") {
        current.status = value;
      }
    } else if (
      key === "firstSeen" ||
      key === "lastSeen" ||
      key === "proposedDomain" ||
      key === "summary" ||
      key === "l3RootCause" ||
      key === "evidenceAfter" ||
      key === "mistakeClass"
    ) {
      current[key] = value;
    }
  }

  flush();
  return items;
}

function decodeScalar(trimmed: string): string {
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}
