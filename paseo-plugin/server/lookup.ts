import fs from "node:fs";
import path from "node:path";
import { type EvolverLookupMatch, type EvolverLookupResult } from "../shared/contracts.ts";
import { errorMessage, isRecord, asString, capText, isFile, readLooseConfig, resolveLocalRepo, readRegisteredProjects, normalizeProjectPath, projectManifestPath, type LooseConfig } from "./bridge-fs.ts";
import { resolveDataHome } from "./cli-process.ts";
import type { EvolverBridgeOptions } from "./types.ts";

interface CoreCard {
  id: string;
  title: string;
  body: string;
}

/** Parse level-three principle cards using the ID format of the selected pack. */
function parsePrincipleCards(text: string, headingPattern: RegExp): CoreCard[] {
  const cards: CoreCard[] = [];
  for (const section of text.split(/^### /m).slice(1)) {
    const nl = section.indexOf("\n");
    const heading = (nl === -1 ? section : section.slice(0, nl)).trim();
    const body = (nl === -1 ? "" : section.slice(nl + 1)).trim();
    const match = headingPattern.exec(heading);
    if (!match) continue;
    cards.push({ id: match[1]!, title: match[2]!.trim(), body });
  }
  return cards;
}

function skillDocTitle(text: string, fallback: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ")) return trimmed.slice(2).trim();
  }
  return fallback;
}

function excerptAround(text: string, query: string, max: number): string {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return capText(text, max);
  const start = Math.max(0, idx - 200);
  return capText(text.slice(start, start + max), max);
}

type LookupScope = "global" | "project";
const PROJECT_BLOCK_RE = /<!--\s*AGENT-METHODOLOGY-PROJECT:BEGIN(?:\s+[^>]*)?\s*-->([\s\S]*?)<!--\s*AGENT-METHODOLOGY-PROJECT:END\s*-->/;

function resolveLookupProjectRoot(projectDir: string, config: LooseConfig | null): string {
  const dir = normalizeProjectPath(projectDir);
  let best: string | undefined;
  for (const entry of readRegisteredProjects(config)) {
    const root = normalizeProjectPath(entry.rootPath);
    // The native Windows path.relative comparison is case-insensitive.
    const relative = path.relative(root, dir);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
    if (!best || root.length > best.length) best = root;
  }
  return best ?? dir;
}

function skillMatch(
  dir: string,
  name: string,
  text: string,
  scope: LookupScope,
  query?: string,
): EvolverLookupMatch {
  return {
    kind: "skill",
    id: name,
    title: skillDocTitle(text, name),
    excerpt: query ? excerptAround(text, query, 1200) : capText(text, 1200),
    path: `${dir}/${name}/SKILL.md`,
    scope,
  };
}

/** Validate the actual file and its resolved parent chain before reading any pack content. */
function readLookupFile(root: string, file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 512 * 1024) return null;
    const realRoot = fs.realpathSync(root);
    const realFile = fs.realpathSync(file);
    const relative = path.relative(realRoot, realFile);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return null;
    return fs.readFileSync(realFile, "utf8");
  } catch {
    return null;
  }
}

function readLookupManifest(root: string, file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readLookupFile(root, file) ?? "null");
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function readPlaybook(
  root: string,
  scope: LookupScope,
  name: string | null,
  globalRoot: string,
): EvolverLookupMatch | null {
  if (!name || !/^(?:project|methodology)-[a-z0-9._-]*$/i.test(name)) return null;
  if (scope === "project") {
    const dir = ".agents/skills";
    const text = readLookupFile(root, path.join(root, dir, name, "SKILL.md"));
    if (text !== null) return skillMatch(dir, name, text, "project");
  }
  if (name.startsWith("methodology-")) {
    // Follow an explicit project playbook reference to the shared skill, not a global keyword search.
    const dir = "skills";
    const text = readLookupFile(globalRoot, path.join(globalRoot, dir, name, "SKILL.md"));
    if (text !== null) return skillMatch(dir, name, text, "global");
  }
  return null;
}

function lookupPack(root: string, scope: LookupScope, query: string, globalRoot: string): EvolverLookupMatch[] {
  const project = scope === "project";
  const exactId = /^(P|PP)-[A-Z]+-\d{2}$/i.exec(query);
  if (exactId && (exactId[1]!.toUpperCase() === "PP") !== project) return [];

  const manifest = readLookupManifest(root, project ? projectManifestPath(root) : path.join(root, "manifest.json"));
  const principles = Array.isArray(manifest?.principles) ? manifest.principles.filter(isRecord) : [];
  const skills = Array.isArray(manifest?.skills) ? manifest.skills.filter(isRecord) : [];
  const cardsFile = project ? "AGENTS.md" : "CORE.md";
  const text = readLookupFile(root, path.join(root, cardsFile)) ?? "";
  const cards = project
    ? parsePrincipleCards(PROJECT_BLOCK_RE.exec(text)?.[1] ?? "", /^(PP-[A-Z]+-\d{2})\s+(.+)$/)
    : parsePrincipleCards(text, /^(P-[A-Z]+-\d{2})\s+(.+)$/);

  const matches: EvolverLookupMatch[] = [];
  if (exactId) {
    const id = query.toUpperCase();
    const meta = principles.find((principle) => asString(principle.id)?.toUpperCase() === id);
    const card = cards.find((candidate) => candidate.id === id);
    if (!meta && !card) return matches;
    matches.push({
      kind: "principle",
      id,
      title: asString(meta?.title) ?? card?.title ?? id,
      excerpt: capText(card?.body ?? JSON.stringify(meta), 800),
      path: cardsFile,
      scope,
    });
    const playbook = readPlaybook(root, scope, asString(meta?.playbook), globalRoot);
    if (playbook) matches.push(playbook);
    return matches;
  }

  const skillsDir = project ? ".agents/skills" : "skills";
  const prefix = project ? "project-" : "methodology-";
  const skillDocs = new Map<string, string>();
  try {
    for (const name of fs.readdirSync(path.join(root, skillsDir))) {
      if (!name.startsWith(prefix)) continue;
      const doc = readLookupFile(root, path.join(root, skillsDir, name, "SKILL.md"));
      if (doc !== null) skillDocs.set(name, doc);
    }
  } catch {
    // No skills directory: principle cards alone still answer queries.
  }

  const lower = query.toLowerCase();
  const matchedSkills = new Set<string>();
  for (const [name, doc] of skillDocs) {
    const description = asString(skills.find((skill) => asString(skill.name) === name)?.description) ?? "";
    if (name.toLowerCase().includes(lower) || lower.includes(name.toLowerCase()) || description.toLowerCase().includes(lower)) {
      matches.push(skillMatch(skillsDir, name, doc, scope, query));
      matchedSkills.add(name);
    }
  }
  for (const card of cards) {
    const meta = principles.find((principle) => asString(principle.id) === card.id);
    const haystack = `${card.id} ${card.title} ${card.body} ${asString(meta?.targetMistakeClass) ?? ""}`.toLowerCase();
    if (haystack.includes(lower)) {
      matches.push({ kind: "principle", id: card.id, title: card.title, excerpt: capText(card.body, 800), path: cardsFile, scope });
    }
  }
  for (const [name, doc] of skillDocs) {
    if (!matchedSkills.has(name) && doc.toLowerCase().includes(lower)) {
      matches.push(skillMatch(skillsDir, name, doc, scope, query));
    }
  }
  return matches;
}

/** Read compact excerpts from the requested methodology scopes without running the CLI. */
export async function lookupMethodology(
  query: string,
  opts: EvolverBridgeOptions & { scope?: LookupScope | "all"; projectDir?: string } = {},
): Promise<EvolverLookupResult> {
  if (opts.signal?.aborted) return { ok: false, query, matches: [], error: "执行已取消" };
  const trimmed = query.trim();
  if (!trimmed) return { ok: false, query, matches: [], error: "检索词不能为空" };
  const scope = opts.scope ?? "all";
  const projectDir = opts.projectDir?.trim();
  if (scope === "project" && !projectDir) {
    return { ok: false, query: trimmed, matches: [], error: "检索项目方法论需要提供项目目录" };
  }
  try {
    const evolverHome = resolveDataHome(opts.evolverHome);
    const { config } = readLooseConfig(evolverHome);
    const localRepo = resolveLocalRepo(evolverHome, config);
    const projectMatches = scope !== "global" && projectDir
      ? lookupPack(resolveLookupProjectRoot(projectDir, config), "project", trimmed, localRepo)
      : [];
    let globalMatches: EvolverLookupMatch[] = [];
    if (scope !== "project") {
      if (fs.existsSync(localRepo)) {
        globalMatches = lookupPack(localRepo, "global", trimmed, localRepo);
      } else if (projectMatches.length === 0) {
        return { ok: false, query: trimmed, matches: [], error: `方法论包目录不存在：${localRepo}（请先执行 agent-evolver subscribe / sync）` };
      }
    }

    // Keep the existing excerpt cap while reserving room for hits from both packs.
    const limit = 8;
    const globalLimit = Math.max(limit / 2, limit - projectMatches.length);
    const matches = [...globalMatches.slice(0, globalLimit), ...projectMatches].slice(0, limit);
    return { ok: true, query: trimmed, matches, error: null };
  } catch (error) {
    return { ok: false, query: trimmed, matches: [], error: errorMessage(error) };
  }
}
