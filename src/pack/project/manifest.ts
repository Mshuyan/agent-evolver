import fs from "node:fs";
import { resolveProjectRepoPaths } from "../../paths.js";
import type { ProjectBudget, ProjectEvolutionEntry, ProjectPackManifest } from "../../types.js";
import { extractManagedBlockBody, writeJsonAtomic } from "../../utils/fs.js";
import { parseSemverTuple } from "../../utils/git.js";
import { skillSymlinkEscapes } from "../lint-shared.js";
import { validRevertedVersionRanges, type ParsedCoreCard } from "../manifest.js";

export const PROJECT_HARD_MAX_CHINESE_CHARS = 1500;
export const PROJECT_HARD_MAX_PRINCIPLES = 10;
export const PROJECT_HARD_MAX_BYTES = 8000;
export const PROJECT_HARD_MAX_PRINCIPLE_CHINESE_CHARS = 140;
export const PROJECT_MANAGED_MARKER = "AGENT-METHODOLOGY-PROJECT";
export const PROJECT_PRINCIPLE_ID_RE = /^PP-[A-Z]+-\d{2}$/;
export const PROJECT_MANAGED_SKILL_PREFIX = "project-";

const PROJECT_HEADER_TITLE_RE = /^### (PP-[A-Z]+-\d{2})\s+(.+)$/;

export const DEFAULT_PROJECT_BUDGET: ProjectBudget = {
  maxChineseChars: PROJECT_HARD_MAX_CHINESE_CHARS,
  maxPrinciples: PROJECT_HARD_MAX_PRINCIPLES,
  maxBytes: PROJECT_HARD_MAX_BYTES,
};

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
