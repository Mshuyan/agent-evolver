import type { SkillUpdate } from "../types.js";
import fs from "node:fs";
import path from "node:path";
import type { PackManifest, PrincipleMeta, ProposedPrincipleChange, RevertedVersionRange } from "../types.js";
import { writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";
import { compareSemverStrings, parseSemverTuple } from "../utils/git.js";
import { escapeRegex } from "./lint-shared.js";

/**
 * Read and structurally validate manifest.json. Throws a clear, actionable
 * error when the file is missing, corrupt, or lacks the required base shape
 * (schemaVersion / packVersion / principles[] / skills[]).
 */
export function readManifest(packDir: string): PackManifest {
  const manifestPath = path.join(packDir, "manifest.json");
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    throw new Error(`Cannot read pack manifest at ${manifestPath}: ${(err as Error).message}`);
  }
  return parseManifest(raw, manifestPath);
}

export function parseManifest(raw: string, manifestPath: string): PackManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt pack manifest JSON at ${manifestPath}: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid pack manifest at ${manifestPath}: expected a JSON object`);
  }
  const m = parsed as Record<string, unknown>;
  if (m.schemaVersion !== 1) {
    throw new Error(
      `Invalid pack manifest at ${manifestPath}: schemaVersion must be 1, got ${JSON.stringify(m.schemaVersion)}`
    );
  }
  if (typeof m.packVersion !== "string" || parseSemverTuple(m.packVersion) === null) {
    throw new Error(
      `Invalid pack manifest at ${manifestPath}: packVersion must be a semver string, got ${JSON.stringify(m.packVersion)}`
    );
  }
  if (m.revertedVersionRanges !== undefined && !validRevertedVersionRanges(m.revertedVersionRanges)) {
    throw new Error(`Invalid pack manifest at ${manifestPath}: invalid revertedVersionRanges`);
  }
  if (!Array.isArray(m.principles)) {
    throw new Error(`Invalid pack manifest at ${manifestPath}: principles must be an array`);
  }
  if (!Array.isArray(m.skills)) {
    throw new Error(`Invalid pack manifest at ${manifestPath}: skills must be an array`);
  }
  for (const p of m.principles) {
    if (!p || typeof p !== "object" || typeof (p as Record<string, unknown>).id !== "string") {
      throw new Error(
        `Invalid pack manifest at ${manifestPath}: every principles entry must be an object with a string id`
      );
    }
  }
  for (const s of m.skills) {
    const rec = s as Record<string, unknown> | null;
    if (
      !rec ||
      typeof rec !== "object" ||
      typeof rec.name !== "string" ||
      typeof rec.path !== "string"
    ) {
      throw new Error(
        `Invalid pack manifest at ${manifestPath}: every skills entry must be an object with string name and path`
      );
    }
  }
  return parsed as PackManifest;
}

export function validRevertedVersionRanges(value: unknown): value is RevertedVersionRange[] {
  return Array.isArray(value) && value.every((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const { after, before } = entry as Partial<RevertedVersionRange>;
    return typeof after === "string" && /^\d+\.\d+\.\d+$/.test(after) &&
      typeof before === "string" && /^\d+\.\d+\.\d+$/.test(before) && compareSemverStrings(after, before) < 0;
  });
}

export function isRevertedVersion(
  version: string,
  ranges?: ReadonlyArray<RevertedVersionRange>,
): boolean {
  if (!ranges?.length) return false;
  const normalized = version.replace(/^v/, "");
  return ranges.some(({ after, before }) =>
    compareSemverStrings(after, normalized) < 0 && compareSemverStrings(normalized, before) < 0);
}

export function mergeRevertedVersionRanges(
  current: Pick<PackManifest, "revertedVersionRanges">,
  restored: Pick<PackManifest, "packVersion" | "revertedVersionRanges">,
  newVersion: string,
): RevertedVersionRange[] | undefined {
  const ranges = [...(current.revertedVersionRanges ?? []), ...(restored.revertedVersionRanges ?? [])];
  const after = restored.packVersion.replace(/^v/, "");
  if (compareSemverStrings(bumpSemver(after, "patch"), newVersion) < 0) {
    ranges.push({ after, before: newVersion });
  }
  return ranges.length ? [...new Map(ranges.map((range) => [range.after + ":" + range.before, range])).values()] : undefined;
}

export function writeManifest(packDir: string, manifest: PackManifest): void {
  writeJsonAtomic(path.join(packDir, "manifest.json"), manifest);
}

/** Edit Markdown body only; keep the original frontmatter bytes and delimiter. */
export function applySkillUpdate(skFile: string, update: SkillUpdate): void {
  const markdown = fs.readFileSync(skFile, "utf8");
  const frontmatter = /^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?^---[ \t]*(?:\r?\n|$)/m.exec(markdown);
  const prefix = frontmatter?.index === 0 ? frontmatter[0] : "";
  const body = markdown.slice(prefix.length);
  if (update.replaceBodyMarkdown !== undefined) {
    writeFileAtomic(skFile, prefix + (prefix && !prefix.endsWith("\n") ? "\n" : "") +
      update.replaceBodyMarkdown.trim() + "\n");
    return;
  }
  const content = (update.sectionMarkdown ?? update.appendSectionMarkdown)?.trim();
  if (!content) return;
  const heading = /^##[ \t]+(.+?)[ \t]*\r?$/m;
  const leading = heading.exec(content);
  const target = update.replaceSectionHeading?.trim().replace(/^##[ \t]+/, "") ||
    (leading?.index === 0 ? leading[1] : undefined);
  const section = target && leading?.index !== 0 ? "## " + target + "\n\n" + content : content;
  if (target) {
    // Ignore heading-like text inside Markdown fences.
    const headings: Array<{ title: string; index: number }> = [];
    let index = 0;
    let fence: string | undefined;
    for (const line of body.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      const marker = /^[ \t]{0,3}(\x60{3,}|~{3,})(.*)$/.exec(line.replace(/\r?\n$/, ""));
      if (marker?.[1]) {
        if (!fence) fence = marker[1];
        else if (fence[0] === marker[1][0] && marker[1].length >= fence.length && !marker[2]?.trim()) fence = undefined;
      } else if (!fence) {
        const match = heading.exec(line.replace(/\n$/, ""));
        if (match?.[1]) headings.push({ title: match[1], index });
      }
      index += line.length;
    }
    const match = headings.findIndex((item) => item.title === target);
    if (match !== -1) {
      const start = headings[match]!.index;
      const end = headings[match + 1]?.index ?? body.length;
      writeFileAtomic(skFile, prefix + body.slice(0, start) + section + (end < body.length ? "\n\n" : "\n") + body.slice(end));
      return;
    }
  }
  const trimmed = body.trimEnd();
  const separator = trimmed ? "\n\n" : prefix && !prefix.endsWith("\n") ? "\n\n" : prefix ? "\n" : "";
  writeFileAtomic(skFile, prefix + trimmed + separator + section + "\n");
}

export function bumpSemver(
  version: string,
  level: "patch" | "minor" | "major"
): string {
  const tuple = parseSemverTuple(version);
  if (!tuple) throw new Error(`Invalid semver version: ${version}`);
  const [maj, min, pat] = tuple;
  if (level === "major") return `${maj + 1}.0.0`;
  if (level === "minor") return `${maj}.${min + 1}.0`;
  return `${maj}.${min}.${pat + 1}`;
}

export function prependChangelogEntry(
  changelogPath: string,
  version: string,
  dateStr: string,
  bullets: string[],
  section: "Changed" | "Added" | "Rollback" = "Changed"
): void {
  const existing = fs.existsSync(changelogPath)
    ? fs.readFileSync(changelogPath, "utf8")
    : "# Changelog\n\nAll notable changes to `methodology-pack` will be documented in this file.\n";

  // Dedup guard: never write a second section for an already-recorded version.
  const versionHeadingRe = new RegExp(`^## \\[${escapeRegex(version)}\\]`, "m");
  if (versionHeadingRe.test(existing)) return;

  const entryLines = [
    `## [${version}] - ${dateStr}`,
    "",
    `### ${section}`,
    ...bullets.map((b) => `- ${b}`),
    "",
  ];
  const entry = entryLines.join("\n");

  const firstReleaseIdx = existing.search(/^## \[/m);
  if (firstReleaseIdx === -1) {
    writeFileAtomic(changelogPath, `${existing.trimEnd()}\n\n${entry}`);
    return;
  }

  const head = existing.slice(0, firstReleaseIdx).trimEnd();
  const tail = existing.slice(firstReleaseIdx);
  writeFileAtomic(changelogPath, `${head}\n\n${entry}${tail}`);
}

export interface ParsedCoreCard {
  id: string;
  title: string;
  body: string;
}

export function parseCoreSections(coreMarkdown: string): {
  preamble: string;
  cards: ParsedCoreCard[];
} {
  const marker = "## 核心认知原则";
  const markerIdx = coreMarkdown.indexOf(marker);
  let preamble: string;
  let cardsChunk: string;

  if (markerIdx !== -1) {
    const afterMarker = markerIdx + marker.length;
    preamble = coreMarkdown.slice(0, afterMarker).trimEnd();
    cardsChunk = coreMarkdown.slice(afterMarker);
  } else {
    const firstCard = coreMarkdown.search(/^### P-/m);
    preamble = (firstCard === -1 ? coreMarkdown : coreMarkdown.slice(0, firstCard)).trimEnd();
    cardsChunk = firstCard === -1 ? "" : coreMarkdown.slice(firstCard);
  }

  const rawSections = cardsChunk.split(/^### /m).slice(1);
  const cards: ParsedCoreCard[] = [];
  for (const sec of rawSections) {
    const nl = sec.indexOf("\n");
    const heading = (nl === -1 ? sec : sec.slice(0, nl)).trim();
    const body = (nl === -1 ? "" : sec.slice(nl + 1)).trim();
    const match = /^(P-[A-Z]+-\d{2})\s+(.+)$/.exec(heading);
    if (!match) continue;
    cards.push({ id: match[1]!, title: match[2]!.trim(), body });
  }
  return { preamble, cards };
}

export function formatPrincipleCardBody(change: ProposedPrincipleChange): string {
  return [
    `- **触发**：${change.trigger}`,
    `- **动作**：${change.actionText}`,
    `- **反模式**：${change.antiPattern}`,
    `- **自检**：${change.selfCheck}`,
  ].join("\n");
}

/** Replace known card fields in place without rebuilding surrounding Markdown blocks. */
export function patchCoreCards(original: string, finalCards: ParsedCoreCard[]): string {
  const known = new Map(finalCards.map((card) => [card.id, card]));
  const sections = [...original.matchAll(/^#{1,3} [^\r\n]+/gm)];
  const field = /^- \*\*(触发|动作|反模式|自检)\*\*[:：][^\r\n]*/gm;
  let output = original.slice(0, sections[0]?.index ?? original.length);
  for (let index = 0; index < sections.length; index++) {
    const heading = sections[index]!;
    const span = original.slice(heading.index, sections[index + 1]?.index);
    const identity = /^### ((?:P|PP)-[A-Z]+-\d{2})\s+(.+)$/.exec(heading[0]);
    if (!identity) { output += span; continue; }
    const card = known.get(identity[1]!);
    if (!card) continue;
    known.delete(card.id);
    const body = span.slice(heading[0].length);
    const changes = new Map([...card.body.matchAll(field)].map((match) => [match[1]!, match[0]]));
    const updated = body.replace(field, (line, key: string) => {
      const change = changes.get(key);
      changes.delete(key);
      return change ?? line;
    });
    output += `### ${card.id} ${card.title}` + (changes.size
      ? updated.trimEnd() + "\n" + [...changes.values()].join("\n") + "\n\n" : updated);
  }
  if (known.size) {
    output = output.trimEnd() + "\n\n" + [...known.values()]
      .map((card) => `### ${card.id} ${card.title}\n${card.body}`).join("\n\n") + "\n";
  }
  return output;
}

const DEMOTED_SECTION_HEADING = "## 下沉细则（从 CORE.md 迁入）";
const DEMOTED_SECTION_RE = /^## 下沉细则（从 CORE\.md 迁入）[ \t]*$/m;

/**
 * Sink a demoted principle's operational guidance into its target skill BEFORE
 * the card is removed from CORE.md / manifest.principles.
 *
 * - Target file: `skills/<change.demoteToSkill || principle.playbook>/SKILL.md`.
 * - Content: `change.demotedGuidance` when provided, otherwise the original
 *   card body is preserved verbatim.
 * - Idempotent: if the SKILL.md already contains a sink entry for this
 *   principle ID (a `### <id>` heading or the ID inside the sink section),
 *   no write happens. Prose mentions elsewhere do not suppress the first
 *   sink. All writes are atomic.
 */
function sinkDemotedPrinciple(
  packDir: string,
  change: ProposedPrincipleChange,
  card: ParsedCoreCard | undefined,
  meta: PrincipleMeta | undefined
): void {
  const skillName = change.demoteToSkill || meta?.playbook;
  if (!skillName) {
    throw new Error(
      `Cannot demote ${change.id}: no target skill (change.demoteToSkill or principle.playbook) available`
    );
  }
  if (
    skillName.includes("/") ||
    skillName.includes("\\") ||
    skillName.includes("..") ||
    path.isAbsolute(skillName)
  ) {
    throw new Error(`Cannot demote ${change.id}: unsafe target skill name "${skillName}"`);
  }
  const skillFile = path.join(packDir, "skills", skillName, "SKILL.md");
  if (!fs.existsSync(skillFile)) {
    throw new Error(
      `Cannot demote ${change.id}: target skill file does not exist: skills/${skillName}/SKILL.md`
    );
  }

  const existing = fs.readFileSync(skillFile, "utf8");
  const sectionMatch = DEMOTED_SECTION_RE.exec(existing);

  // Idempotent: skip when this principle was already sunk into this file
  // (a `### <id>` sink entry, or the ID inside the sink section). A mere
  // prose mention of the ID elsewhere (e.g. the skill intro referencing its
  // core principles) must NOT suppress the first sink, otherwise the card
  // body would be lost on demote.
  const sinkEntryRe = new RegExp(`^### ${escapeRegex(change.id)}\\b`, "m");
  if (sinkEntryRe.test(existing)) return;
  if (sectionMatch) {
    const afterHeading = sectionMatch.index + sectionMatch[0].length;
    const nextSectionRel = existing.slice(afterHeading).search(/^## /m);
    const sectionBody =
      nextSectionRel === -1
        ? existing.slice(afterHeading)
        : existing.slice(afterHeading, afterHeading + nextSectionRel);
    if (sectionBody.includes(change.id)) return;
  }

  const guidance =
    change.demotedGuidance && change.demotedGuidance.trim().length > 0
      ? change.demotedGuidance.trim()
      : (card?.body ?? "").trim();
  if (!guidance) return; // Nothing to preserve.

  const title = card?.title ?? meta?.title ?? change.title;
  const entry = `### ${change.id} ${title}\n\n${guidance}`;

  let updated: string;
  if (!sectionMatch) {
    updated = `${existing.trimEnd()}\n\n${DEMOTED_SECTION_HEADING}\n\n${entry}\n`;
  } else {
    const afterHeading = sectionMatch.index + sectionMatch[0].length;
    const nextSectionRel = existing.slice(afterHeading).search(/^## /m);
    const insertAt = nextSectionRel === -1 ? existing.length : afterHeading + nextSectionRel;
    const before = existing.slice(0, insertAt).trimEnd();
    const after = existing.slice(insertAt);
    updated =
      after.length === 0
        ? `${before}\n\n${entry}\n`
        : `${before}\n\n${entry}\n\n${after}`;
  }
  writeFileAtomic(skillFile, updated);
}

export function applyCoreAndManifestChanges(
  packDir: string,
  changes: ProposedPrincipleChange[],
  nextVersion: string
): void {
  const corePath = path.join(packDir, "CORE.md");
  const manifest = readManifest(packDir);
  const coreText = fs.readFileSync(corePath, "utf8");
  const { cards } = parseCoreSections(coreText);

  const cardMap = new Map<string, ParsedCoreCard>(cards.map((c) => [c.id, c]));
  const orderedIds = cards.map((c) => c.id);
  const metaMap = new Map(manifest.principles.map((p) => [p.id, p]));

  for (const ch of changes) {
    if (ch.action === "merge" && ch.replacesIds) {
      for (const oldId of ch.replacesIds) {
        cardMap.delete(oldId);
        metaMap.delete(oldId);
      }
    }

    if (ch.action === "promote") {
      // Graduation: probation -> active, keeping the card content untouched.
      const meta = metaMap.get(ch.id);
      if (meta && meta.status === "probation") {
        metaMap.set(ch.id, { ...meta, status: "active", lastTouchedIn: nextVersion });
      }
      continue;
    }

    if (ch.action === "deprecate" || ch.action === "demote") {
      if (ch.action === "demote") {
        // Preserve operational detail inside the target skill BEFORE removal.
        sinkDemotedPrinciple(packDir, ch, cardMap.get(ch.id), metaMap.get(ch.id));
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
      ...existingMeta,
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

  const finalCards: ParsedCoreCard[] = [];
  const finalMeta = [];
  for (const id of orderedIds) {
    const c = cardMap.get(id);
    const m = metaMap.get(id);
    if (c && m) {
      finalCards.push(c);
      finalMeta.push(m);
    }
  }

  const updatedCore = patchCoreCards(coreText, finalCards).replace(
    /(`CORE\.md`\s+v)\d+\.\d+\.\d+/,
    `$1${nextVersion}`
  );
  writeFileAtomic(corePath, updatedCore);

  manifest.packVersion = nextVersion;
  manifest.updatedAt = new Date().toISOString();
  manifest.principles = finalMeta;
  writeManifest(packDir, manifest);
}
