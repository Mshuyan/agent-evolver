import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getGlobalDenylistPatterns, saveConfig } from "../config.js";
import { fingerprintPackTree } from "../pack/review-content.js";
import { lintPack } from "../pack/lint.js";
import { readManifest } from "../pack/manifest.js";
import type { EvolverPaths } from "../paths.js";
import { expandTilde } from "../paths.js";
import type {
  DeploymentRecord,
  EvolverConfig,
  SyncState,
  TargetName,
} from "../types.js";
import {
  appendJsonl,
  copyDirAtomic,
  ensureDir,
  extractManagedBlockBody,
  readJson,
  readJsonl,
  writeJsonAtomic,
} from "../utils/fs.js";
import {
  gitClone,
  gitFetchAndPull,
  gitHeadHash,
  gitLatestSemverTag,
  gitLsRemoteHead,
  gitLsRemoteTags,
  isBareGitRepo,
  isGitRepo,
  resolveGitRemote,
} from "../utils/git.js";
import { withFileLockSync } from "../utils/lock.js";
import { antigravityHookPresent, claudeHookPresent } from "./hooks.js";
import { snapshotManagedPackSkills, syncTargets, targetSkillsPresent, type SyncTargetsOptions } from "./targets.js";

export interface SyncNowOptions {
  ifStale?: boolean;
  noPull?: boolean;
  projectDir?: string;
  quiet?: boolean;
  cliEntryPath?: string;
  /** Bypass the idempotent skip and deployment-record dedup. */
  force?: boolean;
}

export interface SyncNowResult {
  skipped: boolean;
  reason?: string;
  pulled: boolean;
  version: string | null;
  syncedTargets: TargetName[];
  incompleteTargets: TargetName[];
  skippedTargets: ReturnType<typeof syncTargets>["skippedTargets"];
  /** Non-fatal problems (offline fallback, hook install skips, ...). */
  warnings?: string[];
}

/**
 * On-disk sync state extended with the target fingerprint used for the
 * idempotent skip. Extra fields are additive: readers of the canonical
 * `SyncState` shape keep working unchanged.
 */
interface SyncStateExtended extends SyncState {
  syncedTargets?: TargetName[];
  claudeMode?: "rules" | "claude-md";
  syncHooks?: boolean;
  packContentDigest?: string;
  hadWarnings?: boolean;
  remoteSource?: string;
  remoteBranch?: string;
}

const EMPTY_STATE: SyncStateExtended = {
  lastCheckedAt: new Date(0).toISOString(),
  lastSyncedAt: null,
  currentVersion: null,
  remoteHash: null,
  lastRemoteTag: null,
};

export function isSyncStateStale(
  syncStateFile: string,
  ttlHours: number,
  nowMs = Date.now()
): boolean {
  if (!fs.existsSync(syncStateFile)) return true;
  const state = readJson<SyncState | null>(syncStateFile, null);
  if (!state || !state.lastCheckedAt) return true;
  const checkedMs = Date.parse(state.lastCheckedAt);
  if (!Number.isFinite(checkedMs)) return true;
  return nowMs - checkedMs >= Math.max(1, ttlHours) * 3600 * 1000;
}

function lintErrors(packDir: string, config: EvolverConfig): string | null {
  const lint = lintPack(packDir, {
    extraDenylist: getGlobalDenylistPatterns(config),
  });
  if (lint.ok) return null;
  return lint.issues
    .filter((i) => i.severity === "error")
    .map((i) => `${i.code}: ${i.message}`)
    .join("; ");
}

function hasUsableLocalPack(localRepo: string): boolean {
  return (
    fs.lstatSync(localRepo, { throwIfNoEntry: false })?.isDirectory() === true &&
    fs.existsSync(path.join(localRepo, "CORE.md")) &&
    fs.existsSync(path.join(localRepo, "manifest.json"))
  );
}

function expectedSyncTargets(config: EvolverConfig, paths: EvolverPaths): TargetName[] {
  return config.targets.enabled.filter(
    (t) => t !== "codex" || fs.existsSync(paths.codexDir)
  );
}

function sameTargetSet(a: readonly TargetName[], b: readonly TargetName[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set<TargetName>(a);
  return b.every((t) => set.has(t));
}

function managedBlockPresent(filePath: string): boolean {
  try {
    return (
      fs.existsSync(filePath) &&
      extractManagedBlockBody(fs.readFileSync(filePath, "utf8")) !== null
    );
  } catch {
    return false;
  }
}

function targetArtifactsPresent(
  target: TargetName,
  config: EvolverConfig,
  paths: EvolverPaths
): boolean {
  switch (target) {
    case "claude":
      return config.targets.claudeMode === "claude-md"
        ? managedBlockPresent(paths.claudeMdFile)
        : fs.lstatSync(paths.claudeRulesFile, { throwIfNoEntry: false })?.isFile() === true;
    case "antigravity":
      return fs.lstatSync(path.join(paths.antigravityPluginDir, "rules", "AGENTS.md"), { throwIfNoEntry: false })?.isFile() === true;
    case "dsh":
      return managedBlockPresent(paths.dshAgentsMd);
    case "opencode":
      return managedBlockPresent(paths.opencodeAgentsMd);
    case "codex":
      return managedBlockPresent(paths.codexAgentsMd);
    case "shared-agents":
      return fs.existsSync(paths.sharedAgentsSkillsDir);
  }
}

function installedTargetsMatch(
  packDir: string, config: EvolverConfig, paths: EvolverPaths, state: SyncStateExtended, digest: string,
): boolean {
  const expected = expectedSyncTargets(config, paths);
  try {
    return state.hadWarnings === false &&
      state.packContentDigest === digest &&
      state.currentVersion === readManifest(packDir).packVersion &&
      state.syncedTargets !== undefined && sameTargetSet(state.syncedTargets, expected) &&
      state.claudeMode === config.targets.claudeMode && state.syncHooks === config.targets.syncHooks &&
      expected.every((target) =>
        targetArtifactsPresent(target, config, paths) && targetSkillsPresent(packDir, target, paths) &&
        (!config.targets.syncHooks ||
          (target === "claude" ? claudeHookPresent(paths.claudeSettingsFile, paths.evolverHome) :
            target === "antigravity" ? antigravityHookPresent(paths.antigravityPluginDir) : true)));
  } catch {
    return false;
  }
}

function emitWarnings(warnings: string[], opts?: SyncNowOptions): void {
  if (!opts?.quiet && warnings.length > 0) {
    process.stderr.write(warnings.map((w) => `Warning: ${w}`).join("\n") + "\n");
  }
}

function stageAndActivatePack(
  localRepo: string, config: EvolverConfig, prepare: (staging: string) => void,
): void {
  const existing = fs.lstatSync(localRepo, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() ||
      (fs.readdirSync(localRepo).length > 0 && !hasUsableLocalPack(localRepo) &&
        !(isGitRepo(localRepo) && ["manifest.json", "CORE.md"].some((file) => fs.existsSync(path.join(localRepo, file))))))) {
    throw new Error("Refusing to replace a path not owned by the methodology pack: " + localRepo);
  }
  const parent = path.dirname(localRepo);
  ensureDir(parent);
  const staging = fs.mkdtempSync(path.join(parent, ".tmp-pack-"));
  try {
    prepare(staging);
    const errors = lintErrors(staging, config);
    if (errors) throw new Error("Staged pack failed lint check: " + errors);
    copyDirAtomic(staging, localRepo);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Subscribe to a pack source safely: clone/copy into a staging directory and
 * lint it there FIRST, then atomically replace localRepo. A failed clone or
 * invalid pack can never destroy an existing usable local pack.
 */
export function subscribePack(
  sourceLocation: string,
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: { cliEntryPath?: string }
): SyncNowResult {
  return withFileLockSync(paths.lockFile, () => {
    const localRepo = expandTilde(config.pack.localRepo, paths.homeDir);
    const resolvedSource = resolveGitRemote(sourceLocation);

    if (path.resolve(localRepo) !== resolvedSource) {
      stageAndActivatePack(localRepo, config, (staging) => {
        if (isGitRepo(resolvedSource) || isBareGitRepo(resolvedSource) || !fs.existsSync(resolvedSource)) {
          gitClone(resolvedSource, staging, config.pack.branch);
        } else {
          copyDirAtomic(resolvedSource, staging);
        }
      });
    } else {
      const errs = lintErrors(localRepo, config);
      if (errs) {
        throw new Error(`Subscribed pack failed lint check: ${errs}`);
      }
    }

    config.pack.remoteUrl = resolvedSource;
    saveConfig(paths, config);

    // Already holding the file lock: call the unlocked core directly.
    return syncNowUnlocked(config, paths, {
      noPull: true,
      cliEntryPath: opts?.cliEntryPath,
    });
  });
}

export function syncNow(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: SyncNowOptions
): SyncNowResult {
  return withPackWriteLock(config, paths, (sync) => sync(opts));
}

/** Serialize a pack write and any target synchronization or compensation it requires. */
export function withPackWriteLock<T>(
  config: EvolverConfig, paths: EvolverPaths, action: (sync: (options?: SyncNowOptions) => SyncNowResult) => T,
): T {
  return withFileLockSync(paths.lockFile, () => action((options) => syncNowUnlocked(config, paths, options)));
}

function syncNowUnlocked(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: SyncNowOptions
): SyncNowResult {
  const prevState = readJson<SyncStateExtended>(paths.syncStateFile, EMPTY_STATE);

  const localRepo = expandTilde(config.pack.localRepo, paths.homeDir);
  const projectDir = opts?.projectDir
    ? expandTilde(opts.projectDir, paths.homeDir)
    : undefined;
  // Explicit TTL throttling is independent of the content-based idempotent skip.
  if (opts?.ifStale && !opts.force && !projectDir && prevState.hadWarnings !== true &&
      !isSyncStateStale(paths.syncStateFile, config.pack.syncTtlHours) &&
      (prevState.packContentDigest === undefined || (hasUsableLocalPack(localRepo) &&
        installedTargetsMatch(localRepo, config, paths, prevState, fingerprintPackTree(localRepo))))) {
    return {
      skipped: true, reason: "ttl-fresh", pulled: false,
      version: prevState.currentVersion, syncedTargets: [], incompleteTargets: [], skippedTargets: [],
    };
  }

  let pulled = false;
  let remoteHash = prevState.remoteHash;
  let lastRemoteTag = prevState.lastRemoteTag;
  let remoteSource = prevState.remoteSource;
  let remoteBranch = prevState.remoteBranch;
  const warnings: string[] = [];
  let legacyInstalledSkills: SyncTargetsOptions["legacyInstalledSkills"];

  if (config.pack.remoteUrl && !opts?.noPull) {
    const remoteUrl = resolveGitRemote(config.pack.remoteUrl);
    const isRemoteGit =
      !fs.existsSync(remoteUrl) || isGitRepo(remoteUrl) || isBareGitRepo(remoteUrl);

    if (isRemoteGit) {
      try {
        const branch = config.pack.branch;
        const localIsGit = isGitRepo(localRepo);
        const remoteCwd = localIsGit ? localRepo : undefined;
        const headHash = gitLsRemoteHead(remoteUrl, branch, remoteCwd);
        if (!headHash) throw new Error("Remote pack unreachable: cannot resolve branch " + branch);
        const latestTag = gitLatestSemverTag(gitLsRemoteTags(remoteUrl, remoteCwd))?.tag ?? null;
        if (!localIsGit || prevState.remoteSource !== remoteUrl ||
            prevState.remoteBranch !== branch || headHash !== prevState.remoteHash ||
            latestTag !== prevState.lastRemoteTag) {
          if (prevState.syncedTargets?.length && hasUsableLocalPack(localRepo)) {
            try {
              if (readManifest(localRepo).packVersion === prevState.currentVersion &&
                  (!prevState.packContentDigest || fingerprintPackTree(localRepo) === prevState.packContentDigest)) {
                legacyInstalledSkills = { fingerprints: snapshotManagedPackSkills(localRepo), targets: prevState.syncedTargets };
              }
            } catch { /* No trustworthy legacy ownership evidence available. */ }
          }
          let fetchedHead: string | null = null;
          stageAndActivatePack(localRepo, config, (staging) => {
            if (!localIsGit) {
              gitClone(remoteUrl, staging, branch);
              fetchedHead = gitHeadHash(staging);
            } else {
              // Linked worktrees have a .git pointer into the live repo.
              // Copying that pointer would stage Git changes against the live index.
              if (!fs.lstatSync(path.join(localRepo, ".git")).isDirectory()) {
                throw new Error("Cannot stage a pull from a linked Git working tree");
              }
              copyDirAtomic(localRepo, staging);
              fetchedHead = gitFetchAndPull(staging, branch, remoteUrl);
            }
            if (fetchedHead !== headHash) throw new Error("Remote branch changed during staging; retry sync");
          });
          pulled = true;
        }
        remoteHash = headHash;
        lastRemoteTag = latestTag;
        remoteSource = remoteUrl;
        remoteBranch = branch;
      } catch (error) {
        if (!hasUsableLocalPack(localRepo)) throw error;
        warnings.push("Remote pack not activated (" + (error as Error).message + "); falling back to local pack");
      }
    }
  }

  if (!fs.existsSync(localRepo)) {
    throw new Error(
      `Local methodology pack repo not found at ${localRepo}. Run 'agent-evolver subscribe <path-or-git-url>' first.`
    );
  }

  const lintErrs = lintErrors(localRepo, config);
  if (lintErrs) {
    throw new Error(`Refusing to sync invalid methodology pack: ${lintErrs}`);
  }

  const manifest = readManifest(localRepo);

  const packContentDigest = fingerprintPackTree(localRepo);
  if (
    !opts?.force && !projectDir && !pulled && warnings.length === 0 &&
    installedTargetsMatch(localRepo, config, paths, prevState, packContentDigest)
  ) {
    const checkedAt = new Date().toISOString();
    writeJsonAtomic(paths.syncStateFile, { ...prevState, lastCheckedAt: checkedAt });
    emitWarnings(warnings, opts);
    return {
      skipped: true,
      reason: "up-to-date",
      pulled,
      version: manifest.packVersion,
      syncedTargets: [],
      incompleteTargets: [],
      skippedTargets: [],
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  const syncResult = syncTargets(localRepo, config, paths, {
    projectDir,
    legacyInstalledSkills,
    cliEntryPath: opts?.cliEntryPath,
  });
  warnings.push(...syncResult.warnings);

  const nowIso = new Date().toISOString();
  const host = os.hostname();
  const deployment: DeploymentRecord = {
    host,
    version: manifest.packVersion,
    deployedAt: nowIso,
    targets: syncResult.syncedTargets,
  };

  // Deployment dedup: identical version+targets as the latest same-host
  // record adds no information (unless forced or a project was synced).
  const priorDeployments = readJsonl<DeploymentRecord>(paths.deploymentsFile);
  let lastSameHost: DeploymentRecord | undefined;
  for (let i = priorDeployments.length - 1; i >= 0; i--) {
    const rec = priorDeployments[i]!;
    if (rec.host === host) {
      lastSameHost = rec;
      break;
    }
  }
  const duplicateDeployment =
    !opts?.force &&
    !projectDir &&
    lastSameHost !== undefined &&
    lastSameHost.version === deployment.version &&
    sameTargetSet(lastSameHost.targets ?? [], deployment.targets);

  // Ledger first, state second: a crash between the two can only cause a
  // harmless re-sync, never a state that claims an unrecorded deployment.
  if (!duplicateDeployment && (deployment.targets.length > 0 || syncResult.incompleteTargets.length === 0)) {
    appendJsonl(paths.deploymentsFile, deployment);
  }

  const nextState: SyncStateExtended = {
    lastCheckedAt: nowIso,
    lastSyncedAt: syncResult.incompleteTargets.length ? prevState.lastSyncedAt : nowIso,
    currentVersion: manifest.packVersion,
    remoteHash,
    lastRemoteTag,
    remoteSource,
    remoteBranch,
    packContentDigest,
    hadWarnings: warnings.length > 0,
    syncedTargets: syncResult.syncedTargets,
    claudeMode: config.targets.claudeMode,
    syncHooks: config.targets.syncHooks,
  };
  writeJsonAtomic(paths.syncStateFile, nextState);

  // Deduplicated registry of every project directory we have synced into.
  if (projectDir && syncResult.projectUpdated) {
    const registered = readJson<string[]>(paths.syncedProjectsFile, []);
    const list = Array.isArray(registered) ? registered : [];
    if (!list.includes(projectDir)) {
      list.push(projectDir);
      writeJsonAtomic(paths.syncedProjectsFile, list);
    }
  }

  emitWarnings(warnings, opts);
  return {
    skipped: false,
    pulled,
    version: manifest.packVersion,
    syncedTargets: syncResult.syncedTargets,
    incompleteTargets: syncResult.incompleteTargets,
    skippedTargets: syncResult.skippedTargets,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}
