import type { CandidateItem } from "../types.js";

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
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) {
      i++;
      continue;
    }
    const key = kv[1]!;
    const rawVal = kv[2]!.trim();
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

    fields[key] = stripQuotes(rawVal);
    i++;
  }

  return { keys, fields, body };
}

function stripQuotes(val: string): string {
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    return val.slice(1, -1);
  }
  return val;
}

function yamlEscape(val: string): string {
  return JSON.stringify(val);
}

export function stringifyCandidatesYaml(items: CandidateItem[]): string {
  const lines: string[] = ["schemaVersion: 1", "candidates:"];
  if (items.length === 0) {
    lines[1] = "candidates: []";
    return `${lines.join("\n")}\n`;
  }
  for (const item of items) {
    lines.push(`  - mistakeClass: ${yamlEscape(item.mistakeClass)}`);
    lines.push(`    severity: ${yamlEscape(item.severity)}`);
    lines.push(`    occurrences: ${item.occurrences}`);
    lines.push(`    sessionIds:`);
    if (item.sessionIds.length === 0) {
      lines[lines.length - 1] = `    sessionIds: []`;
    } else {
      for (const sid of item.sessionIds) {
        lines.push(`      - ${yamlEscape(sid)}`);
      }
    }
    lines.push(`    firstSeen: ${yamlEscape(item.firstSeen)}`);
    lines.push(`    lastSeen: ${yamlEscape(item.lastSeen)}`);
    lines.push(`    status: ${yamlEscape(item.status)}`);
    lines.push(`    proposedDomain: ${yamlEscape(item.proposedDomain)}`);
    lines.push(`    summary: ${yamlEscape(item.summary)}`);
    if (item.l3RootCause) {
      lines.push(`    l3RootCause: ${yamlEscape(item.l3RootCause)}`);
    }
  }
  return `${lines.join("\n")}\n`;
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
    });
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed === "candidates: []") return [];

    if (/^\s{2}-\s+mistakeClass:\s*(.+)$/.test(line)) {
      flush();
      inSessionIds = false;
      const val = line.replace(/^\s{2}-\s+mistakeClass:\s*/, "");
      current = {
        mistakeClass: parseScalarString(val),
        sessionIds: [],
      };
      continue;
    }

    if (!current) continue;

    if (inSessionIds && /^\s{6}-\s+(.+)$/.test(line)) {
      const val = line.replace(/^\s{6}-\s*/, "");
      current.sessionIds!.push(parseScalarString(val));
      continue;
    }
    inSessionIds = false;

    const propMatch = /^\s{4}([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (!propMatch) continue;
    const key = propMatch[1] ?? "";
    const rawVal = propMatch[2] ?? "";
    if (key === "sessionIds") {
      if (rawVal === "[]") {
        current.sessionIds = [];
      } else {
        current.sessionIds = [];
        inSessionIds = true;
      }
    } else if (key === "occurrences") {
      current.occurrences = Number(rawVal);
    } else if (key === "severity") {
      current.severity = parseScalarString(rawVal) === "high" ? "high" : "normal";
    } else if (key === "status") {
      const s = parseScalarString(rawVal);
      if (s === "observing" || s === "ready" || s === "promoted" || s === "rejected") {
        current.status = s;
      }
    } else if (
      key === "firstSeen" ||
      key === "lastSeen" ||
      key === "proposedDomain" ||
      key === "summary" ||
      key === "l3RootCause"
    ) {
      (current as Record<string, unknown>)[key] = parseScalarString(rawVal);
    }
  }

  flush();
  return items;
}

function parseScalarString(rawVal: string): string {
  const trimmed = rawVal.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return stripQuotes(trimmed);
}
