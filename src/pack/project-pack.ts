import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveProjectRepoPaths,
  type ProjectPrivatePaths,
} from "../paths.js";
import type {
  EvolutionProposal,
  LintIssue,
  LintResult,
  ProjectBudget,
  ProjectEvolutionEntry,
  ProjectPackManifest,
  ProjectPrincipleMeta,
  ProposedPrincipleChange,
  ProposedSkillUpdate,
  VersionScorecard,
} from "../types.js";
import {
  appendJsonl,
  copyDirAtomic,
  ensureDir,
  extractManagedBlockBody,
  readJson,
  removeManagedBlock,
  upsertManagedBlock,
  writeFileAtomic,
  writeJsonAtomic,
} from "../utils/fs.js";
import { compareSemverStrings, parseSemverTuple } from "../utils/git.js";
import { parseSkillFrontmatter } from "../utils/yaml.js";
import { countChineseChars } from "./lint.js";
import {
  bumpSemver,
  formatPrincipleCardBody,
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
const REQUIRED_CARD_FIELDS = ["**触发**", "**动作**", "**反模式**", "**自检**"] as const;
const VALID_PRINCIPLE_STATUSES = new Set(["active", "probation", "deprecated"]);
const PROJECT_HEADER_TITLE_RE = /^### (PP-[A-Z]+-\d{2})\s+(.+)$/;
const PROJECT_DEMOTED_HEADING = "## 下沉细则（从项目核心原则迁入）";
const PROJECT_DEMOTED_HEADING_RE = /^## 下沉细则（从项目核心原则迁入）[ \t]*$/m;

const PROJECT_SECRET_PATTERNS: Array<{ code: string; regex: RegExp; label: string }> = [
  { code: "LEAK_API_KEY", regex: /\bsk-[A-Za-z0-9_-]{16,}\b/, label: "OpenAI-style API key" },
  { code: "LEAK_GH_TOKEN", regex: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/, label: "GitHub token" },
  { code: "LEAK_AWS_KEY", regex: /\bAKIA[0-9A-Z]{16}\b/, label: "AWS access key" },
  {
    code: "LEAK_PRIVATE_KEY",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    label: "PEM private key",
  },
  {
    code: "LEAK_BEARER",
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
    label: "Bearer credential",
  },
];

const PROJECT_PERSONAL_PATH_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\/mnt\/host-[a-z]\//i, label: "host mount path (/mnt/host-*)" },
  { regex: /\/home\/[A-Za-z0-9._-]+\//, label: "personal Linux home path (/home/*)" },
  { regex: /\/Users\/[A-Za-z0-9._-]+\//, label: "personal macOS home path (/Users/*)" },
  { regex: /(?:^|[\s"'`(])[A-Za-z]:[/\\]/, label: "Windows drive path (X:/)" },
];

export const DEFAULT_PROJECT_BUDGET: ProjectBudget = {
  maxChineseChars: PROJECT_HARD_MAX_CHINESE_CHARS,
  maxPrinciples: PROJECT_HARD_MAX_PRINCIPLES,
  maxBytes: PROJECT_HARD_MAX_BYTES,
};

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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

function cardFieldRegex(field: string): RegExp {
  const label = field.slice(2, -2);
  return new RegExp(`^[ \\t]*(?:-[ \\t]*)?\\*\\*${label}\\*\\*[ \\t]*[:：][ \\t]*(.*)$`, "m");
}

function effectiveLimit(manifestLimit: unknown, hardMax: number): number {
  if (typeof manifestLimit !== "number" || !Number.isFinite(manifestLimit)) return hardMax;
  return Math.min(manifestLimit, hardMax);
}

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

function escapesDir(rootDir: string, resolved: string): boolean {
  const rel = path.relative(rootDir, resolved);
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel);
}

function skillSymlinkEscapes(baseDir: string, resolvedSkillPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  let baseReal = resolvedBase;
  try {
    baseReal = fs.realpathSync(resolvedBase);
  } catch {
    // Fallback to lexical containment
  }
  const rel = path.relative(resolvedBase, resolvedSkillPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return true;

  let cur = resolvedBase;
  for (const part of rel.split(path.sep)) {
    if (!part) continue;
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try {
        target = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
      } catch {
        return true;
      }
      if (escapesDir(resolvedBase, target)) return true;
      if (fs.existsSync(target)) {
        try {
          if (escapesDir(baseReal, fs.realpathSync(target))) return true;
        } catch {
          return true;
        }
      }
    }
  }
  if (fs.existsSync(resolvedSkillPath)) {
    try {
      if (escapesDir(baseReal, fs.realpathSync(resolvedSkillPath))) return true;
    } catch {
      return true;
    }
  }
  return false;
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
  opts?: { extraDenylist?: string[] }
): LintResult {
  const issues: LintIssue[] = [];
  const resolvedRoot = path.resolve(packOrRepoDir);
  const isStagingLayout = fs.existsSync(path.join(resolvedRoot, "manifest.json"));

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
  const skillPathsToScan: string[] = [];
  if (manifest) {
    for (const sk of manifest.skills) {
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
        skillPathsToScan.push(resolvedSkillPath);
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
    for (const pat of PROJECT_SECRET_PATTERNS) {
      if (pat.regex.test(text)) {
        issues.push({
          severity: "error",
          code: pat.code,
          file: fileLabel,
          message: `Secret leakage detected (${pat.label}) in ${fileLabel}`,
        });
      }
    }
    for (const pat of PROJECT_PERSONAL_PATH_PATTERNS) {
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
      entry.regex.lastIndex = 0;
      if (entry.regex.test(text)) {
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
  writeJsonAtomic(path.join(stagingDir, "manifest.json"), manifest);

  // Copy existing managed project-* skills into staging
  const stagedSkillsDir = path.join(stagingDir, "skills");
  if (fs.existsSync(repoPaths.projectSkillsDir)) {
    for (const ent of fs.readdirSync(repoPaths.projectSkillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.startsWith(PROJECT_MANAGED_SKILL_PREFIX)) continue;
      copyDirAtomic(
        path.join(repoPaths.projectSkillsDir, ent.name),
        path.join(stagedSkillsDir, ent.name)
      );
    }
  }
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
    existing = `---\nname: ${skillName}\ndescription: ${desc}\n---\n\n# ${skillName}\n`;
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
    if (ch.replacesIds && ch.replacesIds.length > 0) {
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
    let content: string;
    if (fs.existsSync(skillPath)) {
      content = `${fs.readFileSync(skillPath, "utf8").trimEnd()}\n\n${su.appendSectionMarkdown.trim()}\n`;
    } else {
      const desc =
        su.description?.trim() ||
        `Project-specific playbook ${skillName} for ${manifest.projectName}.`;
      content = `---\nname: ${skillName}\ndescription: ${desc}\n---\n\n# ${skillName}\n\n${su.appendSectionMarkdown.trim()}\n`;
    }
    writeFileAtomic(skillPath, content);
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
  copyDirAtomic(stagedDir, snapDir);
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
  const repoPaths = resolveProjectRepoPaths(project.rootPath);
  const stagedManifest = readProjectManifest(path.join(stagedDir, "manifest.json"));
  const version = versionOverride ?? stagedManifest.packVersion;
  const stagedCorePath = path.join(stagedDir, "CORE.md");
  const coreText = fs.existsSync(stagedCorePath)
    ? fs.readFileSync(stagedCorePath, "utf8")
    : renderProjectCharterMarkdown(project.name, version, []);

  // Write live manifest with .agents/skills/... paths when skills are mirrored,
  // preserving canonical structure.
  const liveManifest: ProjectPackManifest = {
    ...stagedManifest,
    packVersion: version,
    updatedAt: new Date().toISOString(),
    skills: stagedManifest.skills.map((s) => ({
      ...s,
      path: `.agents/skills/${s.name}/SKILL.md`,
    })),
  };
  writeProjectManifest(repoPaths.manifestFile, liveManifest);

  const updatedFiles: string[] = [repoPaths.manifestFile];

  const existingAgents = fs.existsSync(repoPaths.agentsMdFile)
    ? fs.readFileSync(repoPaths.agentsMdFile, "utf8")
    : "";
  const updatedAgents = upsertManagedBlock(
    existingAgents,
    version,
    coreText,
    PROJECT_MANAGED_MARKER
  );
  writeFileAtomic(repoPaths.agentsMdFile, updatedAgents);
  updatedFiles.push(repoPaths.agentsMdFile);

  if (project.syncClaudeProjectRules) {
    const header = `<!-- Managed by agent-evolver project evolution (${project.id} v${version}). Do not edit manually. -->\n\n`;
    writeFileAtomic(repoPaths.claudeProjectRulesFile, `${header}${coreText.trim()}\n`);
    updatedFiles.push(repoPaths.claudeProjectRulesFile);
  }

  if (project.syncSkills) {
    const stagedSkillsDir = path.join(stagedDir, "skills");
    const desiredNames = new Set<string>();
    if (fs.existsSync(stagedSkillsDir)) {
      for (const ent of fs.readdirSync(stagedSkillsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !ent.name.startsWith(PROJECT_MANAGED_SKILL_PREFIX)) {
          continue;
        }
        desiredNames.add(ent.name);
        const dest = path.join(repoPaths.projectSkillsDir, ent.name);
        copyDirAtomic(path.join(stagedSkillsDir, ent.name), dest);
        updatedFiles.push(dest);
      }
    }
    if (fs.existsSync(repoPaths.projectSkillsDir)) {
      for (const ent of fs.readdirSync(repoPaths.projectSkillsDir, { withFileTypes: true })) {
        if (
          ent.isDirectory() &&
          ent.name.startsWith(PROJECT_MANAGED_SKILL_PREFIX) &&
          !desiredNames.has(ent.name)
        ) {
          fs.rmSync(path.join(repoPaths.projectSkillsDir, ent.name), {
            recursive: true,
            force: true,
          });
        }
      }
    }
  }

  const snapshotDir = saveProjectSnapshot(privatePaths, version, stagedDir);
  appendJsonl(privatePaths.deploymentsFile, {
    host: os.hostname(),
    version,
    deployedAt: new Date().toISOString(),
    targets: ["project"],
  });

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
    : ensureProjectPackSeeded(project);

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
    const older = snapshots.filter((s) => compareSemverStrings(s, currentTag) < 0);
    targetTag = older[older.length - 1] ?? snapshots[0];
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
    copyDirAtomic(path.join(privatePaths.snapshotsDir, targetTag), stagingDir);
    const restoredManifest = readProjectManifest(path.join(stagingDir, "manifest.json"));
    const restoredCorePath = path.join(stagingDir, "CORE.md");
    const cards = fs.existsSync(restoredCorePath)
      ? parseProjectCoreCards(fs.readFileSync(restoredCorePath, "utf8")).cards
      : [];

    writeFileAtomic(
      restoredCorePath,
      renderProjectCharterMarkdown(project.name, newVersion, cards)
    );
    restoredManifest.packVersion = newVersion;
    restoredManifest.updatedAt = new Date().toISOString();
    restoredManifest.changelogSummary = `Rollback to ${targetTag}: ${opts?.reason ?? "Automated rollback"}`;
    writeJsonAtomic(path.join(stagingDir, "manifest.json"), restoredManifest);

    const lint = lintProjectPack(stagingDir, { extraDenylist: opts?.extraDenylist });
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

export function saveProjectReviewArtifact(opts: {
  project: ProjectEvolutionEntry;
  privatePaths: ProjectPrivatePaths;
  stagedDir: string;
  newVersion: string;
  dateStr: string;
  summary: string;
  proposal: EvolutionProposal;
  scorecard?: VersionScorecard;
}): {
  reviewArtifactPath: string;
  reviewMarkdownPath: string;
  reviewBundleDir: string;
} {
  ensureDir(opts.privatePaths.reviewsDir);
  const slug = `${opts.dateStr}-v${opts.newVersion}`;
  const reviewArtifactPath = path.join(opts.privatePaths.reviewsDir, `${slug}.json`);
  const reviewMarkdownPath = path.join(opts.privatePaths.reviewsDir, `${slug}.md`);
  const reviewBundleDir = path.join(opts.privatePaths.reviewsDir, slug);

  copyDirAtomic(opts.stagedDir, reviewBundleDir);
  writeJsonAtomic(reviewArtifactPath, {
    projectId: opts.project.id,
    projectName: opts.project.name,
    rootPath: opts.project.rootPath,
    newVersion: opts.newVersion,
    date: opts.dateStr,
    summary: opts.summary,
    reviewBundleDir,
    proposal: opts.proposal,
    scorecard: opts.scorecard ?? null,
    createdAt: new Date().toISOString(),
  });

  const mdLines = [
    `# Project Evolution Review: ${opts.project.name} (v${opts.newVersion} / ${opts.dateStr})`,
    "",
    `- **Project ID**: \`${opts.project.id}\``,
    `- **Root**: \`${opts.project.rootPath}\``,
    `- **Summary**: ${opts.summary}`,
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

  return { reviewArtifactPath, reviewMarkdownPath, reviewBundleDir };
}

export function applyProjectReviewArtifact(
  project: ProjectEvolutionEntry,
  privatePaths: ProjectPrivatePaths,
  reviewPathOrDir?: string,
  opts?: { extraDenylist?: string[] }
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

  const record = readJson<{
    newVersion?: string;
    reviewBundleDir?: string;
  } | null>(reviewJsonPath, null);
  if (!record || !record.reviewBundleDir || !fs.existsSync(record.reviewBundleDir)) {
    throw new Error(`Invalid or missing project review bundle referenced by ${reviewJsonPath}`);
  }

  const lint = lintProjectPack(record.reviewBundleDir, {
    extraDenylist: opts?.extraDenylist,
  });
  if (!lint.ok) {
    throw new Error(
      `Review bundle failed lint check: ${lint.issues.map((i) => `[${i.code}] ${i.message}`).join("; ")}`
    );
  }

  const synced = syncProjectArtifacts(
    project,
    privatePaths,
    record.reviewBundleDir,
    record.newVersion
  );
  return {
    version: synced.version,
    reviewJsonPath,
    updatedFiles: synced.updatedFiles,
  };
}

export function uninstallProjectArtifacts(project: ProjectEvolutionEntry): {
  removedFiles: string[];
  cleanedFiles: string[];
} {
  const repoPaths = resolveProjectRepoPaths(project.rootPath);
  const removedFiles: string[] = [];
  const cleanedFiles: string[] = [];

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

  if (fs.existsSync(repoPaths.projectSkillsDir)) {
    for (const ent of fs.readdirSync(repoPaths.projectSkillsDir, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith(PROJECT_MANAGED_SKILL_PREFIX)) {
        const target = path.join(repoPaths.projectSkillsDir, ent.name);
        fs.rmSync(target, { recursive: true, force: true });
        removedFiles.push(target);
      }
    }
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
