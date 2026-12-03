import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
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
  copyTreePreservingLinks,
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
import { appendRunLog, resolveRunTrigger } from "../utils/run-log.js";
import { antigravityHookPresent, claudeHookPresent } from "./hooks.js";
import { reconcilePackLocked, withPackReconcileLock, type ReconcileOptions, type ReconcileOutcome, type ReconcileResult } from "./reconcile.js";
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
  reconcile?: ReconcileResult;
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
  remoteRetryPending?: boolean;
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
    let recovery: string | undefined;

    if (path.resolve(localRepo) !== resolvedSource) {
      const gitSource = isGitRepo(resolvedSource) || isBareGitRepo(resolvedSource) || !fs.existsSync(resolvedSource);
      const local = fs.lstatSync(localRepo, { throwIfNoEntry: false });
      if (gitSource && local?.isDirectory() && !isGitRepo(localRepo)) {
        recovery = bootstrapWithRecovery(localRepo, { ...config, pack: { ...config.pack, remoteUrl: resolvedSource } }, paths);
      }
      if (!recovery) {
        stageAndActivatePack(localRepo, config, (staging) => {
          if (gitSource) gitClone(resolvedSource, staging, config.pack.branch);
          else copyDirAtomic(resolvedSource, staging);
        });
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
    if (recovery) logRecovery(paths, config, [recovery]);
    const result = syncNowUnlocked(config, paths, {
      noPull: true,
      cliEntryPath: opts?.cliEntryPath,
    });
    return recovery ? { ...result, warnings: [...(result.warnings ?? []), recovery] } : result;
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

function remoteTtlFresh(config: EvolverConfig, paths: EvolverPaths, opts: SyncNowOptions | undefined, state: SyncStateExtended): boolean {
  return Boolean(opts?.ifStale && !opts.force && !opts.projectDir && !state.remoteRetryPending &&
    !isSyncStateStale(paths.syncStateFile, config.pack.syncTtlHours));
}

function ttlSkip(config: EvolverConfig, paths: EvolverPaths, opts: SyncNowOptions | undefined, state: SyncStateExtended): SyncNowResult | undefined {
  const localRepo = expandTilde(config.pack.localRepo, paths.homeDir);
  if (!remoteTtlFresh(config, paths, opts, state) || state.hadWarnings === true ||
      (state.packContentDigest !== undefined && !(hasUsableLocalPack(localRepo) &&
        installedTargetsMatch(localRepo, config, paths, state, fingerprintPackTree(localRepo))))) return;
  return {
    skipped: true, reason: "ttl-fresh", pulled: false,
    version: state.currentVersion, syncedTargets: [], incompleteTargets: [], skippedTargets: [],
  };
}

function legacySkillSnapshot(localRepo: string, state: SyncStateExtended): SyncTargetsOptions["legacyInstalledSkills"] {
  if (!state.syncedTargets?.length || !hasUsableLocalPack(localRepo)) return;
  try {
    if (readManifest(localRepo).packVersion === state.currentVersion &&
        (!state.packContentDigest || fingerprintPackTree(localRepo) === state.packContentDigest)) {
      return { fingerprints: snapshotManagedPackSkills(localRepo), targets: state.syncedTargets };
    }
  } catch { /* No trustworthy legacy ownership evidence available. */ }
}

function logRecovery(paths: EvolverPaths, config: EvolverConfig, warnings: readonly string[]): void {
  const recovery = warnings.filter((warning) => warning.includes("备份至 "));
  if (!recovery.length) return;
  const now = new Date().toISOString();
  try {
    appendRunLog(paths, config, { command: "sync", action: "recovery", scope: "global", trigger: resolveRunTrigger(),
      status: "warn", startedAt: now, finishedAt: now, durationMs: 0, summary: recovery.join("；"), details: { warnings: recovery } });
  } catch { /* Preserve the returned warnings even when logging is unavailable. */ }
}

function bootstrapWithRecovery(localRepo: string, config: EvolverConfig, paths: EvolverPaths): string | undefined {
  const existing = fs.lstatSync(localRepo, { throwIfNoEntry: false });
  if (!existing || (existing.isDirectory() && !fs.readdirSync(localRepo).length)) return;
  const absolute = path.resolve(localRepo);
  const relative = path.relative(absolute, path.resolve(paths.privateDir));
  if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("规则包目录与恢复存储重叠，不能安全接管");
  }
  const realDir = existing.isDirectory() ? fs.realpathSync(absolute) : absolute;
  const physicalRelative = path.relative(realDir, fs.realpathSync(paths.privateDir));
  if (!physicalRelative || (!physicalRelative.startsWith(".." + path.sep) && physicalRelative !== ".." && !path.isAbsolute(physicalRelative))) {
    throw new Error("规则包真实目录与恢复存储重叠，不能安全接管");
  }
  const source = resolveGitRemote(config.pack.remoteUrl!);
  ensureDir(path.dirname(absolute));
  const staging = fs.mkdtempSync(path.join(path.dirname(absolute), ".tmp-pack-"));
  const backupRoot = path.join(paths.privateDir, "recovery");
  const id = Date.now() + "-non-git-pack-" + randomUUID().replaceAll("-", "").slice(0, 12);
  const backup = path.join(backupRoot, id);
  try {
    try { gitClone(source, staging, config.pack.branch); }
    catch { throw new Error("暂时无法拉取订阅规则包，下次检查将自动重试"); }
    const lint = lintErrors(staging, config);
    if (lint) throw new Error("Staged pack failed lint check: " + lint);
    copyTreePreservingLinks(absolute, path.join(backup, "pack"));
    writeJsonAtomic(path.join(backup, "snapshot.json"), { id, source: absolute, reason: "non-git-pack" });
    copyDirAtomic(staging, absolute);
    return "已自动初始化 Git 规则包，原目录已备份至 " + backup;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** Re-check the TTL inside the same lock used for reconciliation and deployment. */
export function syncWithReconciliation(
  config: EvolverConfig, paths: EvolverPaths, opts: SyncNowOptions, reconcile: ReconcileOptions,
): Promise<SyncNowResult> {
  return withPackReconcileLock(paths, async () => {
    const state = readJson<SyncStateExtended>(paths.syncStateFile, EMPTY_STATE);
    const fresh = ttlSkip(config, paths, opts, state);
    if (fresh) return fresh;
    if (opts.noPull) return syncNowUnlocked(config, paths, opts);
    // A local repair can be needed inside the remote TTL. Deploy locally
    // without spending another remote check or moving its deadline.
    if (remoteTtlFresh(config, paths, opts, state)) {
      return syncNowUnlocked(config, paths, { ...opts, ifStale: false, noPull: true }, undefined, undefined, true);
    }
    const localRepo = expandTilde(config.pack.localRepo, paths.homeDir);
    const legacy = legacySkillSnapshot(localRepo, state);
    const outcome = await reconcilePackLocked(config, paths, reconcile);
    if (outcome.bootstrap) {
      const warning = bootstrapWithRecovery(localRepo, config, paths);
      if (!warning) return { ...syncNowUnlocked(config, paths, opts), reconcile: outcome.result };
      const result: ReconcileResult = { ...outcome.result, status: "fast-forward", reason: undefined,
        version: readManifest(localRepo).packVersion, warnings: [warning] };
      logRecovery(paths, config, result.warnings);
      return syncNowUnlocked(config, paths, { ...opts, ifStale: false, noPull: true }, { result,
        remote: { head: gitHeadHash(localRepo)!, tag: null, source: resolveGitRemote(config.pack.remoteUrl!) } }, legacy);
    }
    logRecovery(paths, config, outcome.result.warnings);
    // Do not fetch again after reconciliation. The observed refs and the pack
    // being deployed belong to this same locked operation.
    return syncNowUnlocked(config, paths, { ...opts, ifStale: false, noPull: true }, outcome, legacy);
  });
}

/** Local publication and its initial deployment have already succeeded. */
export async function reconcilePublishedPack(
  config: EvolverConfig, paths: EvolverPaths, opts: ReconcileOptions,
): Promise<ReconcileResult> {
  try {
    return await withPackReconcileLock(paths, async () => {
      const state = readJson<SyncStateExtended>(paths.syncStateFile, EMPTY_STATE);
      const legacy = legacySkillSnapshot(expandTilde(config.pack.localRepo, paths.homeDir), state);
      const outcome = await reconcilePackLocked(config, paths, opts);
      const { result } = outcome;
      logRecovery(paths, config, result.warnings);
      if (result.status === "merged" || result.status === "fast-forward") {
        try {
          const synced = syncNowUnlocked(config, paths, { noPull: true, quiet: true }, outcome, legacy);
          result.warnings = [...new Set([...result.warnings, ...(synced.warnings ?? [])])];
          if (synced.incompleteTargets.length) {
            result.warnings.push("Reconciled release not deployed to: " + synced.incompleteTargets.join(", "));
          }
        } catch (error) {
          result.warnings.push("Reconciled release is local but deployment failed: " + (error as Error).message);
        }
      }
      if (result.status === "skipped" && !result.warnings.length) {
        result.warnings.push("Publication push skipped: " + result.reason);
      }
      return result;
    });
  } catch (error) {
    return { status: "failed", pushed: false, aiMergedFiles: [], autoMergedFiles: [],
      warnings: ["Publication push could not start: " + (error as Error).message] };
  }
}

function syncNowUnlocked(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: SyncNowOptions,
  reconciled?: ReconcileOutcome,
  previousSkills?: SyncTargetsOptions["legacyInstalledSkills"],
  preserveCheckTime = false,
): SyncNowResult {
  const prevState = readJson<SyncStateExtended>(paths.syncStateFile, EMPTY_STATE);

  const localRepo = expandTilde(config.pack.localRepo, paths.homeDir);
  const projectDir = opts?.projectDir
    ? expandTilde(opts.projectDir, paths.homeDir)
    : undefined;
  // Explicit TTL throttling is independent of the content-based idempotent skip.
  const fresh = ttlSkip(config, paths, opts, prevState);
  if (fresh) return fresh;

  const reconciliation = reconciled?.result;
  const observation = reconciled?.remote;
  let pulled = reconciliation?.status === "fast-forward" || reconciliation?.status === "merged";
  let remoteHash = observation ? observation.head : prevState.remoteHash;
  let lastRemoteTag = observation ? observation.tag : prevState.lastRemoteTag;
  let remoteSource = observation?.source ?? prevState.remoteSource;
  let remoteBranch = observation ? config.pack.branch : prevState.remoteBranch;
  const warnings = [...(reconciliation?.warnings ?? [])];
  const remoteRetryPending = reconciliation ? reconciliation.warnings.length > 0 : prevState.remoteRetryPending;
  let legacyInstalledSkills = pulled ? previousSkills : undefined;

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
          legacyInstalledSkills = legacySkillSnapshot(localRepo, prevState);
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
    const checkedAt = preserveCheckTime ? prevState.lastCheckedAt : new Date().toISOString();
    writeJsonAtomic(paths.syncStateFile, { ...prevState, lastCheckedAt: checkedAt,
      remoteHash, lastRemoteTag, remoteSource, remoteBranch, remoteRetryPending });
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
      ...(reconciliation ? { reconcile: reconciliation } : {}),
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
    lastCheckedAt: preserveCheckTime ? prevState.lastCheckedAt : nowIso,
    lastSyncedAt: syncResult.incompleteTargets.length ? prevState.lastSyncedAt : nowIso,
    currentVersion: manifest.packVersion,
    remoteHash,
    lastRemoteTag,
    remoteSource,
    remoteBranch,
    remoteRetryPending,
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
    ...(reconciliation ? { reconcile: reconciliation } : {}),
  };
}
