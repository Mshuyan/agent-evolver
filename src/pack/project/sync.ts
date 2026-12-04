import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveProjectRepoPaths, type ProjectPrivatePaths } from "../../paths.js";
import type {
  LintResult,
  ProjectEvolutionEntry,
  ProjectPackManifest,
  ProjectPrincipleMeta,
  ProposedPrincipleChange,
  ProposedSkillUpdate,
} from "../../types.js";
import {
  appendJsonl,
  copyDirAtomic,
  copyTreePreservingLinks,
  ensureDir,
  removeManagedBlock,
  upsertManagedBlock,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../utils/fs.js";
import { compareSemverStrings } from "../../utils/git.js";
import {
  assertRealSkillsDirectory,
  managedSkillsLedgerPath,
  readManagedSkills,
  removeOwnedSkill,
  writeManagedSkills,
} from "../../utils/managed-skills.js";
import { stringifyYamlScalar } from "../../utils/yaml.js";
import { escapeRegex, escapesDir, KEBAB_CASE_RE, skillSymlinkEscapes } from "../lint-shared.js";
import {
  applySkillUpdate,
  bumpSemver,
  formatPrincipleCardBody,
  isRevertedVersion,
  mergeRevertedVersionRanges,
  patchCoreCards,
  type ParsedCoreCard,
} from "../manifest.js";
import { fingerprintReviewBundle } from "../review-content.js";
import { ForwardRevertValidationError, reversePackTree, singleRevertedVersion, type InverseChoices } from "../forward-revert.js";
import { lintProjectPack } from "./lint.js";
import {
  createInitialProjectManifest,
  ensureProjectPackSeeded,
  extractProjectBlockBody,
  parseProjectCoreCards,
  PROJECT_MANAGED_MARKER,
  PROJECT_MANAGED_SKILL_PREFIX,
  readProjectManifest,
  renderProjectCharterMarkdown,
  writeProjectManifest,
} from "./manifest.js";

const PROJECT_DEMOTED_HEADING = "## 下沉细则（从项目核心原则迁入）";
const PROJECT_DEMOTED_HEADING_RE = /^## 下沉细则（从项目核心原则迁入）[ \t]*$/m;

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
  // Managed blocks trim their envelope on extraction; snapshots use a staged
  // file with a final newline. Normalize only that representation, not blocks.
  const coreText = charterBody.trim() ? charterBody.replace(/\r\n/g, "\n").trimEnd() + "\n" :
    renderProjectCharterMarkdown(project.name, manifest.packVersion, []);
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

  const nextCore = patchCoreCards(coreText || renderProjectCharterMarkdown(manifest.projectName, nextVersion, []),
    finalCards).replace(/(\bv)\d+\.\d+\.\d+\b/, `$1${nextVersion}`);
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
  opts?: { toVersion?: string; revertVersion?: string; reason?: string; extraDenylist?: string[]; inverseChoices?: InverseChoices }
): {
  newVersion: string;
  restoredFromVersion: string;
  lint: LintResult;
  updatedFiles: string[];
  revertedReleases: string[];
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
  if (opts?.toVersion && opts?.revertVersion) throw new Error("--to and --revert select different rollback operations");
  const normalized = (version: string) => version.startsWith("v") ? version : "v" + version;
  const selectedTag = opts?.revertVersion ? normalized(opts.revertVersion) : undefined;
  let targetTag: string | undefined;
  if (selectedTag) {
    if (!snapshots.includes(selectedTag) || compareSemverStrings(selectedTag, currentTag) > 0 ||
        isRevertedVersion(selectedTag, currentManifest.revertedVersionRanges)) {
      throw new Error("Selected project release is not available for rollback");
    }
    targetTag = snapshots.filter((tag) => compareSemverStrings(tag, selectedTag) < 0).at(-1);
  } else if (opts?.toVersion) {
    const norm = normalized(opts.toVersion);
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
    if (selectedTag) {
      stageCurrentProjectPack(project, stagingDir);
      reversePackTree(stagingDir, path.join(privatePaths.snapshotsDir, selectedTag),
        path.join(privatePaths.snapshotsDir, targetTag), stagingRoot, (dir) => readProjectManifest(path.join(dir, "manifest.json")), opts?.inverseChoices);
    } else {
      copyDirAtomic(path.join(privatePaths.snapshotsDir, targetTag), stagingDir, { preserveSymlinks: true });
    }
    const restoredManifest = readProjectManifest(path.join(stagingDir, "manifest.json"));
    const restoredCorePath = path.join(stagingDir, "CORE.md");
    const text = fs.readFileSync(restoredCorePath, "utf8");
    writeFileAtomic(restoredCorePath, text.replace(/(\bv)\d+\.\d+\.\d+\b/, `$1${newVersion}`));
    restoredManifest.revertedVersionRanges = selectedTag
      ? [...(currentManifest.revertedVersionRanges ?? []), singleRevertedVersion(selectedTag)]
      : mergeRevertedVersionRanges(currentManifest, restoredManifest, newVersion);
    restoredManifest.packVersion = newVersion;
    restoredManifest.updatedAt = new Date().toISOString();
    restoredManifest.changelogSummary = `${selectedTag ? "Revert " + selectedTag : "Rollback to " + targetTag}: ${opts?.reason ?? "Automated rollback"}`;
    writeJsonAtomic(path.join(stagingDir, "manifest.json"), restoredManifest);

    const lint = lintProjectPack(stagingDir, { extraDenylist: opts?.extraDenylist, layout: "staged" });
    if (!lint.ok) {
      throw new ForwardRevertValidationError(
        `Project rollback snapshot failed lint: ${lint.issues.map((i) => `[${i.code}] ${i.message}`).join("; ")}`
      );
    }

    const synced = syncProjectArtifacts(project, privatePaths, stagingDir, newVersion);
    return {
      newVersion,
      restoredFromVersion: targetTag.replace(/^v/, ""),
      lint,
      updatedFiles: synced.updatedFiles,
      revertedReleases: selectedTag ? [selectedTag] : snapshots.filter((tag) => compareSemverStrings(tag, targetTag) > 0 &&
        compareSemverStrings(tag, currentTag) <= 0),
    };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export function fingerprintProjectSkillTree(root: string, skill: ProjectPackManifest["skills"][number]): string | null {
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
      fingerprintProjectSkillTree(stagedDir, skill) !== fingerprintProjectSkillTree(project.rootPath, before);
  })) throw new Error("Publishing these changes would require project Skill syncing");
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
