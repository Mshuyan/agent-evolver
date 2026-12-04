import fs from "node:fs";
import { isSamePath } from "../utils/platform.js";
import os from "node:os";
import path from "node:path";
import { isJsonObject } from "../collect/adapters/shared.js";
import { isPathWithinProject } from "../collect/collector.js";
import { DEFAULT_PROJECTS_CONFIG, saveConfig } from "../config.js";
import { loadRecentIncidents, loadRecentScorecards } from "../evolve/eval.js";
import {
  applyProjectReviewArtifact,
  ensureProjectPackSeeded,
  fingerprintProjectPack,
  lintProjectPack,
  listProjectSnapshots,
  readProjectManifest,
  rollbackProjectFromSnapshot,
  saveProjectSnapshot,
  stageCurrentProjectPack,
  uninstallProjectArtifacts,
} from "../pack/project-pack.js";
import { fingerprintReviewBundle, sha256 } from "../pack/review-content.js";
import { projectRollbackPendingStatus, readPendingProjectRollback, rollbackProjectReleaseLocked } from "../pack/project/rollback.js";
import {
  computeProjectId,
  resolveProjectPrivatePaths,
  resolveProjectRepoPaths,
  type EvolverPaths,
} from "../paths.js";
import type { EvolverConfig, ProjectEvolutionEntry, ProjectPublishMode } from "../types.js";
import { readJson } from "../utils/fs.js";
import { withFileLock, withFileLockSync } from "../utils/lock.js";
import { compareSemverStrings, gitResolveRepoRoot } from "../utils/git.js";
import { formatDateInTimezone } from "../utils/time.js";

function resolveLocalDir(dir: string): string {
  return path.resolve(dir.replace(/\\/g, "/"));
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
  const exact = registered.find((entry) => isSamePath(entry.rootPath, resolved));
  if (exact) return exact;
  let canonical = resolved;
  if (fs.existsSync(resolved)) canonical = fs.realpathSync(resolved);
  const gitRoot = gitResolveRepoRoot(canonical);
  return registered
    .filter((entry) => isPathWithinProject(canonical, entry.rootPath) ||
      (gitRoot !== null && isSamePath(entry.rootPath, gitRoot)))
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
  const existing = projects.registered.find((entry) => isSamePath(rootPath, entry.rootPath));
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
  const manifest = ensureProjectPackSeeded(entry);
  const privatePaths = resolveProjectPrivatePaths(paths, entry.id);
  const tag = "v" + manifest.packVersion;
  let snapshotDir = path.join(privatePaths.snapshotsDir, tag);
  if (!listProjectSnapshots(privatePaths).includes(tag)) {
    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-project-enable-"));
    try {
      stageCurrentProjectPack(entry, stagingDir);
      snapshotDir = saveProjectSnapshot(privatePaths, manifest.packVersion, stagingDir);
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }
  saveConfig(paths, updatedConfig);
  return { ok: true as const, project: entry, manifest, snapshotDir, config: updatedConfig, defaultScopeAutoUpgraded };
}

export function disableProject(config: EvolverConfig, paths: EvolverPaths, dirOrId?: string): ProjectEvolutionEntry {
  const entry = { ...requireProject(config, dirOrId), enabled: false };
  const privatePaths = resolveProjectPrivatePaths(paths, entry.id);
  return withFileLockSync(privatePaths.lockFile, () => {
    const projects = config.projects!;
    saveConfig(paths, {
      ...config,
      projects: { ...projects, registered: projects.registered.map((p) => p.id === entry.id ? entry : p) },
    });
    return entry;
  });
}

function pendingReviews(reviewsDir: string, projectId: string, currentVersion: string | null) {
  if (!fs.existsSync(reviewsDir)) return [];
  return fs.readdirSync(reviewsDir, { withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith(".json"))
    .flatMap((file) => {
      const reviewArtifactPath = path.join(reviewsDir, file.name);
      const record = readJson<unknown>(reviewArtifactPath, null);
      if (!isJsonObject(record) || record.projectId !== projectId ||
          typeof record.reviewBundleDir !== "string" || !fs.existsSync(record.reviewBundleDir) ||
          typeof record.newVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(record.newVersion) ||
          (record.contentSha256 !== undefined &&
            (typeof record.contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.contentSha256))) ||
          (currentVersion && compareSemverStrings(record.newVersion, currentVersion) <= 0)) return [];
      const changes = isJsonObject(record.proposal) ? record.proposal.principleChanges : undefined;
      const principles = Array.isArray(changes) ? changes.flatMap((change: unknown) =>
        isJsonObject(change) && typeof change.id === "string" && typeof change.action === "string"
          ? [{ id: change.id, action: change.action, ...(typeof change.title === "string" ? { title: change.title } : {}) }]
          : []) : [];
      const failedSources = Array.isArray(record.failedSources) ? record.failedSources.flatMap((value: unknown) =>
        isJsonObject(value) && typeof value.source === "string" && typeof value.error === "string"
          ? [{ source: value.source, error: value.error }] : []) : [];
      return [{
        reviewArtifactPath, version: record.newVersion, principles,
        createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
        ...(typeof record.contentSha256 === "string" ? { contentSha256: record.contentSha256 } : {}),
        ...(typeof record.baseVersion === "string" ? { baseVersion: record.baseVersion } : {}),
        ...(typeof record.summary === "string" ? { summary: record.summary } : {}),
        ...(failedSources.length ? { failedSources } : {}),
      }];
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.reviewArtifactPath.localeCompare(a.reviewArtifactPath));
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
    lint: lintProjectPack(project.rootPath, { layout: "live", extraDenylist: config.redaction.denylistPatterns }),
    snapshots,
    snapshotCount: snapshots.length,
    pendingReviews: reviews,
    pendingReviewsCount: reviews.length,
    rollbackPending: projectRollbackPendingStatus(readPendingProjectRollback(privatePaths)),
    latestScorecard: loadRecentScorecards(privatePaths.evalsDir, date, Infinity).at(-1) ?? null,
    recentIncidentsCount: loadRecentIncidents(privatePaths.incidentsDir, 7, date).length,
  };
}

export function applyProjectReview(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: { dirOrId?: string; reviewPath?: string; expectedDigest?: string }
) {
  const entry = requireProject(config, opts?.dirOrId);
  const privatePaths = resolveProjectPrivatePaths(paths, entry.id);
  return withFileLockSync(privatePaths.lockFile, () => {
    const version = inspectManifest(entry)?.packVersion ?? null;
    const selected = opts?.reviewPath
      ? path.resolve(opts.reviewPath)
      : pendingReviews(privatePaths.reviewsDir, entry.id, version)[0]?.reviewArtifactPath;
    if (!selected) throw new Error("No pending review artifacts found for project " + entry.name);
    return applyProjectReviewArtifact(entry, privatePaths, selected, {
      extraDenylist: config.redaction.denylistPatterns, expectedDigest: opts?.expectedDigest,
    });
  });
}

export function rollbackProject(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: { dirOrId?: string; toVersion?: string; revertVersion?: string; preview?: boolean; expectedPreview?: string; reason?: string }
) {
  const entry = requireProject(config, opts?.dirOrId);
  const privatePaths = resolveProjectPrivatePaths(paths, entry.id);
  const preview = (version?: string) => {
    if (!version || opts?.revertVersion) throw new Error("Project rollback preview requires --to <version>");
    const snapshots = listProjectSnapshots(privatePaths);
    const target = "v" + version.replace(/^v/, "");
    if (!snapshots.includes(target)) throw new Error("Requested project rollback snapshot does not exist");
    const state = fingerprintProjectPack(entry);
    const releases = snapshots.filter((tag) => compareSemverStrings(tag, target) > 0 &&
      compareSemverStrings(tag, state.version) <= 0);
    const backups = [target, ...releases].map((tag) => [tag, fingerprintReviewBundle(path.join(privatePaths.snapshotsDir, tag))]);
    return { target, current: state.version, releases, confirmation: sha256(JSON.stringify([state, backups])) };
  };
  if (opts?.preview) return preview(opts.toVersion);
  if (opts?.revertVersion) {
    if (opts.toVersion || opts.expectedPreview) throw new Error("--to and --revert select different rollback operations");
    const revertVersion = opts.revertVersion;
    return withFileLock(privatePaths.lockFile, () => rollbackProjectReleaseLocked(config, paths, entry, privatePaths,
      { revertVersion, reason: opts.reason }));
  }
  return withFileLockSync(privatePaths.lockFile, () => {
    if (listProjectSnapshots(privatePaths).length === 0) {
      throw new Error("No project snapshots found for " + entry.name);
    }
    if (opts?.expectedPreview && preview(opts.toVersion).confirmation !== opts.expectedPreview) {
      throw new Error("Project rollback publications changed since preview");
    }
    return rollbackProjectFromSnapshot(entry, privatePaths, {
      toVersion: opts?.toVersion,
      reason: opts?.reason,
      extraDenylist: config.redaction.denylistPatterns,
    });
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
  if (removePrivate && (!isSamePath(path.dirname(root), expectedParent) ||
      fs.lstatSync(root).isSymbolicLink() ||
      !isSamePath(path.dirname(fs.realpathSync(root)), fs.realpathSync(expectedParent)))) {
    throw new Error("Refusing to remove a private directory outside the project store: " + root);
  }
  const removed = withFileLockSync(privatePaths.lockFile, () => {
    const artifacts = uninstallProjectArtifacts(entry);
    if (!opts?.keepConfig) {
      const projects = config.projects!;
      saveConfig(paths, {
        ...config,
        projects: { ...projects, registered: projects.registered.filter((p) => p.id !== entry.id) },
      });
    }
    if (removePrivate) {
      const lock = path.basename(privatePaths.lockFile);
      for (const child of fs.readdirSync(root)) {
        if (child === lock || child.startsWith(lock + ".")) continue;
        fs.rmSync(path.join(root, child), { recursive: true, force: true });
      }
    }
    return artifacts;
  });
  if (removePrivate) {
    try { fs.rmdirSync(root); } catch (error) {
      if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return { ok: true as const, project: entry, ...removed, removedPrivate: removePrivate && !fs.existsSync(root) };
}
