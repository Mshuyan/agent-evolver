import fs from "node:fs";
import path from "node:path";
import type { LintIssue, LintResult, ProjectPackManifest } from "../../types.js";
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
} from "../lint-shared.js";
import type { ParsedCoreCard } from "../manifest.js";
import {
  extractProjectBlockBody,
  PROJECT_HARD_MAX_BYTES,
  PROJECT_HARD_MAX_CHINESE_CHARS,
  PROJECT_HARD_MAX_PRINCIPLES,
  PROJECT_HARD_MAX_PRINCIPLE_CHINESE_CHARS,
  PROJECT_MANAGED_SKILL_PREFIX,
  PROJECT_PRINCIPLE_ID_RE,
  readProjectManifest,
} from "./manifest.js";

function readProjectLintInput(resolvedRoot: string, isStagingLayout: boolean, issues: LintIssue[]) {
  const manifestPath = isStagingLayout
    ? path.join(resolvedRoot, "manifest.json")
    : path.join(resolvedRoot, ".evolver", "manifest.json");
  const corePath = path.join(resolvedRoot, "CORE.md");
  const agentsMdPath = path.join(resolvedRoot, "AGENTS.md");

  if (!fs.existsSync(manifestPath)) {
    issues.push({
      severity: "error",
      code: "MISSING_REQUIRED_FILE",
      file: path.relative(resolvedRoot, manifestPath) || "manifest.json",
      message: "Missing project manifest.json",
    });
  }

  let charterText = "";
  const charterFileLabel = isStagingLayout ? "CORE.md" : "AGENTS.md";
  if (isStagingLayout) {
    if (!fs.existsSync(corePath)) {
      issues.push({
        severity: "error",
        code: "MISSING_REQUIRED_FILE",
        file: "CORE.md",
        message: "Missing staged project CORE.md",
      });
    } else {
      charterText = fs.readFileSync(corePath, "utf8");
    }
  } else if (fs.existsSync(agentsMdPath)) {
    charterText = extractProjectBlockBody(fs.readFileSync(agentsMdPath, "utf8"));
  }

  let manifest: ProjectPackManifest | null = null;
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = readProjectManifest(manifestPath);
    } catch (err) {
      issues.push({
        severity: "error",
        code: "INVALID_MANIFEST_JSON",
        file: path.relative(resolvedRoot, manifestPath) || "manifest.json",
        message: (err as Error).message,
      });
    }
  }
  return { charterText, charterFileLabel, manifest };
}

function validateProjectBudget(manifest: ProjectPackManifest | null, issues: LintIssue[]) {
  let maxCh = PROJECT_HARD_MAX_CHINESE_CHARS;
  let maxPr = PROJECT_HARD_MAX_PRINCIPLES;
  let maxBytes = PROJECT_HARD_MAX_BYTES;
  if (manifest?.budget) {
    const checks: Array<[string, unknown, number]> = [
      ["maxChineseChars", manifest.budget.maxChineseChars, PROJECT_HARD_MAX_CHINESE_CHARS],
      ["maxPrinciples", manifest.budget.maxPrinciples, PROJECT_HARD_MAX_PRINCIPLES],
      ["maxBytes", manifest.budget.maxBytes, PROJECT_HARD_MAX_BYTES],
    ];
    for (const [key, val, ceiling] of checks) {
      if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
        issues.push({
          severity: "error",
          code: "INVALID_BUDGET_VALUE",
          file: "manifest.json",
          message: `budget.${key} must be a positive finite number`,
        });
      } else if (val > ceiling) {
        issues.push({
          severity: "error",
          code: "BUDGET_CEILING_EXCEEDED",
          file: "manifest.json",
          message: `budget.${key}=${val} exceeds hard ceiling ${ceiling}`,
        });
      }
    }
    maxCh = effectiveLimit(manifest.budget.maxChineseChars, PROJECT_HARD_MAX_CHINESE_CHARS);
    maxPr = effectiveLimit(manifest.budget.maxPrinciples, PROJECT_HARD_MAX_PRINCIPLES);
    maxBytes = effectiveLimit(manifest.budget.maxBytes, PROJECT_HARD_MAX_BYTES);
  }
  return { maxCh, maxPr, maxBytes };
}

function validateProjectCharter(
  charterText: string,
  charterFileLabel: string,
  { maxCh, maxPr, maxBytes }: ReturnType<typeof validateProjectBudget>,
  issues: LintIssue[],
) {
  const chineseChars = countChineseChars(charterText);
  const coreBytes = Buffer.byteLength(charterText, "utf8");
  if (chineseChars > maxCh) {
    issues.push({
      severity: "error",
      code: "PROJECT_CHARTER_CHINESE_BUDGET_EXCEEDED",
      file: charterFileLabel,
      message: `Project charter has ${chineseChars} Chinese chars, exceeding limit ${maxCh}`,
    });
  }
  if (coreBytes > maxBytes) {
    issues.push({
      severity: "error",
      code: "PROJECT_CHARTER_BYTES_EXCEEDED",
      file: charterFileLabel,
      message: `Project charter is ${coreBytes} bytes, exceeding limit ${maxBytes}`,
    });
  }

  // Parse all ### headings (also reject non-PP-* headings inside project charter)
  const parsedCards: ParsedCoreCard[] = [];
  const coreIdsSeen = new Set<string>();
  const coreSections = charterText.split(/^### /m).slice(1);
  for (const sec of coreSections) {
    const nl = sec.indexOf("\n");
    const heading = (nl === -1 ? sec : sec.slice(0, nl)).trim();
    const body = (nl === -1 ? "" : sec.slice(nl + 1)).trim();
    const tokenMatch = /^(\S+)\s+(.+)$/.exec(heading);
    if (!tokenMatch) {
      issues.push({
        severity: "error",
        code: "INVALID_PROJECT_HEADING",
        file: charterFileLabel,
        message: `Malformed project principle heading: "${heading}"`,
      });
      continue;
    }
    const id = tokenMatch[1]!;
    const title = tokenMatch[2]!.trim();
    if (!PROJECT_PRINCIPLE_ID_RE.test(id)) {
      issues.push({
        severity: "error",
        code: "INVALID_PROJECT_PRINCIPLE_ID",
        file: charterFileLabel,
        message: `Project principle ID "${id}" must match PP-<DOMAIN>-<NN>`,
      });
      continue;
    }
    if (coreIdsSeen.has(id)) {
      issues.push({
        severity: "error",
        code: "DUPLICATE_PROJECT_PRINCIPLE_ID",
        file: charterFileLabel,
        message: `Duplicate project principle ID "${id}" in ${charterFileLabel}`,
      });
      continue;
    }
    coreIdsSeen.add(id);
    parsedCards.push({ id, title, body });

    const cardCh = countChineseChars(body);
    if (cardCh > PROJECT_HARD_MAX_PRINCIPLE_CHINESE_CHARS) {
      issues.push({
        severity: "error",
        code: "PRINCIPLE_CHINESE_BUDGET_EXCEEDED",
        file: charterFileLabel,
        message: `${id} body has ${cardCh} Chinese chars, exceeding card limit ${PROJECT_HARD_MAX_PRINCIPLE_CHINESE_CHARS}`,
      });
    }

    validateMicroCardFields(body, id, charterFileLabel, "project", issues);
  }

  if (parsedCards.length > maxPr) {
    issues.push({
      severity: "error",
      code: "PROJECT_PRINCIPLE_COUNT_EXCEEDED",
      file: charterFileLabel,
      message: `Project charter has ${parsedCards.length} principles, exceeding limit ${maxPr}`,
    });
  }
  return { chineseChars, coreBytes, parsedCards };
}

function validateProjectSkills(
  resolvedRoot: string,
  manifest: ProjectPackManifest | null,
  issues: LintIssue[],
) {
  const skillNames = new Set<string>();
  const skillPathsToScan = new Set<string>();
  const maxSkillFileBytes = 512 * 1024;
  const collectSkillFiles = (file: string, ancestors: ReadonlySet<string> = new Set()) => {
    const label = path.relative(resolvedRoot, file);
    if (skillSymlinkEscapes(resolvedRoot, file)) {
      issues.push({ severity: "error", code: "SKILL_SYMLINK_ESCAPE", file: label, message: "Skill entry points outside pack root" });
      return;
    }
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      const real = fs.realpathSync(file);
      if (ancestors.has(real)) {
        issues.push({ severity: "error", code: "SKILL_SYMLINK_CYCLE", file: label, message: "Skill directory contains a symlink cycle" });
        return;
      }
      for (const name of fs.readdirSync(file)) collectSkillFiles(path.join(file, name), new Set([...ancestors, real]));
    } else if (!stat?.isFile()) {
      issues.push({ severity: "error", code: "INVALID_SKILL_FILE", file: label, message: "Skill entry is not a regular file" });
    } else if (stat.size > maxSkillFileBytes) {
      issues.push({ severity: "error", code: "SKILL_FILE_TOO_LARGE", file: label, message: "Skill file exceeds " + maxSkillFileBytes + " bytes" });
    } else {
      skillPathsToScan.add(file);
    }
  };
  if (manifest) {
    for (const sk of manifest.skills) {
      if (skillNames.has(sk.name)) {
        issues.push({ severity: "error", code: "DUPLICATE_SKILL_NAME", file: "manifest.json", message: "Duplicate project skill: " + sk.name });
      }
      skillNames.add(sk.name);
      if (!KEBAB_CASE_RE.test(sk.name)) {
        issues.push({
          severity: "error",
          code: "INVALID_SKILL_NAME",
          file: "manifest.json",
          message: `Skill name "${sk.name}" must be kebab-case`,
        });
      }
      const resolvedSkillPath = path.resolve(resolvedRoot, sk.path);
      if (escapesDir(resolvedRoot, resolvedSkillPath)) {
        issues.push({
          severity: "error",
          code: "SKILL_PATH_ESCAPE",
          file: "manifest.json",
          message: `Skill path "${sk.path}" escapes project pack root`,
        });
        continue;
      }
      if (skillSymlinkEscapes(resolvedRoot, resolvedSkillPath)) {
        issues.push({
          severity: "error",
          code: "SKILL_SYMLINK_ESCAPE",
          file: sk.path,
          message: `Skill path "${sk.path}" contains a symlink pointing outside pack root`,
        });
        continue;
      }
      if (!fs.existsSync(resolvedSkillPath)) {
        issues.push({
          severity: "error",
          code: "MISSING_SKILL_FILE",
          file: sk.path,
          message: `Missing declared project skill file: ${sk.path}`,
        });
      } else {
        collectSkillFiles(path.dirname(resolvedSkillPath));
        if (!skillPathsToScan.has(resolvedSkillPath)) continue;
        validateSkillFrontmatter(fs.readFileSync(resolvedSkillPath, "utf8"), sk.name, sk.path, "project", issues);
      }
    }
  }
  return { skillNames, skillPathsToScan };
}

function validateProjectManifestPrinciples(
  manifest: ProjectPackManifest | null,
  parsedCards: ParsedCoreCard[],
  skillNames: ReadonlySet<string>,
  charterFileLabel: string,
  issues: LintIssue[],
): void {
  if (!manifest) return;
  const manifestIdsSeen = new Set<string>();
  const cardMap = new Map(parsedCards.map((c) => [c.id, c]));
  for (const p of manifest.principles) {
    if (!PROJECT_PRINCIPLE_ID_RE.test(p.id)) {
      issues.push({
        severity: "error",
        code: "INVALID_PROJECT_PRINCIPLE_ID",
        file: "manifest.json",
        message: `Manifest principle ID "${p.id}" must match PP-<DOMAIN>-<NN>`,
      });
    }
    if (manifestIdsSeen.has(p.id)) {
      issues.push({
        severity: "error",
        code: "DUPLICATE_PROJECT_PRINCIPLE_ID",
        file: "manifest.json",
        message: `Duplicate project principle ID "${p.id}" in manifest.json`,
      });
    }
    manifestIdsSeen.add(p.id);
    if (!VALID_PRINCIPLE_STATUSES.has(p.status)) {
      issues.push({
        severity: "error",
        code: "INVALID_PRINCIPLE_STATUS",
        file: "manifest.json",
        message: `${p.id} has invalid status "${String(p.status)}"`,
      });
    }
    if (typeof p.domain !== "string" || p.domain.trim().length === 0) {
      issues.push({
        severity: "error",
        code: "INVALID_PRINCIPLE_DOMAIN",
        file: "manifest.json",
        message: `${p.id} must have a non-empty domain`,
      });
    }
    if (p.playbook && p.playbook.startsWith(PROJECT_MANAGED_SKILL_PREFIX) && !skillNames.has(p.playbook)) {
      issues.push({
        severity: "error",
        code: "UNKNOWN_PRINCIPLE_PLAYBOOK",
        file: "manifest.json",
        message: `${p.id} references unknown project skill playbook "${p.playbook}"`,
      });
    }
    if (p.status !== "deprecated" && !cardMap.has(p.id)) {
      issues.push({
        severity: "error",
        code: "MISSING_CORE_CARD",
        file: charterFileLabel,
        message: `Manifest principle ${p.id} is missing from ${charterFileLabel}`,
      });
    }
  }
  for (const card of parsedCards) {
    if (!manifestIdsSeen.has(card.id)) {
      issues.push({
        severity: "error",
        code: "ORPHAN_CORE_CARD",
        file: charterFileLabel,
        message: `Charter principle ${card.id} is missing from manifest.json`,
      });
    }
  }
}

function* projectLeakageSources(
  resolvedRoot: string,
  charterText: string,
  charterFileLabel: string,
  manifest: ProjectPackManifest | null,
  skillPathsToScan: ReadonlySet<string>,
): Iterable<{ file: string; text: string }> {
  if (charterText) yield { file: charterFileLabel, text: charterText };
  if (manifest) yield { file: "manifest.json", text: JSON.stringify(manifest) };
  for (const skFile of skillPathsToScan) {
    yield { file: path.relative(resolvedRoot, skFile) || skFile, text: fs.readFileSync(skFile, "utf8") };
  }
}

/**
 * Lint either a staging project pack directory (`CORE.md` + `manifest.json`
 * + `skills/`) or a live project repository (`AGENTS.md` managed block +
 * `.evolver/manifest.json` + `.agents/skills/project-*`).
 *
 * Unlike global `lintPack`, project lint intentionally ALLOWS project business
 * terms, tech-stack words, and repo-relative paths while still strictly
 * blocking secrets, personal home/host paths, budget bloat, and malformed cards.
 */
export function lintProjectPack(
  packOrRepoDir: string,
  opts?: { extraDenylist?: string[]; layout?: "auto" | "live" | "staged" }
): LintResult {
  const issues: LintIssue[] = [];
  const resolvedRoot = path.resolve(packOrRepoDir);
  const layout = opts?.layout ?? "auto";
  const isStagingLayout = layout === "staged" ||
    (layout === "auto" && fs.existsSync(path.join(resolvedRoot, "manifest.json")));

  const { charterText, charterFileLabel, manifest } = readProjectLintInput(resolvedRoot, isStagingLayout, issues);
  const budget = validateProjectBudget(manifest, issues);
  const { chineseChars, coreBytes, parsedCards } = validateProjectCharter(charterText, charterFileLabel, budget, issues);
  const { skillNames, skillPathsToScan } = validateProjectSkills(resolvedRoot, manifest, issues);
  validateProjectManifestPrinciples(manifest, parsedCards, skillNames, charterFileLabel, issues);

  // Project packs may contain business terms and repo-relative paths.
  scanPackLeakage(projectLeakageSources(resolvedRoot, charterText, charterFileLabel, manifest, skillPathsToScan), issues, {
    scope: "project",
    extraDenylist: opts?.extraDenylist,
  });

  return {
    ok: !issues.some((i) => i.severity === "error"),
    issues,
    stats: {
      chineseChars,
      coreBytes,
      principleCount: parsedCards.length,
      skillCount: manifest?.skills.length ?? 0,
    },
  };
}
