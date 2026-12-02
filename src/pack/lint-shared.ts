import fs from "node:fs";
import path from "node:path";
import { compileDenylistPattern } from "../collect/redactor.js";
import type { LintIssue } from "../types.js";
import { parseSkillFrontmatter } from "../utils/yaml.js";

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

export const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const VALID_PRINCIPLE_STATUSES = new Set(["active", "probation", "deprecated"]);

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type LintScope = "global" | "project";

/** Global and project lint deliberately differ on malformed (not just empty) fields. */
export function validateMicroCardFields(
  body: string,
  id: string,
  file: string,
  scope: LintScope,
  issues: LintIssue[],
): void {
  const visibleBody = stripCodeFences(body);
  for (const field of REQUIRED_CARD_FIELDS) {
    const match = cardFieldRegex(field).exec(visibleBody);
    const missing = scope === "global" ? !visibleBody.includes(field) : !match;
    if (missing) {
      issues.push({
        severity: "error",
        code: "CORE_MISSING_CARD_FIELD",
        file,
        message: scope === "global"
          ? `Principle ${id} is missing required micro-card field ${field} (outside code fences)`
          : `${id} is missing required field ${field} outside fenced code blocks`,
      });
    } else if (!match?.[1]?.trim()) {
      issues.push({
        severity: "error",
        code: "CORE_EMPTY_CARD_FIELD",
        file,
        message: scope === "global"
          ? `Principle ${id} micro-card field ${field} has empty content after the colon`
          : `${id} field ${field} must have non-empty content`,
      });
    }
  }
}

export function validateSkillFrontmatter(
  markdown: string,
  expectedName: string,
  file: string,
  scope: LintScope,
  issues: LintIssue[],
): void {
  const parsed = parseSkillFrontmatter(markdown);
  if (!parsed) {
    issues.push({
      severity: "error",
      code: "MISSING_SKILL_FRONTMATTER",
      file,
      message: `SKILL.md is missing valid YAML frontmatter: ${file}`,
    });
    return;
  }

  const sortedKeys = [...parsed.keys].sort();
  if (
    sortedKeys.length !== 2 ||
    sortedKeys[0] !== "description" ||
    sortedKeys[1] !== "name"
  ) {
    issues.push({
      severity: "error",
      code: "INVALID_SKILL_FRONTMATTER_KEYS",
      file,
      message: `SKILL.md frontmatter must contain strictly [name, description]; found [${parsed.keys.join(", ")}]`,
    });
  }
  if (parsed.fields.name !== expectedName) {
    issues.push({
      severity: "error",
      code: "SKILL_NAME_MISMATCH",
      file,
      message: scope === "global"
        ? `SKILL.md frontmatter name "${parsed.fields.name ?? ""}" must match directory "${expectedName}"`
        : `SKILL.md name "${parsed.fields.name ?? ""}" does not match manifest "${expectedName}"`,
    });
  }
  if (!parsed.fields.description || parsed.fields.description.trim().length < 10) {
    issues.push({
      severity: "error",
      code: "SKILL_EMPTY_DESCRIPTION",
      file,
      message: `SKILL.md description is empty or too brief in ${file}`,
    });
  }
}

const BUILTIN_FORBIDDEN_WORD_RE =
  /\b(maven|javabean|dao|dto|chrome|pod|docker|paseo)\b/i;

/** RFC1918 private IPv4 ranges (10/8, 192.168/16, 172.16/12). */
const PRIVATE_IPV4_RE =
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/;

/** IPv6 ULA (fc00::/7), link-local (fe80::/10) and loopback (::1). */
const PRIVATE_IPV6_RE =
  /\b(?:[fF][cCdD][0-9a-fA-F]{2}|[fF][eE][89aAbB][0-9a-fA-F]):(?:[0-9a-fA-F]{0,4}:){1,6}[0-9a-fA-F]{1,4}\b|(?:^|[\s"'`(=])::1(?:$|[\s"'`),;])/;

const SYSTEM_PATH_RE = /\/(?:root|opt|tmp)\//;
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9.$_-]+/;
const INTERNAL_DOMAIN_RE = /\b[A-Za-z0-9][A-Za-z0-9-]*\.(?:internal|local|corp|lan)\b/i;

const NETWORK_LEAK_PATTERNS: Array<{ code: string; regex: RegExp; label: string }> = [
  { code: "LEAK_PRIVATE_IP", regex: PRIVATE_IPV4_RE, label: "private IPv4 address" },
  { code: "LEAK_PRIVATE_IP", regex: PRIVATE_IPV6_RE, label: "private/loopback IPv6 address" },
  { code: "LEAK_SYSTEM_PATH", regex: SYSTEM_PATH_RE, label: "system path (/root/, /opt/, /tmp/)" },
  { code: "LEAK_UNC_PATH", regex: UNC_PATH_RE, label: "UNC network path (\\\\server\\share)" },
  {
    code: "LEAK_INTERNAL_DOMAIN",
    regex: INTERNAL_DOMAIN_RE,
    label: "internal domain (*.internal / *.local / *.corp / *.lan)",
  },
];

interface PackLeakageOptions {
  scope: LintScope;
  extraDenylist?: string[];
  checkForbiddenTerms?: boolean;
  checkNetworkLeaks?: boolean;
}

/** Compile the custom list once, then scan files in the caller's existing order. */
export function scanPackLeakage(
  sources: Iterable<{ file: string; text: string }>,
  issues: LintIssue[],
  options: PackLeakageOptions,
): void {
  const { scope, checkForbiddenTerms, checkNetworkLeaks } = options;
  const extraMatchers = (options.extraDenylist ?? [])
    .filter(Boolean)
    .map((term) => ({ term, re: compileDenylistPattern(term) }));

  for (const { file, text } of sources) {
    for (const { code, regex, label } of SECRET_PATTERNS) {
      if (regex.test(text)) {
        issues.push({
          severity: "error",
          code,
          file,
          message: scope === "global"
            ? `Detected potential ${label} in ${file}`
            : `Secret leakage detected (${label}) in ${file}`,
        });
      }
    }

    const forbiddenWord = checkForbiddenTerms ? BUILTIN_FORBIDDEN_WORD_RE.exec(text) : null;
    if (forbiddenWord) {
      issues.push({
        severity: "error",
        code: "LEAK_FORBIDDEN_TERM",
        file,
        message: `Detected forbidden tool/stack-specific term "${forbiddenWord[0]}" in ${file}`,
      });
    }

    for (const { regex, label } of PERSONAL_PATH_PATTERNS) {
      if (regex.test(text)) {
        issues.push({
          severity: "error",
          code: "LEAK_PERSONAL_PATH",
          file,
          message: scope === "global"
            ? `Detected ${label} in ${file}`
            : `Personal path leakage detected (${label}) in ${file}`,
        });
      }
    }

    if (checkNetworkLeaks) {
      for (const np of NETWORK_LEAK_PATTERNS) {
        if (np.regex.test(text)) {
          issues.push({
            severity: "error",
            code: np.code,
            file,
            message: `Detected ${np.label} in ${file}`,
          });
        }
      }
    }

    for (const { term, re } of extraMatchers) {
      if (matchesDenylistPattern(text, re)) {
        issues.push({
          severity: "error",
          code: "LEAK_CUSTOM_DENYLIST",
          file,
          message: scope === "global"
            ? `Detected custom denylist term "${term}" in ${file}`
            : `Matched custom denylist pattern "${term}" in ${file}`,
        });
      }
    }
  }
}
