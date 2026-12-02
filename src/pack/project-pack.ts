import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveProjectRepoPaths,
  type ProjectPrivatePaths,
} from "../paths.js";
import type {
  EvolutionProposal,
  FailedSource,
  LintIssue,
  LintResult,
  ProjectBudget,
  ProjectEvolutionEntry,
  ProjectPackManifest,
  ProjectPrincipleMeta,
  ProposedPrincipleChange,
  ProposedSkillUpdate,
  ReviewContentBinding,
  VersionScorecard,
} from "../types.js";
import {
  appendJsonl,
  copyDirAtomic,
  copyTreePreservingLinks,
  ensureDir,
  extractManagedBlockBody,
  readJson,
  removeManagedBlock,
  upsertManagedBlock,
  writeFileAtomic,
  writeJsonAtomic,
} from "../utils/fs.js";
import { assertRealSkillsDirectory, managedSkillsLedgerPath, readManagedSkills, removeOwnedSkill, writeManagedSkills } from "../utils/managed-skills.js";
import { markCandidatesPromoted } from "../evolve/candidates.js";
import { fingerprintReviewBundle, reviewArtifactStem, sha256, verifyReviewContent } from "./review-content.js";
import { compareSemverStrings, parseSemverTuple } from "../utils/git.js";
import { parseSkillFrontmatter, stringifyYamlScalar } from "../utils/yaml.js";
import {
  cardFieldRegex,
  compileDenylistPattern,
  countChineseChars,
  effectiveLimit,
  escapesDir,
  matchesDenylistPattern,
  PERSONAL_PATH_PATTERNS,
  REQUIRED_CARD_FIELDS,
  SECRET_PATTERNS,
  skillSymlinkEscapes,
  stripCodeFences,
} from "./lint-shared.js";
import {
  applySkillUpdate,
  bumpSemver,
  formatPrincipleCardBody,
  isRevertedVersion,
  mergeRevertedVersionRanges,
  validRevertedVersionRanges,
  type ParsedCoreCard,
} from "./manifest.js";

export const PROJECT_HARD_MAX_CHINESE_CHARS = 1500;
export const PROJECT_HARD_MAX_PRINCIPLES = 10;
export const PROJECT_HARD_MAX_BYTES = 8000;
export const PROJECT_HARD_MAX_PRINCIPLE_CHINESE_CHARS = 140;
export const PROJECT_MANAGED_MARKER = "AGENT-METHODOLOGY-PROJECT";
export const PROJECT_PRINCIPLE_ID_RE = /^PP-[A-Z]+-\d{2}$/;
export const PROJECT_MANAGED_SKILL_PREFIX = "project-";

const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VALID_PRINCIPLE_STATUSES = new Set(["active", "probation", "deprecated"]);
const PROJECT_HEADER_TITLE_RE = /^### (PP-[A-Z]+-\d{2})\s+(.+)$/;
const PROJECT_DEMOTED_HEADING = "## 下沉细则（从项目核心原则迁入）";
const PROJECT_DEMOTED_HEADING_RE = /^## 下沉细则（从项目核心原则迁入）[ \t]*$/m;

export const DEFAULT_PROJECT_BUDGET: ProjectBudget = {
  maxChineseChars: PROJECT_HARD_MAX_CHINESE_CHARS,
  maxPrinciples: PROJECT_HARD_MAX_PRINCIPLES,
  maxBytes: PROJECT_HARD_MAX_BYTES,
};

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createInitialProjectManifest(
  project: Pick<ProjectEvolutionEntry, "id" | "name">
): ProjectPackManifest {
  return {
    schemaVersion: 1,
    projectId: project.id,
    projectName: project.name,
    packVersion: "1.0.0",
    updatedAt: new Date().toISOString(),
    budget: { ...DEFAULT_PROJECT_BUDGET },
    principles: [],
    skills: [],
    changelogSummary: `Initial project methodology charter for ${project.name}`,
  };
}

export function readProjectManifest(manifestFile: string): ProjectPackManifest {
  let raw: string;
  try {
    raw = fs.readFileSync(manifestFile, "utf8");
  } catch (err) {
    throw new Error(`Cannot read project manifest at ${manifestFile}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt project manifest JSON at ${manifestFile}: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid project manifest at ${manifestFile}: expected a JSON object`);
  }
  const m = parsed as Record<string, unknown>;
  if (m.schemaVersion !== 1) {
    throw new Error(`Invalid project manifest at ${manifestFile}: schemaVersion must be 1`);
  }
  if (typeof m.packVersion !== "string" || parseSemverTuple(m.packVersion) === null) {
    throw new Error(`Invalid project manifest at ${manifestFile}: invalid packVersion`);
  }
  if (m.revertedVersionRanges !== undefined && !validRevertedVersionRanges(m.revertedVersionRanges)) {
    throw new Error(`Invalid project manifest at ${manifestFile}: invalid revertedVersionRanges`);
  }
  if (!Array.isArray(m.principles) || !Array.isArray(m.skills)) {
    throw new Error(
      `Invalid project manifest at ${manifestFile}: principles and skills must be arrays`
    );
  }
  return parsed as ProjectPackManifest;
}

export function writeProjectManifest(
  manifestFile: string,
  manifest: ProjectPackManifest
): void {
  writeJsonAtomic(manifestFile, manifest);
}

/**
 * Ensure `<repo>/.evolver/manifest.json` exists for a registered project.
 * Never overwrites an already-existing manifest.
 */
export function ensureProjectPackSeeded(
  project: ProjectEvolutionEntry
): ProjectPackManifest {
  const repoPaths = resolveProjectRepoPaths(project.rootPath);
  if (skillSymlinkEscapes(project.rootPath, repoPaths.manifestFile)) {
    throw new Error("Project manifest path escapes the project root");
  }
  if (fs.existsSync(repoPaths.manifestFile)) {
    return readProjectManifest(repoPaths.manifestFile);
  }
  const seeded = createInitialProjectManifest(project);
  writeProjectManifest(repoPaths.manifestFile, seeded);
  return seeded;
}

export function extractProjectBlockBody(agentsMdContent: string): string {
  return extractManagedBlockBody(agentsMdContent, PROJECT_MANAGED_MARKER) ?? "";
}

export function parseProjectCoreCards(markdown: string): {
  preamble: string;
  cards: ParsedCoreCard[];
} {
  const marker = "## 项目工程约定";
  const markerIdx = markdown.indexOf(marker);
  let preamble: string;
  let cardsChunk: string;

  if (markerIdx !== -1) {
    const afterMarker = markerIdx + marker.length;
    preamble = markdown.slice(0, afterMarker).trimEnd();
    cardsChunk = markdown.slice(afterMarker);
  } else {
    const firstCard = markdown.search(/^### PP-/m);
    preamble = (firstCard === -1 ? markdown : markdown.slice(0, firstCard)).trimEnd();
    cardsChunk = firstCard === -1 ? "" : markdown.slice(firstCard);
  }

  const rawSections = cardsChunk.split(/^### /m).slice(1);
  const cards: ParsedCoreCard[] = [];
  for (const sec of rawSections) {
    const nl = sec.indexOf("\n");
    const heading = (nl === -1 ? sec : sec.slice(0, nl)).trim();
    const body = (nl === -1 ? "" : sec.slice(nl + 1)).trim();
    const match = PROJECT_HEADER_TITLE_RE.exec(`### ${heading}`);
    if (!match) continue;
    cards.push({ id: match[1]!, title: match[2]!.trim(), body });
  }
  return { preamble, cards };
}

export function renderProjectCharterMarkdown(
  projectName: string,
  version: string,
  cardsInput: ParsedCoreCard[] | string
): string {
  const header = [
    `# 项目专属工程约定（${projectName} / v${version}）`,
    "",
    "> 由 `agent-evolver` 项目级进化托管维护（与全局工程方法论互补，仅记录本仓库专有约束与验证契约）。",
    "",
    "## 项目工程约定",
  ].join("\n");

  const body =
    typeof cardsInput === "string"
      ? cardsInput.trim()
      : cardsInput.map((c) => `### ${c.id} ${c.title}\n${c.body}`).join("\n\n");

  return body.length > 0 ? `${header}\n\n${body}\n` : `${header}\n`;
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
  let charterFileLabel = isStagingLayout ? "CORE.md" : "AGENTS.md";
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

  // Budget enforcement (non-bypassable ceilings)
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
  const headingMatches = [...charterText.matchAll(/^### (\S+)\s+(.+)$/gm)];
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

    const stripped = stripCodeFences(body);
    for (const field of REQUIRED_CARD_FIELDS) {
      const m = cardFieldRegex(field).exec(stripped);
      if (!m) {
        issues.push({
          severity: "error",
          code: "CORE_MISSING_CARD_FIELD",
          file: charterFileLabel,
          message: `${id} is missing required field ${field} outside fenced code blocks`,
        });
      } else if (m[1]!.trim().length === 0) {
        issues.push({
          severity: "error",
          code: "CORE_EMPTY_CARD_FIELD",
          file: charterFileLabel,
          message: `${id} field ${field} must have non-empty content`,
        });
      }
    }
  }
  void headingMatches;

  if (parsedCards.length > maxPr) {
    issues.push({
      severity: "error",
      code: "PROJECT_PRINCIPLE_COUNT_EXCEEDED",
      file: charterFileLabel,
      message: `Project charter has ${parsedCards.length} principles, exceeding limit ${maxPr}`,
    });
  }

  // Manifest alignment & schema checks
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
        const parsed = parseSkillFrontmatter(fs.readFileSync(resolvedSkillPath, "utf8"));
        if (!parsed) {
          issues.push({
            severity: "error",
            code: "MISSING_SKILL_FRONTMATTER",
            file: sk.path,
            message: `SKILL.md is missing valid YAML frontmatter: ${sk.path}`,
          });
        } else {
          const sortedKeys = [...parsed.keys].sort();
          if (
            sortedKeys.length !== 2 ||
            sortedKeys[0] !== "description" ||
            sortedKeys[1] !== "name"
          ) {
            issues.push({
              severity: "error",
              code: "INVALID_SKILL_FRONTMATTER_KEYS",
              file: sk.path,
              message: `SKILL.md frontmatter must contain strictly [name, description]; found [${parsed.keys.join(", ")}]`,
            });
          }
          if (parsed.fields.name !== sk.name) {
            issues.push({
              severity: "error",
              code: "SKILL_NAME_MISMATCH",
              file: sk.path,
              message: `SKILL.md name "${parsed.fields.name ?? ""}" does not match manifest "${sk.name}"`,
            });
          }
          if (!parsed.fields.description || parsed.fields.description.trim().length < 10) {
            issues.push({
              severity: "error",
              code: "SKILL_EMPTY_DESCRIPTION",
              file: sk.path,
              message: `SKILL.md description is empty or too brief in ${sk.path}`,
            });
          }
        }
      }
    }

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

  // Secret + personal-path leakage scan (business terms & repo-relative paths are ALLOWED!)
  const extraDenylist = (opts?.extraDenylist ?? [])
    .filter(Boolean)
    .map((raw) => ({ raw, regex: compileDenylistPattern(raw) }));

  const scanText = (fileLabel: string, text: string) => {
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(text)) {
        issues.push({
          severity: "error",
          code: pat.code,
          file: fileLabel,
          message: `Secret leakage detected (${pat.label}) in ${fileLabel}`,
        });
      }
    }
    for (const pat of PERSONAL_PATH_PATTERNS) {
      if (pat.regex.test(text)) {
        issues.push({
          severity: "error",
          code: "LEAK_PERSONAL_PATH",
          file: fileLabel,
          message: `Personal path leakage detected (${pat.label}) in ${fileLabel}`,
        });
      }
    }
    for (const entry of extraDenylist) {
      if (matchesDenylistPattern(text, entry.regex)) {
        issues.push({
          severity: "error",
          code: "LEAK_CUSTOM_DENYLIST",
          file: fileLabel,
          message: `Matched custom denylist pattern "${entry.raw}" in ${fileLabel}`,
        });
      }
    }
  };

  if (charterText) scanText(charterFileLabel, charterText);
  if (manifest) {
    scanText("manifest.json", JSON.stringify(manifest));
  }
  for (const skFile of skillPathsToScan) {
    const rel = path.relative(resolvedRoot, skFile) || skFile;
    scanText(rel, fs.readFileSync(skFile, "utf8"));
  }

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

/**
 * Copy the live project's current managed methodology artifacts into a clean
 * staging directory (`CORE.md`, `manifest.json`, and `skills/`).
 */
export function stageCurrentProjectPack(
  project: ProjectEvolutionEntry,
  stagingDir: string
): ProjectPackManifest {
  const repoPaths = resolveProjectRepoPaths(project.rootPath);
  const manifest = ensureProjectPackSeeded(project);
  ensureDir(stagingDir);

  let charterBody = "";
  if (fs.existsSync(repoPaths.agentsMdFile)) {
    charterBody = extractProjectBlockBody(fs.readFileSync(repoPaths.agentsMdFile, "utf8"));
  }
  const { cards } = parseProjectCoreCards(charterBody);
  const coreText = renderProjectCharterMarkdown(
    project.name,
    manifest.packVersion,
    cards
  );
  writeFileAtomic(path.join(stagingDir, "CORE.md"), coreText);
  const repoRoot = path.resolve(project.rootPath);
  for (const skill of manifest.skills) {
    const source = path.resolve(repoRoot, skill.path);
    if (!KEBAB_CASE_RE.test(skill.name) || path.basename(source) !== "SKILL.md" ||
        escapesDir(repoRoot, source) || skillSymlinkEscapes(repoRoot, source)) {
      throw new Error("Invalid live project skill path: " + skill.path);
    }
    if (fs.existsSync(source)) {
      copyDirAtomic(path.dirname(source), path.join(stagingDir, "skills", skill.name), { preserveSymlinks: true });
    }
  }
  manifest.skills = manifest.skills.map((skill) => ({ ...skill, path: "skills/" + skill.name + "/SKILL.md" }));
  writeJsonAtomic(path.join(stagingDir, "manifest.json"), manifest);
  return manifest;
}

function toProjectSkillName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = cleaned || "general";
  return base.startsWith(PROJECT_MANAGED_SKILL_PREFIX)
    ? base
    : `${PROJECT_MANAGED_SKILL_PREFIX}${base}`;
}

function initialProjectSkillMarkdown(name: string, description: string): string {
  return `---\nname: ${stringifyYamlScalar(name)}\ndescription: ${stringifyYamlScalar(description)}\n---\n\n# ${name}\n`;
}

function sinkProjectDemotedPrinciple(
  stagingDir: string,
  change: ProposedPrincipleChange,
  card: ParsedCoreCard | undefined,
  meta: ProjectPrincipleMeta | undefined,
  manifest: ProjectPackManifest
): void {
  const rawSkill = change.demoteToSkill || meta?.playbook;
  if (!rawSkill) {
    throw new Error(`Cannot demote ${change.id}: no target skill specified`);
  }
  const skillName = toProjectSkillName(rawSkill);
  const skillDir = path.join(stagingDir, "skills", skillName);
  const skillFile = path.join(skillDir, "SKILL.md");

  let existing: string;
  if (fs.existsSync(skillFile)) {
    existing = fs.readFileSync(skillFile, "utf8");
  } else {
    const desc = `Project-specific operational procedures for ${manifest.projectName} (${skillName}).`;
    existing = initialProjectSkillMarkdown(skillName, desc);
    if (!manifest.skills.some((s) => s.name === skillName)) {
      manifest.skills.push({
        name: skillName,
        path: `skills/${skillName}/SKILL.md`,
        description: desc,
      });
    }
  }

  const sinkEntryRe = new RegExp(`^### ${escapeRegex(change.id)}\\b`, "m");
  if (sinkEntryRe.test(existing)) return;
  const sectionMatch = PROJECT_DEMOTED_HEADING_RE.exec(existing);
  if (sectionMatch) {
    const after = sectionMatch.index + sectionMatch[0].length;
    const nextRel = existing.slice(after).search(/^## /m);
    const body = nextRel === -1 ? existing.slice(after) : existing.slice(after, after + nextRel);
    if (body.includes(change.id)) return;
  }

  const guidance =
    change.demotedGuidance && change.demotedGuidance.trim().length > 0
      ? change.demotedGuidance.trim()
      : (card?.body ?? "").trim();
  if (!guidance) return;

  const title = card?.title ?? meta?.title ?? change.title;
  const entry = `### ${change.id} ${title}\n\n${guidance}`;
  const updated = !sectionMatch
    ? `${existing.trimEnd()}\n\n${PROJECT_DEMOTED_HEADING}\n\n${entry}\n`
    : `${existing.trimEnd()}\n\n${entry}\n`;
  writeFileAtomic(skillFile, updated);
}

export function applyProjectChangesToStaging(
  stagingDir: string,
  changes: ProposedPrincipleChange[],
  skillUpdates: ProposedSkillUpdate[],
  nextVersion: string,
  opts?: { changelogSummary?: string }
): ProjectPackManifest {
  const corePath = path.join(stagingDir, "CORE.md");
  const manifestPath = path.join(stagingDir, "manifest.json");
  const manifest = readProjectManifest(manifestPath);
  const coreText = fs.existsSync(corePath) ? fs.readFileSync(corePath, "utf8") : "";
  const { cards } = parseProjectCoreCards(coreText);

  const cardMap = new Map<string, ParsedCoreCard>(cards.map((c) => [c.id, c]));
  const orderedIds = cards.map((c) => c.id);
  const metaMap = new Map<string, ProjectPrincipleMeta>(
    manifest.principles.map((p) => [p.id, p])
  );

  for (const ch of changes) {
    if (ch.action === "merge" && ch.replacesIds) {
      for (const oldId of ch.replacesIds) {
        cardMap.delete(oldId);
        metaMap.delete(oldId);
      }
    }

    if (ch.action === "promote") {
      const meta = metaMap.get(ch.id);
      if (meta && meta.status === "probation") {
        metaMap.set(ch.id, { ...meta, status: "active", lastTouchedIn: nextVersion });
      }
      continue;
    }

    if (ch.action === "deprecate" || ch.action === "demote") {
      if (ch.action === "demote") {
        sinkProjectDemotedPrinciple(
          stagingDir,
          ch,
          cardMap.get(ch.id),
          metaMap.get(ch.id),
          manifest
        );
      }
      cardMap.delete(ch.id);
      metaMap.delete(ch.id);
      continue;
    }

    const existingMeta = metaMap.get(ch.id);
    const body = formatPrincipleCardBody(ch);
    cardMap.set(ch.id, { id: ch.id, title: ch.title, body });
    if (!orderedIds.includes(ch.id)) {
      orderedIds.push(ch.id);
    }

    metaMap.set(ch.id, {
      id: ch.id,
      title: ch.title,
      domain: ch.domain,
      status: ch.action === "add" ? "probation" : existingMeta?.status ?? "probation",
      introducedIn: existingMeta?.introducedIn ?? nextVersion,
      lastTouchedIn: nextVersion,
      targetMistakeClass: ch.targetMistakeClass,
      playbook: ch.playbook,
    });
  }

  for (const su of skillUpdates) {
    const skillName = toProjectSkillName(su.name);
    const skillPath = path.join(stagingDir, "skills", skillName, "SKILL.md");
    const relPath = `skills/${skillName}/SKILL.md`;
    if (!fs.existsSync(skillPath)) {
      const desc =
        su.description?.trim() ||
        `Project-specific playbook ${skillName} for ${manifest.projectName}.`;
      writeFileAtomic(skillPath, initialProjectSkillMarkdown(skillName, desc));
    }
    applySkillUpdate(skillPath, su);
    if (!manifest.skills.some((s) => s.name === skillName)) {
      manifest.skills.push({
        name: skillName,
        path: relPath,
        description:
          su.description?.trim() ||
          `Project-specific playbook ${skillName} for ${manifest.projectName}.`,
      });
    }
  }

  const finalCards: ParsedCoreCard[] = [];
  const finalMeta: ProjectPrincipleMeta[] = [];
  for (const id of orderedIds) {
    const c = cardMap.get(id);
    const m = metaMap.get(id);
    if (c && m) {
      finalCards.push(c);
      finalMeta.push(m);
    }
  }

  const nextCore = renderProjectCharterMarkdown(
    manifest.projectName,
    nextVersion,
    finalCards
  );
  writeFileAtomic(corePath, nextCore);

  manifest.packVersion = nextVersion;
  manifest.updatedAt = new Date().toISOString();
  manifest.principles = finalMeta;
  if (opts?.changelogSummary) {
    manifest.changelogSummary = opts.changelogSummary;
  }
  // Ensure any paths in manifest.skills use staged relative paths
  manifest.skills = manifest.skills.map((s) => ({
    ...s,
    path: s.path.replace(/^\.agents\/skills\//, "skills/"),
  }));
  writeJsonAtomic(manifestPath, manifest);
  return manifest;
}

export function saveProjectSnapshot(
  privatePaths: ProjectPrivatePaths,
  version: string,
  stagedDir: string
): string {
  const snapDir = path.join(privatePaths.snapshotsDir, `v${version}`);
  copyDirAtomic(stagedDir, snapDir, { preserveSymlinks: true });
  return snapDir;
}

export function listProjectSnapshots(privatePaths: ProjectPrivatePaths): string[] {
  if (!fs.existsSync(privatePaths.snapshotsDir)) return [];
  const tags: string[] = [];
  for (const ent of fs.readdirSync(privatePaths.snapshotsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (/^v\d+\.\d+\.\d+$/.test(ent.name)) tags.push(ent.name);
  }
  return tags.sort(compareSemverStrings);
}

/**
 * Sync validated staged project pack artifacts into the live project repository
 * WITHOUT performing any Git operations on the project repository.
 */
export function syncProjectArtifacts(
  project: ProjectEvolutionEntry,
  privatePaths: ProjectPrivatePaths,
  stagedDir: string,
  versionOverride?: string
): { version: string; updatedFiles: string[]; snapshotDir: string } {
  const journal = path.join(privatePaths.rootDir, "pending-sync-journal");
  const pendingJournal = () => new Error("Unfinished project sync; inspect the recovery journal at " + journal + " before retrying");
  if (fs.lstatSync(journal, { throwIfNoEntry: false })) throw pendingJournal();
  const repoPaths = resolveProjectRepoPaths(project.rootPath);
  const stagedManifest = readProjectManifest(path.join(stagedDir, "manifest.json"));
  if (skillSymlinkEscapes(project.rootPath, repoPaths.manifestFile)) {
    throw new Error("Project manifest path escapes the project root");
  }
  const version = versionOverride ?? stagedManifest.packVersion;
  const stagedCorePath = path.join(stagedDir, "CORE.md");
  const coreText = fs.existsSync(stagedCorePath)
    ? fs.readFileSync(stagedCorePath, "utf8")
    : renderProjectCharterMarkdown(project.name, version, []);

  const live = fs.existsSync(repoPaths.manifestFile) ? readProjectManifest(repoPaths.manifestFile) : createInitialProjectManifest(project);
  if (!project.syncSkills) assertUnchangedProjectSkills(project, live, stagedDir, stagedManifest);
  const desired = new Set(stagedManifest.skills.map((skill) => skill.name));
  const managedSkill = (name: string) => KEBAB_CASE_RE.test(name) && name.startsWith(PROJECT_MANAGED_SKILL_PREFIX);
  if (project.syncSkills && [...live.skills, ...stagedManifest.skills].some((skill) => !managedSkill(skill.name))) {
    throw new Error("Refusing to modify a skill outside the managed project namespace");
  }
  if (project.syncSkills && stagedManifest.skills.some((skill) =>
    path.relative(path.join(stagedDir, "skills", skill.name, "SKILL.md"), path.resolve(stagedDir, skill.path)) !== "")) {
    throw new Error("Staged project skills must use their canonical skills/<name>/SKILL.md paths");
  }
  const ledger = managedSkillsLedgerPath(repoPaths.evolverDir);
  const managed = project.syncSkills ? projectManagedSkills(project, live) : new Set<string>();
  if (project.syncSkills) {
    for (const name of desired) {
      const dest = path.join(repoPaths.projectSkillsDir, name);
      const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (existing && (!existing.isDirectory() || !managed.has(name))) {
        throw new Error("Refusing to overwrite unmanaged project skill: " + name);
      }
    }
  }
  const liveManifest: ProjectPackManifest = {
    ...stagedManifest,
    packVersion: version,
    updatedAt: new Date().toISOString(),
    skills: project.syncSkills
      ? stagedManifest.skills.map((skill) => ({ ...skill, path: ".agents/skills/" + skill.name + "/SKILL.md" }))
      : live.skills,
  };

  const existingAgents = fs.existsSync(repoPaths.agentsMdFile)
    ? fs.readFileSync(repoPaths.agentsMdFile, "utf8") : "";
  const updatedAgents = upsertManagedBlock(existingAgents, version, coreText, PROJECT_MANAGED_MARKER);
  // Journal each managed replacement so an ordinary write failure leaves the
  // same base available for a retry. The live manifest is the commit marker.
  ensureDir(privatePaths.rootDir);
  try { fs.mkdirSync(journal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw pendingJournal();
    throw error;
  }
  const undo: Array<() => void> = [];
  const rollbackErrors: unknown[] = [];
  const updatedFiles: string[] = [];
  const update = (dest: string, action: () => void, directory = false) => {
    const relative = path.relative(project.rootPath, dest);
    if (relative && !escapesDir(project.rootPath, dest) && skillSymlinkEscapes(project.rootPath, dest)) {
      throw new Error("Project artifact path escapes the project root: " + relative);
    }
    const old = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (old && !(directory ? old.isDirectory() : old.isFile())) {
      throw new Error("Unexpected project artifact type at " + dest);
    }
    const backup = path.join(journal, String(undo.length));
    if (old) copyTreePreservingLinks(dest, backup);
    appendJsonl(path.join(journal, "entries.jsonl"), { dest, backup: old ? path.basename(backup) : null, directory });
    undo.push(() => {
      if (old && !directory) writeFileAtomic(dest, fs.readFileSync(backup));
      else {
        fs.rmSync(dest, { recursive: directory, force: true });
        if (old) copyTreePreservingLinks(backup, dest);
      }
    });
    action();
    updatedFiles.push(dest);
  };
  const snapshotDir = path.join(privatePaths.snapshotsDir, "v" + version);
  try {
    update(repoPaths.agentsMdFile, () => writeFileAtomic(repoPaths.agentsMdFile, updatedAgents));
    if (project.syncClaudeProjectRules) {
      const header = "<!-- Managed by agent-evolver project evolution (" + project.id + " v" + version + "). Do not edit manually. -->\n\n";
      update(repoPaths.claudeProjectRulesFile, () => writeFileAtomic(repoPaths.claudeProjectRulesFile, header + coreText.trim() + "\n"));
    }
    if (project.syncSkills) {
      for (const name of desired) {
        const dest = path.join(repoPaths.projectSkillsDir, name);
        update(dest, () => copyDirAtomic(path.join(stagedDir, "skills", name), dest), true);
      }
      for (const name of managed) {
        if (desired.has(name)) continue;
        const dest = path.join(repoPaths.projectSkillsDir, name);
        if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory()) {
          update(dest, () => { removeOwnedSkill(repoPaths.projectSkillsDir, name); }, true);
        }
      }
      update(ledger, () => writeManagedSkills(ledger, desired));
    }
    update(snapshotDir, () => {
      saveProjectSnapshot(privatePaths, version, stagedDir);
    }, true);
    updatedFiles.pop(); // The private snapshot is not a live project artifact.
    update(repoPaths.manifestFile, () => writeProjectManifest(repoPaths.manifestFile, liveManifest));
  } catch (error) {
    for (const restore of undo.reverse()) {
      try { restore(); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    }
    if (rollbackErrors.length) {
      throw new AggregateError([error, ...rollbackErrors], "Project sync and restoration failed. Recovery journal retained at " + journal + ": " + String(error));
    }
    throw error;
  } finally {
    if (rollbackErrors.length === 0) fs.rmSync(journal, { recursive: true, force: true });
  }
  try {
    appendJsonl(privatePaths.deploymentsFile, {
      host: os.hostname(), version, deployedAt: new Date().toISOString(), targets: ["project"],
    });
  } catch (error) {
    process.stderr.write("Warning: Failed to record project deployment: " + (error as Error).message + "\n");
  }

  return { version, updatedFiles, snapshotDir };
}

/**
 * Roll back a project's evolved methodology using private snapshots ONLY
 * (zero git operations on the developer's repository).
 */
export function rollbackProjectFromSnapshot(
  project: ProjectEvolutionEntry,
  privatePaths: ProjectPrivatePaths,
  opts?: { toVersion?: string; reason?: string; extraDenylist?: string[] }
): {
  newVersion: string;
  restoredFromVersion: string;
  lint: LintResult;
  updatedFiles: string[];
} {
  const repoPaths = resolveProjectRepoPaths(project.rootPath);
  const currentManifest = fs.existsSync(repoPaths.manifestFile)
    ? readProjectManifest(repoPaths.manifestFile)
    : createInitialProjectManifest(project);

  const snapshots = listProjectSnapshots(privatePaths);
  if (snapshots.length === 0) {
    throw new Error(`No project snapshots found for ${project.name} (${project.id})`);
  }

  const currentTag = `v${currentManifest.packVersion}`;
  let targetTag: string | undefined;
  if (opts?.toVersion) {
    const norm = opts.toVersion.startsWith("v") ? opts.toVersion : `v${opts.toVersion}`;
    if (!snapshots.includes(norm)) {
      throw new Error(`Requested snapshot ${norm} not found for project ${project.name}`);
    }
    targetTag = norm;
  } else {
    const older = snapshots.filter(
      (s) => compareSemverStrings(s, currentTag) < 0 &&
        !isRevertedVersion(s, currentManifest.revertedVersionRanges)
    );
    targetTag = older[older.length - 1] ??
      snapshots.find((s) => !isRevertedVersion(s, currentManifest.revertedVersionRanges)) ??
      snapshots[0];
  }
  if (!targetTag) {
    throw new Error(`No rollback snapshot candidate available for ${project.name}`);
  }

  let newVersion = bumpSemver(currentManifest.packVersion, "patch");
  while (snapshots.includes(`v${newVersion}`)) {
    newVersion = bumpSemver(newVersion, "patch");
  }

  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-proj-rb-"));
  const stagingDir = path.join(stagingRoot, "pack");
  try {
    copyDirAtomic(path.join(privatePaths.snapshotsDir, targetTag), stagingDir, { preserveSymlinks: true });
    const restoredManifest = readProjectManifest(path.join(stagingDir, "manifest.json"));
    const restoredCorePath = path.join(stagingDir, "CORE.md");
    const cards = fs.existsSync(restoredCorePath)
      ? parseProjectCoreCards(fs.readFileSync(restoredCorePath, "utf8")).cards
      : [];

    writeFileAtomic(
      restoredCorePath,
      renderProjectCharterMarkdown(project.name, newVersion, cards)
    );
    restoredManifest.revertedVersionRanges = mergeRevertedVersionRanges(
      currentManifest, restoredManifest, newVersion,
    );
    restoredManifest.packVersion = newVersion;
    restoredManifest.updatedAt = new Date().toISOString();
    restoredManifest.changelogSummary = `Rollback to ${targetTag}: ${opts?.reason ?? "Automated rollback"}`;
    writeJsonAtomic(path.join(stagingDir, "manifest.json"), restoredManifest);

    const lint = lintProjectPack(stagingDir, { extraDenylist: opts?.extraDenylist, layout: "staged" });
    if (!lint.ok) {
      throw new Error(
        `Project rollback snapshot failed lint: ${lint.issues.map((i) => `[${i.code}] ${i.message}`).join("; ")}`
      );
    }

    const synced = syncProjectArtifacts(project, privatePaths, stagingDir, newVersion);
    return {
      newVersion,
      restoredFromVersion: targetTag.replace(/^v/, ""),
      lint,
      updatedFiles: synced.updatedFiles,
    };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

function skillTree(root: string, skill: ProjectPackManifest["skills"][number]): string | null {
  const file = path.resolve(root, skill.path);
  const dir = path.dirname(file);
  if (escapesDir(root, file) || skillSymlinkEscapes(root, file)) throw new Error("Invalid project skill path: " + skill.path);
  return fs.existsSync(dir) ? fingerprintReviewBundle(dir) : null;
}

function assertUnchangedProjectSkills(
  project: ProjectEvolutionEntry, live: ProjectPackManifest, stagedDir: string, staged: ProjectPackManifest,
): void {
  const current = new Map(live.skills.map((skill) => [skill.name, skill]));
  if (staged.skills.length !== current.size || staged.skills.some((skill) => {
    const before = current.get(skill.name);
    return !before || skill.description !== before.description ||
      skillTree(stagedDir, skill) !== skillTree(project.rootPath, before);
  })) throw new Error("Publishing these changes would require project Skill syncing");
}

export function fingerprintProjectPack(project: ProjectEvolutionEntry): { version: string; fingerprint: string } {
  const paths = resolveProjectRepoPaths(project.rootPath);
  const fileDigest = (file: string) => fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
  const manifest = fs.existsSync(paths.manifestFile) ? readProjectManifest(paths.manifestFile) : createInitialProjectManifest(project);
  const charter = fs.existsSync(paths.agentsMdFile) ? extractProjectBlockBody(fs.readFileSync(paths.agentsMdFile, "utf8")) : "";
  const skills = [...manifest.skills].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    .map((skill) => [skill.name, skillTree(project.rootPath, skill)]);
  return {
    version: manifest.packVersion,
    fingerprint: sha256(JSON.stringify([fileDigest(paths.manifestFile), charter, fileDigest(paths.claudeProjectRulesFile), skills])),
  };
}

export interface ProjectReviewRecord extends ReviewContentBinding {
  projectId: string;
  projectName: string;
  rootPath: string;
  newVersion: string;
  date: string;
  summary: string;
  reviewBundleDir: string;
  proposal: EvolutionProposal;
  scorecard: VersionScorecard | null;
  createdAt: string;
  failedSources?: FailedSource[];
}

export function saveProjectReviewArtifact(opts: {
  project: ProjectEvolutionEntry;
  privatePaths: ProjectPrivatePaths;
  stagedDir: string;
  newVersion: string;
  dateStr: string;
  summary: string;
  proposal: EvolutionProposal;
  scorecard?: VersionScorecard;
  failedSources?: FailedSource[];
}): {
  reviewArtifactPath: string;
  reviewMarkdownPath: string;
  reviewBundleDir: string;
} {
  ensureDir(opts.privatePaths.reviewsDir);
  const contentSha256 = fingerprintReviewBundle(opts.stagedDir);
  const base = fingerprintProjectPack(opts.project);
  const slug = reviewArtifactStem(opts.privatePaths.reviewsDir, opts.dateStr + "-v" + opts.newVersion, contentSha256);
  const reviewArtifactPath = path.join(opts.privatePaths.reviewsDir, `${slug}.json`);
  const reviewMarkdownPath = path.join(opts.privatePaths.reviewsDir, `${slug}.md`);
  const reviewBundleDir = path.join(opts.privatePaths.reviewsDir, slug);

  copyDirAtomic(opts.stagedDir, reviewBundleDir, { preserveSymlinks: true });
  if (fingerprintReviewBundle(reviewBundleDir) !== contentSha256) throw new Error("Review storage did not preserve the staged project content");
  const record: ProjectReviewRecord = {
    contentSha256,
    baseVersion: base.version,
    baseFingerprint: base.fingerprint,
    projectId: opts.project.id,
    projectName: opts.project.name,
    rootPath: opts.project.rootPath,
    newVersion: opts.newVersion,
    date: opts.dateStr,
    summary: opts.summary,
    reviewBundleDir,
    proposal: opts.proposal,
    scorecard: opts.scorecard ?? null,
    ...(opts.failedSources?.length ? { failedSources: opts.failedSources } : {}),
    createdAt: new Date().toISOString(),
  };

  const mdLines = [
    `# Project Evolution Review: ${opts.project.name} (v${opts.newVersion} / ${opts.dateStr})`,
    "",
    `- **Project ID**: \`${opts.project.id}\``,
    `- **Root**: \`${opts.project.rootPath}\``,
    `- **Summary**: ${opts.summary}`,
    ...(opts.failedSources?.length ? ["- **Incomplete collection**: " +
      opts.failedSources.map(({ source, error }) => source + " (" + error + ")").join(", ")] : []),
    `- **Bundle**: \`${reviewBundleDir}\``,
    "",
    "## Proposed Principle Changes",
    ...(opts.proposal.principleChanges.length === 0
      ? ["- None"]
      : opts.proposal.principleChanges.map(
          (c) => `- \`${c.action}\` **${c.id}** ${c.title} (playbook: \`${c.playbook}\`)`
        )),
    "",
    "## Apply Command",
    `Run \`agent-evolver project apply "${opts.project.rootPath}"\` after reviewing.`,
    "",
  ];
  writeFileAtomic(reviewMarkdownPath, mdLines.join("\n"));
  writeJsonAtomic(reviewArtifactPath, record);

  return { reviewArtifactPath, reviewMarkdownPath, reviewBundleDir };
}

export function applyProjectReviewArtifact(
  project: ProjectEvolutionEntry,
  privatePaths: ProjectPrivatePaths,
  reviewPathOrDir?: string,
  opts?: { extraDenylist?: string[]; expectedDigest?: string }
): { version: string; reviewJsonPath: string; updatedFiles: string[] } {
  if (!fs.existsSync(privatePaths.reviewsDir) && !reviewPathOrDir) {
    throw new Error(`No pending review artifacts found for project ${project.name}`);
  }

  let reviewJsonPath: string;
  if (reviewPathOrDir) {
    const resolved = path.resolve(reviewPathOrDir);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      reviewJsonPath = `${resolved}.json`;
    } else {
      reviewJsonPath = resolved;
    }
  } else {
    const jsonFiles = fs
      .readdirSync(privatePaths.reviewsDir)
      .filter((n) => n.endsWith(".json"))
      .sort();
    if (jsonFiles.length === 0) {
      throw new Error(`No pending review JSON artifacts found in ${privatePaths.reviewsDir}`);
    }
    reviewJsonPath = path.join(privatePaths.reviewsDir, jsonFiles[jsonFiles.length - 1]!);
  }

  const record = readJson<ProjectReviewRecord | null>(reviewJsonPath, null);
  const bundle = reviewJsonPath.slice(0, -".json".length);
  if (!record || record.projectId !== project.id || record.reviewBundleDir !== bundle ||
      !fs.existsSync(bundle) || !fs.lstatSync(bundle).isDirectory()) {
    throw new Error("Invalid review artifact or wrong project: " + reviewJsonPath);
  }
  verifyReviewContent(record, bundle, opts?.expectedDigest);
  const base = fingerprintProjectPack(project);
  if (base.version !== record.baseVersion || base.fingerprint !== record.baseFingerprint) {
    throw new Error("Project review is stale: live project pack differs from the reviewed base");
  }
  if (!parseSemverTuple(record.newVersion) || compareSemverStrings(record.newVersion, base.version) <= 0) {
    throw new Error("Review version is not newer than the live project pack: " + record.newVersion);
  }
  const staged = readProjectManifest(path.join(bundle, "manifest.json"));
  if (staged.projectId !== project.id || staged.packVersion !== record.newVersion) {
    throw new Error("Review bundle project or version does not match: " + reviewJsonPath);
  }
  const lint = lintProjectPack(bundle, { extraDenylist: opts?.extraDenylist, layout: "staged" });
  if (!lint.ok) {
    throw new Error(
      `Review bundle failed lint check: ${lint.issues.map((i) => `[${i.code}] ${i.message}`).join("; ")}`
    );
  }

  const repo = resolveProjectRepoPaths(project.rootPath);
  const previous = fs.existsSync(repo.manifestFile) ? readProjectManifest(repo.manifestFile).principles : [];
  const previousStatus = new Map(previous.map(({ id, status }) => [id, status]));
  const promoted = staged.principles.filter(({ id, status }) =>
    !previousStatus.has(id) || (status === "active" && previousStatus.get(id) === "probation"))
    .map(({ targetMistakeClass }) => targetMistakeClass);
  const synced = syncProjectArtifacts(
    project,
    privatePaths,
    bundle,
    record.newVersion
  );
  markCandidatesPromoted(privatePaths.candidatesFile, promoted);
  return {
    version: synced.version,
    reviewJsonPath,
    updatedFiles: synced.updatedFiles,
  };
}

function projectManagedSkills(project: ProjectEvolutionEntry, legacy?: ProjectPackManifest): Set<string> {
  const repo = resolveProjectRepoPaths(project.rootPath);
  const file = managedSkillsLedgerPath(repo.evolverDir);
  for (const p of [repo.projectSkillsDir, file, repo.manifestFile]) {
    if (skillSymlinkEscapes(project.rootPath, p)) {
      throw new Error("Project managed skills path escapes the project root: " + p);
    }
  }
  assertRealSkillsDirectory(repo.projectSkillsDir);
  return readManagedSkills(file, () => {
    const manifest = legacy ?? (fs.existsSync(repo.manifestFile) ? readProjectManifest(repo.manifestFile) : undefined);
    return (manifest?.skills ?? []).filter(({ name, path: relative }) =>
      name.startsWith(PROJECT_MANAGED_SKILL_PREFIX) && KEBAB_CASE_RE.test(name) &&
      path.resolve(project.rootPath, relative) === path.join(repo.projectSkillsDir, name, "SKILL.md"))
      .map(({ name }) => name);
  });
}

export function uninstallProjectArtifacts(project: ProjectEvolutionEntry): {
  removedFiles: string[];
  cleanedFiles: string[];
} {
  const repoPaths = resolveProjectRepoPaths(project.rootPath);
  const removedFiles: string[] = [];
  const cleanedFiles: string[] = [];
  const managed = projectManagedSkills(project);
  const ledger = managedSkillsLedgerPath(repoPaths.evolverDir);

  if (fs.existsSync(repoPaths.agentsMdFile)) {
    const prev = fs.readFileSync(repoPaths.agentsMdFile, "utf8");
    const res = removeManagedBlock(prev, PROJECT_MANAGED_MARKER);
    if (res.changed) {
      if (res.isEmpty) {
        fs.rmSync(repoPaths.agentsMdFile, { force: true });
        removedFiles.push(repoPaths.agentsMdFile);
      } else {
        writeFileAtomic(repoPaths.agentsMdFile, res.content);
        cleanedFiles.push(repoPaths.agentsMdFile);
      }
    }
  }

  if (fs.existsSync(repoPaths.claudeProjectRulesFile)) {
    fs.rmSync(repoPaths.claudeProjectRulesFile, { force: true });
    removedFiles.push(repoPaths.claudeProjectRulesFile);
  }

  for (const name of managed) {
    const target = removeOwnedSkill(repoPaths.projectSkillsDir, name);
    if (target) removedFiles.push(target);
  }
  if (fs.existsSync(ledger)) {
    fs.unlinkSync(ledger);
    removedFiles.push(ledger);
  }

  if (fs.existsSync(repoPaths.manifestFile)) {
    fs.rmSync(repoPaths.manifestFile, { force: true });
    removedFiles.push(repoPaths.manifestFile);
    try {
      if (fs.existsSync(repoPaths.evolverDir) && fs.readdirSync(repoPaths.evolverDir).length === 0) {
        fs.rmdirSync(repoPaths.evolverDir);
      }
    } catch {
      // Non-empty .evolver directory left intact
    }
  }

  return { removedFiles, cleanedFiles };
}
