import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getGlobalDenylistPatterns, saveConfig } from "../config.js";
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
  isGitRepo,
} from "../utils/git.js";
import { withFileLockSync } from "../utils/lock.js";
import { syncTargets } from "./targets.js";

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
    fs.existsSync(localRepo) &&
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
      fs.readFileSync(filePath, "utf8").includes("AGENT-METHODOLOGY:BEGIN")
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
        : fs.existsSync(paths.claudeRulesFile);
    case "antigravity":
      return fs.existsSync(path.join(paths.antigravityPluginDir, "rules", "AGENTS.md"));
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

function emitWarnings(warnings: string[], opts?: SyncNowOptions): void {
  if (!opts?.quiet && warnings.length > 0) {
    process.stderr.write(warnings.map((w) => `Warning: ${w}`).join("\n") + "\n");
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
    const resolvedSource = fs.existsSync(sourceLocation)
      ? path.resolve(sourceLocation)
      : sourceLocation;

    if (path.resolve(localRepo) !== resolvedSource) {
      const parent = path.dirname(localRepo);
      ensureDir(parent);
      const token = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      const staging = path.join(parent, `.tmp-subscribe-${token}`);
      try {
        if (isGitRepo(resolvedSource) || !fs.existsSync(resolvedSource)) {
          gitClone(resolvedSource, staging, config.pack.branch);
        } else {
          copyDirAtomic(resolvedSource, staging);
        }
        const errs = lintErrors(staging, config);
        if (errs) {
          throw new Error(`Subscribed pack failed lint check: ${errs}`);
        }
        copyDirAtomic(staging, localRepo);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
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
  return withFileLockSync(paths.lockFile, () => syncNowUnlocked(config, paths, opts));
}

function syncNowUnlocked(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: SyncNowOptions
): SyncNowResult {
  const prevState = readJson<SyncStateExtended>(paths.syncStateFile, EMPTY_STATE);

  if (
    opts?.ifStale &&
    !isSyncStateStale(paths.syncStateFile, config.pack.syncTtlHours)
  ) {
    return {
      skipped: true,
      reason: "ttl-fresh",
      pulled: false,
      version: prevState.currentVersion,
      syncedTargets: [],
    };
  }

  const localRepo = expandTilde(config.pack.localRepo, paths.homeDir);
  const projectDir = opts?.projectDir
    ? expandTilde(opts.projectDir, paths.homeDir)
    : undefined;
  let pulled = false;
  let remoteHash = prevState.remoteHash;
  let lastRemoteTag = prevState.lastRemoteTag;
  const warnings: string[] = [];

  if (config.pack.remoteUrl && !opts?.noPull) {
    const remoteUrl = config.pack.remoteUrl;
    const isRemoteGit =
      !fs.existsSync(remoteUrl) || isGitRepo(remoteUrl);

    if (isRemoteGit) {
      try {
        if (!isGitRepo(localRepo)) {
          // Stage the clone so a failure cannot wipe existing local content.
          const parent = path.dirname(localRepo);
          ensureDir(parent);
          const token = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
          const staging = path.join(parent, `.tmp-sync-clone-${token}`);
          try {
            gitClone(remoteUrl, staging, config.pack.branch);
            copyDirAtomic(staging, localRepo);
          } finally {
            fs.rmSync(staging, { recursive: true, force: true });
          }
          pulled = true;
        } else {
          const remoteTags = gitLsRemoteTags(remoteUrl);
          const latestTag = gitLatestSemverTag(remoteTags);
          const headHash = gitLsRemoteHead(remoteUrl, config.pack.branch);
          const latestTagName = latestTag?.tag ?? null;
          const latestHash = latestTag?.hash ?? headHash;

          if (
            (latestTagName && latestTagName !== prevState.lastRemoteTag) ||
            (latestHash && latestHash !== prevState.remoteHash)
          ) {
            gitFetchAndPull(localRepo, config.pack.branch);
            pulled = true;
          }
          lastRemoteTag = latestTagName;
          remoteHash = latestHash ?? gitHeadHash(localRepo);
        }
      } catch (err) {
        // Offline tolerance: a reachable local pack keeps sync working.
        if (hasUsableLocalPack(localRepo)) {
          warnings.push(
            `Remote pack unreachable (${(err as Error).message}); falling back to local pack at ${localRepo}`
          );
          remoteHash = gitHeadHash(localRepo) ?? prevState.remoteHash;
        } else {
          throw err;
        }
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

  // Idempotent skip: remote tag/sha unchanged AND recorded version/sha/target
  // fingerprint matches AND key target artifacts exist -> only refresh
  // lastCheckedAt. Project syncs and --force always run.
  const expectedTargets = expectedSyncTargets(config, paths);
  if (
    !opts?.force &&
    !projectDir &&
    prevState.currentVersion === manifest.packVersion &&
    (remoteHash ?? null) === (prevState.remoteHash ?? null) &&
    (lastRemoteTag ?? null) === (prevState.lastRemoteTag ?? null) &&
    prevState.syncedTargets !== undefined &&
    sameTargetSet(prevState.syncedTargets, expectedTargets) &&
    prevState.claudeMode === config.targets.claudeMode &&
    prevState.syncHooks === config.targets.syncHooks &&
    expectedTargets.every((t) => targetArtifactsPresent(t, config, paths))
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
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  const syncResult = syncTargets(localRepo, config, paths, {
    projectDir,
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
  if (!duplicateDeployment) {
    appendJsonl(paths.deploymentsFile, deployment);
  }

  const nextState: SyncStateExtended = {
    lastCheckedAt: nowIso,
    lastSyncedAt: nowIso,
    currentVersion: manifest.packVersion,
    remoteHash: remoteHash ?? (isGitRepo(localRepo) ? gitHeadHash(localRepo) : null),
    lastRemoteTag: lastRemoteTag ?? `v${manifest.packVersion}`,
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
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}
