import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPathWithinProject } from "../collect/collector.js";
import { DEFAULT_PROJECTS_CONFIG, saveConfig } from "../config.js";
import { loadRecentIncidents, loadRecentScorecards } from "../evolve/eval.js";
import {
  applyProjectReviewArtifact,
  ensureProjectPackSeeded,
  lintProjectPack,
  listProjectSnapshots,
  readProjectManifest,
  rollbackProjectFromSnapshot,
  saveProjectSnapshot,
  stageCurrentProjectPack,
  uninstallProjectArtifacts,
  writeProjectManifest,
} from "../pack/project-pack.js";
import {
  computeProjectId,
  resolveProjectPrivatePaths,
  resolveProjectRepoPaths,
  type EvolverPaths,
} from "../paths.js";
import type { EvolverConfig, ProjectEvolutionEntry, ProjectPublishMode } from "../types.js";
import { readJson } from "../utils/fs.js";
import { compareSemverStrings, gitResolveRepoRoot } from "../utils/git.js";
import { formatDateInTimezone } from "../utils/time.js";

function resolveLocalDir(dir: string): string {
  return path.resolve(dir.replace(/\\/g, "/"));
}

function samePath(a: string, b: string): boolean {
  return isPathWithinProject(a, b) && isPathWithinProject(b, a);
}

export function resolveCanonicalProjectRoot(dirPath = process.cwd()): string {
  const resolved = resolveLocalDir(dirPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error("Project directory does not exist or is not a directory: " + resolved);
  }
  const realDir = fs.realpathSync(resolved);
  return fs.realpathSync(gitResolveRepoRoot(realDir) ?? realDir);
}

export function findRegisteredProject(
  config: EvolverConfig,
  dirOrId = process.cwd()
): ProjectEvolutionEntry | undefined {
  const registered = config.projects?.registered ?? [];
  const byId = registered.find((entry) => entry.id === dirOrId);
  if (byId || registered.length === 0) return byId;
  const resolved = resolveLocalDir(dirOrId);
  const exact = registered.find((entry) => samePath(entry.rootPath, resolved));
  if (exact) return exact;
  let canonical = resolved;
  if (fs.existsSync(resolved)) canonical = fs.realpathSync(resolved);
  const gitRoot = gitResolveRepoRoot(canonical);
  return registered
    .filter((entry) => isPathWithinProject(canonical, entry.rootPath) ||
      (gitRoot !== null && samePath(entry.rootPath, gitRoot)))
    .sort((a, b) => b.rootPath.length - a.rootPath.length)[0];
}

function requireProject(config: EvolverConfig, dirOrId?: string): ProjectEvolutionEntry {
  const project = findRegisteredProject(config, dirOrId);
  if (!project) {
    throw new Error("Project is not registered: " + (dirOrId ?? process.cwd()) +
      ". Run 'agent-evolver project enable <dir>' first.");
  }
  return project;
}

export function enableProject(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts: {
    dir?: string;
    name?: string;
    publishMode?: ProjectPublishMode;
    syncClaudeProjectRules?: boolean;
    syncSkills?: boolean;
    keepDefaultScope?: boolean;
  } = {}
) {
  const rootPath = resolveCanonicalProjectRoot(opts.dir);
  if (opts.publishMode !== undefined && opts.publishMode !== "review" && opts.publishMode !== "auto") {
    throw new Error("Project publish mode must be review or auto");
  }
  const projects = config.projects ?? DEFAULT_PROJECTS_CONFIG;
  const defaultScopeAutoUpgraded = projects.defaultScope === "global" && !opts.keepDefaultScope;
  const existing = projects.registered.find((entry) => samePath(rootPath, entry.rootPath));
  const entry: ProjectEvolutionEntry = {
    id: existing?.id ?? computeProjectId(rootPath),
    rootPath,
    name: opts.name?.trim() || existing?.name || path.basename(rootPath) || rootPath,
    enabled: true,
    publishMode: opts.publishMode ?? existing?.publishMode ?? "review",
    syncClaudeProjectRules: opts.syncClaudeProjectRules ?? existing?.syncClaudeProjectRules ?? false,
    syncSkills: opts.syncSkills ?? existing?.syncSkills ?? true,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  };
  const updatedConfig: EvolverConfig = {
    ...config,
    projects: {
      ...projects,
      defaultScope: defaultScopeAutoUpgraded ? "all" : projects.defaultScope,
      registered: [...projects.registered.filter((p) => p.id !== entry.id), entry],
    },
  };
  saveConfig(paths, updatedConfig);
  const manifest = ensureProjectPackSeeded(entry);
  const privatePaths = resolveProjectPrivatePaths(paths, entry.id);
  const tag = "v" + manifest.packVersion;
  let snapshotDir = path.join(privatePaths.snapshotsDir, tag);
  if (!listProjectSnapshots(privatePaths).includes(tag)) {
    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-project-enable-"));
    try {
      const staged = stageCurrentProjectPack(entry, stagingDir);
      staged.skills = staged.skills.map((skill) => ({
        ...skill,
        path: skill.path.replace(/^\.agents[/\\]skills[/\\]/, "skills/"),
      }));
      writeProjectManifest(path.join(stagingDir, "manifest.json"), staged);
      snapshotDir = saveProjectSnapshot(privatePaths, manifest.packVersion, stagingDir);
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }
  return { ok: true as const, project: entry, manifest, snapshotDir, config: updatedConfig, defaultScopeAutoUpgraded };
}

export function disableProject(config: EvolverConfig, paths: EvolverPaths, dirOrId?: string): ProjectEvolutionEntry {
  const entry = { ...requireProject(config, dirOrId), enabled: false };
  const projects = config.projects!;
  saveConfig(paths, {
    ...config,
    projects: { ...projects, registered: projects.registered.map((p) => p.id === entry.id ? entry : p) },
  });
  return entry;
}

interface ReviewRecord {
  projectId?: string;
  newVersion?: string;
  reviewBundleDir?: string;
}

function pendingReviews(reviewsDir: string, projectId: string, currentVersion: string | null): string[] {
  if (!fs.existsSync(reviewsDir)) return [];
  return fs.readdirSync(reviewsDir)
    .filter((file) => file.endsWith(".json")).sort()
    .map((file) => path.join(reviewsDir, file))
    .filter((file) => {
      const record = readJson<ReviewRecord | null>(file, null);
      return record?.projectId === projectId && Boolean(record.reviewBundleDir && fs.existsSync(record.reviewBundleDir)) &&
        typeof record.newVersion === "string" &&
        (!currentVersion || compareSemverStrings(record.newVersion, currentVersion) > 0);
    });
}

function inspectManifest(entry: ProjectEvolutionEntry) {
  const { manifestFile } = resolveProjectRepoPaths(entry.rootPath);
  try {
    return fs.existsSync(manifestFile) ? readProjectManifest(manifestFile) : null;
  } catch {
    // Status still returns the precise manifest error via the linter.
    return null;
  }
}

export function listProjects(config: EvolverConfig, paths: EvolverPaths) {
  return (config.projects?.registered ?? []).map((entry) => {
    const privatePaths = resolveProjectPrivatePaths(paths, entry.id);
    const manifest = inspectManifest(entry);
    const packVersion = manifest?.packVersion ?? null;
    return {
      ...entry,
      packVersion,
      principleCount: manifest?.principles.length ?? 0,
      pendingReviewsCount: pendingReviews(privatePaths.reviewsDir, entry.id, packVersion).length,
      snapshotCount: listProjectSnapshots(privatePaths).length,
    };
  });
}

export function getProjectStatus(config: EvolverConfig, paths: EvolverPaths, dirOrId?: string) {
  const project = requireProject(config, dirOrId);
  const privatePaths = resolveProjectPrivatePaths(paths, project.id);
  const manifest = inspectManifest(project);
  const packVersion = manifest?.packVersion ?? null;
  const snapshots = listProjectSnapshots(privatePaths);
  const reviews = pendingReviews(privatePaths.reviewsDir, project.id, packVersion);
  const date = formatDateInTimezone(new Date(), config.schedule.timezone);
  return {
    project,
    manifest,
    packVersion,
    lint: lintProjectPack(project.rootPath, { extraDenylist: config.redaction.denylistPatterns }),
    snapshots,
    snapshotCount: snapshots.length,
    pendingReviews: reviews,
    pendingReviewsCount: reviews.length,
    latestScorecard: loadRecentScorecards(privatePaths.evalsDir, date, Infinity).at(-1) ?? null,
    recentIncidentsCount: loadRecentIncidents(privatePaths.incidentsDir, 7, date).length,
  };
}

export function applyProjectReview(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: { dirOrId?: string; reviewPath?: string }
) {
  const entry = requireProject(config, opts?.dirOrId);
  const privatePaths = resolveProjectPrivatePaths(paths, entry.id);
  const version = inspectManifest(entry)?.packVersion ?? null;
  const selected = opts?.reviewPath
    ? path.resolve(opts.reviewPath)
    : pendingReviews(privatePaths.reviewsDir, entry.id, version).at(-1);
  if (!selected) throw new Error("No pending review artifacts found for project " + entry.name);
  const jsonPath = fs.existsSync(selected) && fs.statSync(selected).isDirectory() ? selected + ".json" : selected;
  const record = readJson<ReviewRecord | null>(jsonPath, null);
  if (!record || record.projectId !== entry.id || !record.newVersion || !record.reviewBundleDir) {
    throw new Error("Invalid review artifact or wrong project: " + jsonPath);
  }
  if (version && compareSemverStrings(record.newVersion, version) <= 0) {
    throw new Error("Review version is not newer than the live project pack: " + record.newVersion);
  }
  const staged = readProjectManifest(path.join(record.reviewBundleDir, "manifest.json"));
  if (staged.projectId !== entry.id || staged.packVersion !== record.newVersion) {
    throw new Error("Review bundle project or version does not match: " + jsonPath);
  }
  return applyProjectReviewArtifact(entry, privatePaths, jsonPath, {
    extraDenylist: config.redaction.denylistPatterns,
  });
}

export function rollbackProject(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: { dirOrId?: string; toVersion?: string; reason?: string }
) {
  const entry = requireProject(config, opts?.dirOrId);
  const privatePaths = resolveProjectPrivatePaths(paths, entry.id);
  if (listProjectSnapshots(privatePaths).length === 0) {
    throw new Error("No project snapshots found for " + entry.name);
  }
  return rollbackProjectFromSnapshot(entry, privatePaths, {
    toVersion: opts?.toVersion,
    reason: opts?.reason,
    extraDenylist: config.redaction.denylistPatterns,
  });
}

export function uninstallProject(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: { dirOrId?: string; keepConfig?: boolean; removePrivate?: boolean }
) {
  const entry = requireProject(config, opts?.dirOrId);
  const privatePaths = resolveProjectPrivatePaths(paths, entry.id);
  const root = path.resolve(privatePaths.rootDir);
  const expectedParent = path.resolve(paths.projectsPrivateDir);
  const removePrivate = Boolean(opts?.removePrivate && fs.existsSync(root));
  if (removePrivate && (!samePath(path.dirname(root), expectedParent) ||
      fs.lstatSync(root).isSymbolicLink() ||
      !samePath(path.dirname(fs.realpathSync(root)), fs.realpathSync(expectedParent)))) {
    throw new Error("Refusing to remove a private directory outside the project store: " + root);
  }
  const removed = uninstallProjectArtifacts(entry);
  if (!opts?.keepConfig) {
    const projects = config.projects!;
    saveConfig(paths, {
      ...config,
      projects: { ...projects, registered: projects.registered.filter((p) => p.id !== entry.id) },
    });
  }
  if (removePrivate) fs.rmSync(root, { recursive: true, force: true });
  return { ok: true as const, project: entry, ...removed, removedPrivate: removePrivate };
}
