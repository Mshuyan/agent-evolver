import fs from "node:fs";
import path from "node:path";
import type { CoreBudget, LintIssue, LintResult, PackManifest } from "../types.js";
import { listFilesRecursive } from "../utils/fs.js";
import { gitLsTrackedSymlinks, isGitRepo, parseSemverTuple } from "../utils/git.js";
import { isWindows } from "../utils/platform.js";
import { validRevertedVersionRanges } from "./manifest.js";
import {
  countChineseChars,
  effectiveLimit,
  escapesDir,
  KEBAB_CASE_RE,
  scanPackLeakage,
  skillSymlinkEscapes,
  validateMicroCardFields,
  validateSkillFrontmatter,
  VALID_PRINCIPLE_STATUSES,
} from "./lint-shared.js";

export { countChineseChars } from "./lint-shared.js";

const PRINCIPLE_HEADING_RE = /^### (P-[A-Z]+-\d{2})\s+(.+)$/gm;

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

export interface LintOptions {
  gitEnv?: NodeJS.ProcessEnv;
  extraDenylist?: string[];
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

function readLintManifest(manifestPath: string, issues: LintIssue[]): PackManifest | null {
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
  return manifest;
}

function validateManifest(manifest: PackManifest | null, issues: LintIssue[]): void {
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
    if (manifest.revertedVersionRanges !== undefined && !validRevertedVersionRanges(manifest.revertedVersionRanges)) {
      issues.push({
        severity: "error", code: "INVALID_REVERTED_VERSION_RANGES", file: "manifest.json",
        message: "revertedVersionRanges must contain ordered semver bounds (after < before)",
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
}

function validateCore(
  corePath: string,
  manifest: PackManifest | null,
  issues: LintIssue[],
): Omit<LintResult["stats"], "skillCount"> {
  if (!fs.existsSync(corePath)) return { chineseChars: 0, coreBytes: 0, principleCount: 0 };
  const coreText = fs.readFileSync(corePath, "utf8");
  const chineseChars = countChineseChars(coreText);
  const coreBytes = Buffer.byteLength(coreText, "utf8");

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
  const principleCount = coreCards.length;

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

    validateMicroCardFields(body, pid, "CORE.md", "global", issues);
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
  return { chineseChars, coreBytes, principleCount };
}

function validateSkills(packDir: string, manifest: PackManifest | null, issues: LintIssue[], options?: LintOptions): number {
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
  const rejectSkillLink = (file: string) => {
    const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
    issues.push({
      severity: "error",
      code: escapesDir(path.resolve(packDir), target) ? "SKILL_SYMLINK_ESCAPE" : "SKILL_SYMLINK",
      file: path.relative(packDir, file),
      message: "Symbolic links are not allowed inside skills/",
    });
  };
  const scanSkillLinks = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) rejectSkillLink(file);
      else if (entry.isDirectory()) scanSkillLinks(file);
    }
  };
  // On Windows, core.symlinks=false can materialize a Git symlink as text.
  if (isWindows() && isGitRepo(packDir, { env: options?.gitEnv })) {
    for (const rel of gitLsTrackedSymlinks(packDir, { env: options?.gitEnv })) {
      if (rel !== "skills" && !rel.startsWith("skills/")) continue;
      if (fs.lstatSync(path.join(packDir, rel), { throwIfNoEntry: false })?.isFile()) {
        issues.push({
          severity: "error", code: "SKILL_SYMLINK", file: rel,
          message: "Git symlink entries are not allowed inside skills/",
        });
      }
    }
  }
  const skillsStat = fs.lstatSync(skillsRoot, { throwIfNoEntry: false });
  if (skillsStat?.isSymbolicLink()) rejectSkillLink(skillsRoot);
  if (skillsStat?.isDirectory()) {
    scanSkillLinks(skillsRoot);
    for (const ent of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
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
      if (fs.lstatSync(skillFile, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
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

      validateSkillFrontmatter(fs.readFileSync(skillFile, "utf8"), dirName, relPath, "global", issues);
    }
  }
  return skillCount;
}

function* packLeakageSources(packDir: string): Iterable<{ file: string; text: string }> {
  for (const absFile of listFilesRecursive(packDir)) {
    yield { file: path.relative(packDir, absFile), text: fs.readFileSync(absFile, "utf8") };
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

  const manifest = readLintManifest(manifestPath, issues);
  validateManifest(manifest, issues);
  const coreStats = validateCore(corePath, manifest, issues);
  const skillCount = validateSkills(packDir, manifest, issues, opts);
  scanPackLeakage(packLeakageSources(packDir), issues, {
    scope: "global",
    extraDenylist: opts?.extraDenylist,
    checkForbiddenTerms: true,
    checkNetworkLeaks: true,
  });

  return {
    ok: issues.every((i) => i.severity !== "error"),
    issues,
    stats: { ...coreStats, skillCount },
  };
}
