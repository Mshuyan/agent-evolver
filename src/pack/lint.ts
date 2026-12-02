import fs from "node:fs";
import path from "node:path";
import type { CoreBudget, LintIssue, LintResult, PackManifest } from "../types.js";
import { listFilesRecursive } from "../utils/fs.js";
import { parseSemverTuple } from "../utils/git.js";
import { parseSkillFrontmatter } from "../utils/yaml.js";

const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PRINCIPLE_HEADING_RE = /^### (P-[A-Z]+-\d{2})\s+(.+)$/gm;
const REQUIRED_CARD_FIELDS = ["**触发**", "**动作**", "**反模式**", "**自检**"] as const;

/**
 * Non-bypassable hard ceilings for the always-on CORE.md charter. A manifest
 * may declare *stricter* budgets, but never looser ones: the effective limit
 * is always `Math.min(manifestLimit ?? HARD_MAX, HARD_MAX)`, and any manifest
 * budget above the hard ceiling is itself a lint error.
 */
export const HARD_MAX_CHINESE_CHARS = 2200;
export const HARD_MAX_PRINCIPLES = 15;
export const HARD_MAX_BYTES = 12000;
export const HARD_MAX_PRINCIPLE_CHINESE_CHARS = 140;

const SECRET_PATTERNS: Array<{ code: string; regex: RegExp; label: string }> = [
  { code: "LEAK_API_KEY", regex: /\bsk-[A-Za-z0-9_-]{16,}\b/, label: "OpenAI-style API key" },
  { code: "LEAK_GH_TOKEN", regex: /\bgh[pou]_[A-Za-z0-9]{16,}\b/, label: "GitHub token" },
  { code: "LEAK_AWS_KEY", regex: /\bAKIA[0-9A-Z]{16}\b/, label: "AWS access key" },
  {
    code: "LEAK_PRIVATE_KEY",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    label: "PEM private key",
  },
  {
    code: "LEAK_BEARER",
    regex: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/,
    label: "Bearer credential",
  },
];

const BUILTIN_FORBIDDEN_WORD_RE =
  /\b(maven|javabean|dao|dto|chrome|pod|docker|paseo)\b/i;

const PERSONAL_PATH_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\/mnt\/host-[a-z]\//i, label: "host mount path (/mnt/host-*)" },
  { regex: /\/home\/[A-Za-z0-9._-]+\//, label: "personal Linux home path (/home/*)" },
  { regex: /\/Users\/[A-Za-z0-9._-]+\//, label: "personal macOS home path (/Users/*)" },
  { regex: /(?:^|[\s"'`(])[A-Za-z]:[/\\]/, label: "Windows drive path (X:/)" },
];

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

const VALID_PRINCIPLE_STATUSES = new Set(["active", "probation", "deprecated"]);

export interface LintOptions {
  extraDenylist?: string[];
}

export function countChineseChars(text: string): number {
  return (text.match(/[\u4e00-\u9fff]/g) || []).length;
}

/** Effective budget limit: manifest may tighten, never loosen, the hard ceiling. */
function effectiveLimit(manifestLimit: unknown, hardMax: number): number {
  if (typeof manifestLimit !== "number" || !Number.isFinite(manifestLimit)) return hardMax;
  return Math.min(manifestLimit, hardMax);
}

/** Valid ISO date string: date-only (YYYY-MM-DD) or full ISO-8601 timestamp. */
function isValidIsoDateString(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (
    !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value)
  ) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

/**
 * Remove fenced code blocks (``` or ~~~) line-safely so card micro-structure
 * checks cannot be forged by code fences. An unclosed fence swallows the rest
 * of the card, which correctly fails the required-field checks.
 */
function stripCodeFences(text: string): string {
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
function cardFieldRegex(field: string): RegExp {
  const label = field.slice(2, -2);
  return new RegExp(`^[ \\t]*(?:-[ \\t]*)?\\*\\*${label}\\*\\*[ \\t]*[:：][ \\t]*(.*)$`, "m");
}

/** True when `resolved` (absolute) lies outside `rootDir` (absolute). */
function escapesDir(rootDir: string, resolved: string): boolean {
  const rel = path.relative(rootDir, resolved);
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel);
}

/**
 * Detect symlinks along `skill.path` (or at the final file) that point outside
 * packDir. Lexical containment is checked against resolvedPackDir; existing
 * targets are additionally verified via realpath.
 */
function skillSymlinkEscapes(packDir: string, resolvedSkillPath: string): boolean {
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

/**
 * Compile a custom denylist entry, semantically consistent with redactor.ts:
 * - `/regex/flags` form is parsed as an explicit regular expression;
 * - any other string is first tried as a regex source, and when invalid falls
 *   back to case-insensitive literal matching.
 */
function compileDenylistPattern(pattern: string): RegExp {
  const slashForm = /^\/([\s\S]+)\/([A-Za-z]*)$/.exec(pattern);
  if (slashForm) {
    try {
      return new RegExp(slashForm[1]!, slashForm[2]!);
    } catch {
      return new RegExp(escapeRegex(pattern), "i");
    }
  }
  try {
    return new RegExp(pattern, "i");
  } catch {
    return new RegExp(escapeRegex(pattern), "i");
  }
}

export function lintPack(packDir: string, opts?: LintOptions): LintResult {
  const issues: LintIssue[] = [];
  const corePath = path.join(packDir, "CORE.md");
  const manifestPath = path.join(packDir, "manifest.json");
  const changelogPath = path.join(packDir, "CHANGELOG.md");

  for (const [label, filePath] of [
    ["CORE.md", corePath],
    ["manifest.json", manifestPath],
    ["CHANGELOG.md", changelogPath],
  ] as const) {
    if (!fs.existsSync(filePath)) {
      issues.push({
        severity: "error",
        code: "MISSING_REQUIRED_FILE",
        file: label,
        message: `Missing required methodology pack file: ${label}`,
      });
    }
  }

  let manifest: PackManifest | null = null;
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as PackManifest;
    } catch (err) {
      issues.push({
        severity: "error",
        code: "INVALID_MANIFEST_JSON",
        file: "manifest.json",
        message: `Failed to parse manifest.json: ${(err as Error).message}`,
      });
    }
  }

  const skillNames = new Set<string>();
  if (manifest && Array.isArray(manifest.skills)) {
    for (const skill of manifest.skills) {
      if (skill && typeof skill.name === "string" && skill.name.length > 0) {
        skillNames.add(skill.name);
      }
    }
  }

  if (manifest) {
    if (manifest.schemaVersion !== 1) {
      issues.push({
        severity: "error",
        code: "INVALID_SCHEMA_VERSION",
        file: "manifest.json",
        message: `Expected schemaVersion 1, got ${String(manifest.schemaVersion)}`,
      });
    }
    if (!manifest.packVersion || parseSemverTuple(manifest.packVersion) === null) {
      issues.push({
        severity: "error",
        code: "INVALID_PACK_VERSION",
        file: "manifest.json",
        message: `Invalid semver packVersion: ${String(manifest.packVersion)}`,
      });
    }
    if (!isValidIsoDateString(manifest.updatedAt)) {
      issues.push({
        severity: "error",
        code: "INVALID_MANIFEST_UPDATED_AT",
        file: "manifest.json",
        message: `manifest.updatedAt must be a valid ISO date string, got ${JSON.stringify(manifest.updatedAt)}`,
      });
    }
    if (!Array.isArray(manifest.principles)) {
      issues.push({
        severity: "error",
        code: "INVALID_PRINCIPLES_ARRAY",
        file: "manifest.json",
        message: "manifest.principles must be an array",
      });
    }
    if (!Array.isArray(manifest.skills)) {
      issues.push({
        severity: "error",
        code: "INVALID_SKILLS_ARRAY",
        file: "manifest.json",
        message: "manifest.skills must be an array",
      });
    }

    // Hard-ceiling governance: a manifest budget may tighten but never loosen.
    const budget = manifest.coreBudget as Partial<CoreBudget> | null | undefined;
    if (budget) {
      const ceilings: Array<[keyof CoreBudget, number, string]> = [
        ["maxChineseChars", HARD_MAX_CHINESE_CHARS, "coreBudget.maxChineseChars"],
        ["maxPrinciples", HARD_MAX_PRINCIPLES, "coreBudget.maxPrinciples"],
        ["maxBytes", HARD_MAX_BYTES, "coreBudget.maxBytes"],
      ];
      for (const [key, hardMax, label] of ceilings) {
        const value: unknown = budget[key];
        if (value === undefined) continue;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
          issues.push({
            severity: "error",
            code: "INVALID_CORE_BUDGET",
            file: "manifest.json",
            message: `${label} must be a non-negative finite number, got ${JSON.stringify(value)}`,
          });
        } else if (value > hardMax) {
          issues.push({
            severity: "error",
            code: "BUDGET_CEILING_EXCEEDED",
            file: "manifest.json",
            message: `${label}=${value} exceeds non-bypassable hard ceiling ${hardMax}`,
          });
        }
      }
    }

    // Per-principle schema, duplicate IDs, and playbook cross-reference.
    if (Array.isArray(manifest.principles)) {
      const seenIds = new Set<string>();
      for (const p of manifest.principles) {
        if (!p || typeof p !== "object") {
          issues.push({
            severity: "error",
            code: "INVALID_PRINCIPLE_ENTRY",
            file: "manifest.json",
            message: "manifest.principles entries must be objects",
          });
          continue;
        }
        const pid = typeof p.id === "string" ? p.id : "";
        if (!pid) {
          issues.push({
            severity: "error",
            code: "INVALID_PRINCIPLE_ENTRY",
            file: "manifest.json",
            message: `manifest.principles entry has missing/invalid id: ${JSON.stringify(p.id)}`,
          });
        } else if (seenIds.has(pid)) {
          issues.push({
            severity: "error",
            code: "MANIFEST_DUPLICATE_PRINCIPLE_ID",
            file: "manifest.json",
            message: `Duplicate principle id "${pid}" in manifest.json`,
          });
        } else {
          seenIds.add(pid);
        }
        if (typeof p.title !== "string" || p.title.trim().length === 0) {
          issues.push({
            severity: "error",
            code: "INVALID_PRINCIPLE_ENTRY",
            file: "manifest.json",
            message: `Principle ${pid || "(unknown)"} has missing/invalid title`,
          });
        }
        if (!VALID_PRINCIPLE_STATUSES.has(p.status)) {
          issues.push({
            severity: "error",
            code: "INVALID_PRINCIPLE_STATUS",
            file: "manifest.json",
            message: `Principle ${pid || "(unknown)"} has invalid status ${JSON.stringify(p.status)}; expected active|probation|deprecated`,
          });
        }
        if (typeof p.domain !== "string" || p.domain.trim().length === 0) {
          issues.push({
            severity: "error",
            code: "INVALID_PRINCIPLE_DOMAIN",
            file: "manifest.json",
            message: `Principle ${pid || "(unknown)"} has empty/invalid domain`,
          });
        }
        const playbook = p.playbook as string | null | undefined;
        if (playbook !== undefined && playbook !== null && playbook !== "") {
          if (typeof playbook !== "string" || !skillNames.has(playbook)) {
            issues.push({
              severity: "error",
              code: "UNKNOWN_PRINCIPLE_PLAYBOOK",
              file: "manifest.json",
              message: `Principle ${pid || "(unknown)"} references playbook ${JSON.stringify(playbook)} not listed in manifest.skills`,
            });
          }
        }
      }
    }
  }

  let chineseChars = 0;
  let coreBytes = 0;
  let principleCount = 0;

  if (fs.existsSync(corePath)) {
    const coreText = fs.readFileSync(corePath, "utf8");
    chineseChars = countChineseChars(coreText);
    coreBytes = Buffer.byteLength(coreText, "utf8");

    const maxChinese = effectiveLimit(manifest?.coreBudget?.maxChineseChars, HARD_MAX_CHINESE_CHARS);
    const maxPrinciples = effectiveLimit(manifest?.coreBudget?.maxPrinciples, HARD_MAX_PRINCIPLES);
    const maxBytes = effectiveLimit(manifest?.coreBudget?.maxBytes, HARD_MAX_BYTES);

    if (chineseChars > maxChinese) {
      issues.push({
        severity: "error",
        code: "CORE_CHINESE_BUDGET_EXCEEDED",
        file: "CORE.md",
        message: `CORE.md Chinese character count ${chineseChars} exceeds limit ${maxChinese}`,
      });
    }
    if (coreBytes > maxBytes) {
      issues.push({
        severity: "error",
        code: "CORE_BYTE_BUDGET_EXCEEDED",
        file: "CORE.md",
        message: `CORE.md UTF-8 size ${coreBytes} exceeds limit ${maxBytes}`,
      });
    }

    const coreCards = [...coreText.matchAll(PRINCIPLE_HEADING_RE)].map((m) => ({
      id: m[1]!,
      title: m[2]!.trim(),
    }));
    principleCount = coreCards.length;

    if (principleCount === 0) {
      issues.push({
        severity: "error",
        code: "CORE_NO_PRINCIPLES",
        file: "CORE.md",
        message: "CORE.md contains zero structured ### P-<DOMAIN>-<NN> principles",
      });
    }
    if (principleCount > maxPrinciples) {
      issues.push({
        severity: "error",
        code: "CORE_PRINCIPLE_COUNT_EXCEEDED",
        file: "CORE.md",
        message: `CORE.md principle count ${principleCount} exceeds limit ${maxPrinciples}`,
      });
    }

    // Duplicate principle IDs inside CORE.md.
    const coreIdCounts = new Map<string, number>();
    for (const c of coreCards) {
      coreIdCounts.set(c.id, (coreIdCounts.get(c.id) ?? 0) + 1);
    }
    for (const [pid, count] of coreIdCounts) {
      if (count > 1) {
        issues.push({
          severity: "error",
          code: "CORE_DUPLICATE_PRINCIPLE_ID",
          file: "CORE.md",
          message: `Duplicate principle id "${pid}" appears ${count} times in CORE.md`,
        });
      }
    }

    // Per-card micro-structure, non-empty fields (outside code fences), and
    // per-principle Chinese-character hard budget (heading excluded).
    const sections = coreText.split(/^### /m).slice(1);
    for (const sec of sections) {
      const nl = sec.indexOf("\n");
      const firstLine = nl === -1 ? sec : sec.slice(0, nl);
      const idMatch = /^(P-[A-Z]+-\d{2})\b/.exec(firstLine);
      if (!idMatch) continue;
      const pid = idMatch[1]!;
      const body = nl === -1 ? "" : sec.slice(nl + 1);

      const bodyChineseChars = countChineseChars(body);
      if (bodyChineseChars > HARD_MAX_PRINCIPLE_CHINESE_CHARS) {
        issues.push({
          severity: "error",
          code: "PRINCIPLE_CHINESE_BUDGET_EXCEEDED",
          file: "CORE.md",
          message: `Principle ${pid} body has ${bodyChineseChars} Chinese characters, exceeding per-principle hard limit ${HARD_MAX_PRINCIPLE_CHINESE_CHARS}`,
        });
      }

      const visibleBody = stripCodeFences(body);
      for (const field of REQUIRED_CARD_FIELDS) {
        if (!visibleBody.includes(field)) {
          issues.push({
            severity: "error",
            code: "CORE_MISSING_CARD_FIELD",
            file: "CORE.md",
            message: `Principle ${pid} is missing required micro-card field ${field} (outside code fences)`,
          });
          continue;
        }
        const m = cardFieldRegex(field).exec(visibleBody);
        if (!m || !m[1] || m[1].trim().length === 0) {
          issues.push({
            severity: "error",
            code: "CORE_EMPTY_CARD_FIELD",
            file: "CORE.md",
            message: `Principle ${pid} micro-card field ${field} has empty content after the colon`,
          });
        }
      }
    }

    // 1-to-1 ID & title check against manifest.json
    if (manifest && Array.isArray(manifest.principles)) {
      const manifestPairs = manifest.principles
        .filter((p) => p && typeof p.id === "string" && typeof p.title === "string")
        .map((p) => ({ id: p.id, title: p.title.trim() }));
      const coreSet = new Map(coreCards.map((c) => [c.id, c.title]));
      const manifestSet = new Map(manifestPairs.map((m) => [m.id, m.title]));

      for (const c of coreCards) {
        if (!manifestSet.has(c.id)) {
          issues.push({
            severity: "error",
            code: "PRINCIPLE_ID_MISMATCH",
            file: "CORE.md",
            message: `Principle ${c.id} in CORE.md is missing from manifest.json`,
          });
        } else if (manifestSet.get(c.id) !== c.title) {
          issues.push({
            severity: "error",
            code: "PRINCIPLE_TITLE_MISMATCH",
            file: "CORE.md",
            message: `Title mismatch for ${c.id}: CORE.md="${c.title}" vs manifest.json="${manifestSet.get(c.id)}"`,
          });
        }
      }
      for (const m of manifestPairs) {
        if (!coreSet.has(m.id)) {
          issues.push({
            severity: "error",
            code: "PRINCIPLE_ID_MISMATCH",
            file: "manifest.json",
            message: `Principle ${m.id} in manifest.json is missing from CORE.md`,
          });
        }
      }
    }
  }

  // Skills validation (both manifest-listed and all files under skills/)
  const listedSkills = new Map<string, string>();
  if (manifest && Array.isArray(manifest.skills)) {
    for (const skill of manifest.skills) {
      if (!skill || typeof skill !== "object") {
        issues.push({
          severity: "error",
          code: "INVALID_SKILL_ENTRY",
          file: "manifest.json",
          message: "manifest.skills entries must be objects",
        });
        continue;
      }
      if (typeof skill.name !== "string" || skill.name.length === 0) {
        issues.push({
          severity: "error",
          code: "INVALID_SKILL_ENTRY",
          file: "manifest.json",
          message: `manifest.skills entry has missing/invalid name: ${JSON.stringify(skill.name)}`,
        });
        continue;
      }
      if (typeof skill.path !== "string" || skill.path.length === 0) {
        issues.push({
          severity: "error",
          code: "INVALID_SKILL_ENTRY",
          file: "manifest.json",
          message: `Skill "${skill.name}" has missing/invalid path`,
        });
        continue;
      }
      listedSkills.set(skill.name, skill.path);

      const resolved = path.resolve(packDir, skill.path);
      if (escapesDir(path.resolve(packDir), resolved)) {
        issues.push({
          severity: "error",
          code: "SKILL_PATH_ESCAPE",
          file: skill.path,
          message: `Skill "${skill.name}" path escapes pack directory: ${skill.path}`,
        });
        continue;
      }
      if (skillSymlinkEscapes(packDir, resolved)) {
        issues.push({
          severity: "error",
          code: "SKILL_SYMLINK_ESCAPE",
          file: skill.path,
          message: `Skill "${skill.name}" path resolves through a symlink pointing outside packDir: ${skill.path}`,
        });
        continue;
      }
      if (!fs.existsSync(resolved)) {
        issues.push({
          severity: "error",
          code: "MISSING_SKILL_FILE",
          file: skill.path,
          message: `Skill listed in manifest.json does not exist: ${skill.path}`,
        });
      }
    }
  }

  const skillsRoot = path.join(packDir, "skills");
  let skillCount = 0;
  if (fs.existsSync(skillsRoot)) {
    for (const ent of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      let isDir = ent.isDirectory();
      if (ent.isSymbolicLink()) {
        const linkTarget = path.resolve(
          skillsRoot,
          fs.readlinkSync(path.join(skillsRoot, ent.name))
        );
        if (escapesDir(path.resolve(packDir), linkTarget)) {
          issues.push({
            severity: "error",
            code: "SKILL_SYMLINK_ESCAPE",
            file: path.join("skills", ent.name),
            message: `Skill entry "${ent.name}" is a symlink pointing outside packDir`,
          });
          continue;
        }
        isDir = fs.existsSync(linkTarget) && fs.statSync(linkTarget).isDirectory();
      }
      if (!isDir) continue;
      skillCount++;
      const dirName = ent.name;
      const relPath = path.join("skills", dirName, "SKILL.md");
      const skillFile = path.join(skillsRoot, dirName, "SKILL.md");

      if (!KEBAB_CASE_RE.test(dirName)) {
        issues.push({
          severity: "error",
          code: "INVALID_SKILL_DIR_NAME",
          file: relPath,
          message: `Skill directory "${dirName}" must be lowercase kebab-case`,
        });
      }
      if (!fs.existsSync(skillFile)) {
        issues.push({
          severity: "error",
          code: "MISSING_SKILL_MD",
          file: relPath,
          message: `Skill directory missing SKILL.md: ${relPath}`,
        });
        continue;
      }

      if (manifest && !listedSkills.has(dirName)) {
        issues.push({
          severity: "error",
          code: "UNLISTED_SKILL",
          file: relPath,
          message: `Skill "${dirName}" exists on disk but is not listed in manifest.json`,
        });
      }

      const parsed = parseSkillFrontmatter(fs.readFileSync(skillFile, "utf8"));
      if (!parsed) {
        issues.push({
          severity: "error",
          code: "MISSING_SKILL_FRONTMATTER",
          file: relPath,
          message: `SKILL.md is missing valid YAML frontmatter: ${relPath}`,
        });
        continue;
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
          file: relPath,
          message: `SKILL.md frontmatter must contain strictly [name, description]; found [${parsed.keys.join(", ")}]`,
        });
      }
      if (parsed.fields.name !== dirName) {
        issues.push({
          severity: "error",
          code: "SKILL_NAME_MISMATCH",
          file: relPath,
          message: `SKILL.md frontmatter name "${parsed.fields.name ?? ""}" must match directory "${dirName}"`,
        });
      }
      if (!parsed.fields.description || parsed.fields.description.trim().length < 10) {
        issues.push({
          severity: "error",
          code: "SKILL_EMPTY_DESCRIPTION",
          file: relPath,
          message: `SKILL.md description is empty or too brief in ${relPath}`,
        });
      }
    }
  }

  // Zero-leakage scan across all non-.git files in packDir
  const extraMatchers = (opts?.extraDenylist ?? [])
    .filter(Boolean)
    .map((term) => ({ term, re: compileDenylistPattern(term) }));

  for (const absFile of listFilesRecursive(packDir)) {
    const relFile = path.relative(packDir, absFile);
    const content = fs.readFileSync(absFile, "utf8");

    for (const sp of SECRET_PATTERNS) {
      if (sp.regex.test(content)) {
        issues.push({
          severity: "error",
          code: sp.code,
          file: relFile,
          message: `Detected potential ${sp.label} in ${relFile}`,
        });
      }
    }

    const forbiddenWord = BUILTIN_FORBIDDEN_WORD_RE.exec(content);
    if (forbiddenWord) {
      issues.push({
        severity: "error",
        code: "LEAK_FORBIDDEN_TERM",
        file: relFile,
        message: `Detected forbidden tool/stack-specific term "${forbiddenWord[0]}" in ${relFile}`,
      });
    }

    for (const pp of PERSONAL_PATH_PATTERNS) {
      if (pp.regex.test(content)) {
        issues.push({
          severity: "error",
          code: "LEAK_PERSONAL_PATH",
          file: relFile,
          message: `Detected ${pp.label} in ${relFile}`,
        });
      }
    }

    for (const np of NETWORK_LEAK_PATTERNS) {
      if (np.regex.test(content)) {
        issues.push({
          severity: "error",
          code: np.code,
          file: relFile,
          message: `Detected ${np.label} in ${relFile}`,
        });
      }
    }

    for (const ex of extraMatchers) {
      ex.re.lastIndex = 0;
      if (ex.re.test(content)) {
        issues.push({
          severity: "error",
          code: "LEAK_CUSTOM_DENYLIST",
          file: relFile,
          message: `Detected custom denylist term "${ex.term}" in ${relFile}`,
        });
      }
    }
  }

  return {
    ok: issues.every((i) => i.severity !== "error"),
    issues,
    stats: {
      chineseChars,
      coreBytes,
      principleCount,
      skillCount,
    },
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}