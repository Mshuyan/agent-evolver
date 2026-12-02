import fs from "node:fs";
import path from "node:path";

export { compileDenylistPattern } from "../collect/redactor.js";

export function matchesDenylistPattern(text: string, pattern: RegExp): boolean {
  return text.search(pattern) !== -1;
}

export const REQUIRED_CARD_FIELDS = ["**触发**", "**动作**", "**反模式**", "**自检**"] as const;


export const SECRET_PATTERNS: ReadonlyArray<{ code: string; regex: RegExp; label: string }> = [
  { code: "LEAK_API_KEY", regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/, label: "OpenAI-style API key" },
  { code: "LEAK_GH_TOKEN", regex: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/, label: "GitHub token" },
  { code: "LEAK_AWS_KEY", regex: /\bAKIA[0-9A-Z]{16}\b/, label: "AWS access key" },
  { code: "LEAK_SLACK_TOKEN", regex: /\bxox[baprs]-[A-Za-z0-9-]{12,}/, label: "Slack token" },
  { code: "LEAK_PRIVATE_KEY", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: "PEM private key" },
  { code: "LEAK_BEARER", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i, label: "Bearer credential" },
];

export const PERSONAL_PATH_PATTERNS: ReadonlyArray<{ regex: RegExp; label: string }> = [
  { regex: /\/mnt\/host-[a-z]\//i, label: "host mount path (/mnt/host-*)" },
  { regex: /\/home\/[A-Za-z0-9._-]+\//, label: "personal Linux home path (/home/*)" },
  { regex: /\/Users\/[A-Za-z0-9._-]+\//, label: "personal macOS home path (/Users/*)" },
  { regex: /(?:^|[\s"'`(])[A-Za-z]:[/\\]/, label: "Windows drive path (X:/)" },
];

export function countChineseChars(text: string): number {
  return (text.match(/[\u4e00-\u9fff]/g) || []).length;
}

/** Effective budget limit: manifest may tighten, never loosen, the hard ceiling. */
export function effectiveLimit(manifestLimit: unknown, hardMax: number): number {
  if (typeof manifestLimit !== "number" || !Number.isFinite(manifestLimit)) return hardMax;
  return Math.min(manifestLimit, hardMax);
}

/**
 * Remove fenced code blocks (``` or ~~~) line-safely so card micro-structure
 * checks cannot be forged by code fences. An unclosed fence swallows the rest
 * of the card, which correctly fails the required-field checks.
 */
export function stripCodeFences(text: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join("\n");
}

/** Line-anchored matcher for `- **字段**：内容` (full-width or ASCII colon). */
export function cardFieldRegex(field: string): RegExp {
  const label = field.slice(2, -2);
  return new RegExp(`^[ \\t]*(?:-[ \\t]*)?\\*\\*${label}\\*\\*[ \\t]*[:：][ \\t]*(.*)$`, "m");
}

/** True when `resolved` (absolute) lies outside `rootDir` (absolute). */
export function escapesDir(rootDir: string, resolved: string): boolean {
  const rel = path.relative(rootDir, resolved);
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel);
}

/**
 * Detect symlinks along `skill.path` (or at the final file) that point outside
 * packDir. Lexical containment is checked against resolvedPackDir; existing
 * targets are additionally verified via realpath.
 */
export function skillSymlinkEscapes(packDir: string, resolvedSkillPath: string): boolean {
  const resolvedPackDir = path.resolve(packDir);
  let packReal = resolvedPackDir;
  try {
    packReal = fs.realpathSync(resolvedPackDir);
  } catch {
    // packDir itself unreadable; fall back to lexical containment.
  }

  const rel = path.relative(resolvedPackDir, resolvedSkillPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return true;

  let cur = resolvedPackDir;
  for (const part of rel.split(path.sep)) {
    if (!part) continue;
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break; // Missing component: MISSING_SKILL_FILE covers it.
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try {
        target = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
      } catch {
        return true; // Unreadable link: treat as unsafe.
      }
      if (escapesDir(resolvedPackDir, target)) return true;
      if (fs.existsSync(target)) {
        try {
          if (escapesDir(packReal, fs.realpathSync(target))) return true;
        } catch {
          return true;
        }
      }
    }
  }

  if (fs.existsSync(resolvedSkillPath)) {
    try {
      if (escapesDir(packReal, fs.realpathSync(resolvedSkillPath))) return true;
    } catch {
      return true;
    }
  }
  return false;
}
