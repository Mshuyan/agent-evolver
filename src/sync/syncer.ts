import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getGlobalDenylistPatterns, loadConfig, loadSyncModelConfig, runtimeConfigFromView, saveConfig, saveSyncModelConfig } from "../config.js";
import { fingerprintPackTree, sha256 } from "../pack/review-content.js";
import { inspectRuleRemote, requireRuleRemote, ruleGitEnv, validateRuleRemote } from "../pack/git-transport.js";
import { checkPackPushReadiness } from "../pack/push-check.js";
import { lintPack } from "../pack/lint.js";
import { readManifest } from "../pack/manifest.js";
import type { EvolverPaths } from "../paths.js";
import { expandTilde } from "../paths.js";
import type {
  DeploymentRecord,
  EvolverConfig,
  EvolverConfigV2,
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
  gitCommitAll,
  gitCurrentBranch,
  gitFetchAndPull,
  gitHeadHash,
  gitInit,
  gitLatestSemverTag,
  gitLsRemoteHead,
  gitLsRemoteTags,
  gitPush,
  isBareGitRepo,
  isGitRepo,
  resolveGitRemote,
  runGit,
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

export function isRuleGitSource(sourceLocation: string): boolean {
  const source = resolveGitRemote(sourceLocation);
  return isGitRepo(source) || isBareGitRepo(source) || !fs.existsSync(source);
}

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

interface RuleConnectionOptions {
  branch?: string;
  preview?: boolean;
  confirmation?: string;
  cliEntryPath?: string;
  persist?: boolean;
  useCurrentTarget?: boolean;
  checkOnOpen?: boolean;
  legacyRuntime?: EvolverConfig;
}

function snapshotRuleDirectory(localRepo: string, paths: EvolverPaths): string {
  const id = Date.now() + "-connection-" + randomUUID();
  const backup = path.join(paths.privateDir, "recovery", id);
  const physicalRepo = fs.realpathSync(localRepo);
  ensureDir(paths.privateDir);
  const physicalPrivate = fs.realpathSync(paths.privateDir);
  const overlaps = (from: string, to: string) => {
    const relative = path.relative(from, to);
    return !relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
  };
  if (overlaps(physicalRepo, physicalPrivate) || overlaps(physicalPrivate, physicalRepo)) {
    throw new Error("Rule repository overlaps its recovery directory");
  }
  copyTreePreservingLinks(localRepo, path.join(backup, "pack"));
  writeJsonAtomic(path.join(backup, "snapshot.json"), { id, reason: "rule-source-connection" });
  return id;
}

function configureOrigin(repo: string, source: string): void {
  const remotes = runGit(["remote"], { cwd: repo }).split(/\r?\n/);
  runGit(remotes.includes("origin") ? ["remote", "set-url", "origin", source] :
    ["remote", "add", "origin", source], { cwd: repo });
  if (runGit(["config", "--get-all", "remote.origin.url"], { cwd: repo }).split(/\r?\n/).length !== 1) {
    throw new Error("Origin has multiple configured addresses");
  }
  try { runGit(["config", "--unset-all", "remote.origin.pushurl"], { cwd: repo }); }
  catch (error) { if ((error as { status?: number }).status !== 5) throw error; }
}

/** Preparations operate on an isolated candidate. Only validated content reaches the live directory. */
async function prepareRuleConnection(
  staging: string, localRepo: string, hasLocal: boolean, target: EvolverConfig,
  paths: EvolverPaths, source: string, head: string, env: NodeJS.ProcessEnv,
): Promise<ReconcileResult> {
  if (!hasLocal) {
    try { gitClone(source, staging, target.pack.branch, env); }
    catch { throw new Error("Cannot clone the subscribed rule branch"); }
    if (gitHeadHash(staging) !== head) throw new Error("Rule repository preview changed; retry");
    return { status: "fast-forward", aiMergedFiles: [], autoMergedFiles: [], warnings: [], pushed: false };
  }
  const hasGit = isGitRepo(localRepo);
  if (hasGit && !fs.lstatSync(path.join(localRepo, ".git")).isDirectory()) {
    throw new Error("Cannot import from a linked local Git worktree during rule source connection");
  }
  copyTreePreservingLinks(localRepo, staging);
  if (!hasGit) {
    const invalid = lintErrors(staging, target);
    if (invalid) throw new Error("Local rule directory cannot be imported safely: " + invalid);
    gitInit(staging, target.pack.branch);
    gitCommitAll(staging, "Import existing local rule content");
  } else if (gitCurrentBranch(staging) !== target.pack.branch) {
    // Reconcile the observed checkout, not a stale local branch sharing the new remote's name.
    const current = gitHeadHash(staging);
    if (!current) throw new Error("Cannot identify the current local rule commit");
    const targetRef = "refs/heads/" + target.pack.branch;
    const oldTarget = runGit(["for-each-ref", "--format=%(objectname)", targetRef], { cwd: staging });
    if (oldTarget && oldTarget !== current) {
      runGit(["update-ref", "refs/agent-evolver/connection/" + randomUUID(), oldTarget], { cwd: staging });
    }
    runGit(["update-ref", targetRef, current], { cwd: staging });
    runGit(["symbolic-ref", "HEAD", targetRef], { cwd: staging });
  }
  const prepared = await reconcilePackLocked({ ...target, pack: { ...target.pack, localRepo: staging } },
    { ...paths, privateDir: path.join(path.dirname(staging), "private") },
    { push: false, reason: "connect", strictPull: true, expectedRemoteHead: head, gitEnv: env });
  if (prepared.result.status === "failed" || prepared.result.status === "skipped" || prepared.bootstrap) {
    throw new Error("Rule source not connected: local and remote rules could not be reconciled");
  }
  return prepared.result;
}

export async function connectRuleSource(sourceLocation: string, paths: EvolverPaths, opts: RuleConnectionOptions = {}) {
  const execute = async () => {
    const recorded = loadSyncModelConfig(paths);
    const live = opts.legacyRuntime && fs.existsSync(paths.configFile) ? loadConfig(paths) : undefined;
    const legacy = live?.schemaVersion !== 2 ? opts.legacyRuntime : undefined;
    const view = legacy ? {
      ...recorded,
      pack: { ...legacy.pack, credentials: recorded.pack.credentials },
      syncModel: {
        evolve: { enabled: true },
        pull: { enabled: Boolean(legacy.pack.remoteUrl), checkOnOpen: legacy.targets.syncHooks },
        push: { enabled: Boolean(legacy.pack.remoteUrl && legacy.publish.autoGitPush) },
      },
      targets: legacy.targets,
      runner: legacy.runner,
    } : recorded;
    const localRepo = expandTilde(view.pack.localRepo, paths.homeDir);
    if (opts.useCurrentTarget && (!view.syncModel.pull.enabled || !view.pack.remoteUrl ||
        (opts.checkOnOpen && !view.syncModel.pull.checkOnOpen))) return { status: "pull-disabled" };
    const source = resolveGitRemote(opts.useCurrentTarget ? view.pack.remoteUrl! : sourceLocation);
    const branch = opts.useCurrentTarget ? view.pack.branch : opts.branch ?? view.pack.branch;
    validateRuleRemote(source, branch);
    if (path.resolve(localRepo) === source) throw new Error("Local rule directory cannot be its own remote");
    const stat = fs.lstatSync(localRepo, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Local rule repository must be a real directory");
    const hasLocal = Boolean(stat && fs.readdirSync(localRepo).length);
    if (hasLocal && !hasUsableLocalPack(localRepo) && !isGitRepo(localRepo)) {
      throw new Error("Refusing to replace a path not owned by the methodology pack");
    }
    const sourceChanged = view.pack.remoteUrl !== source || view.pack.branch !== branch;
    const confirmRequired = hasLocal && view.syncModel.pull.enabled && sourceChanged;
    const env = ruleGitEnv(source, paths, view.pack.credentials);
    const probe = inspectRuleRemote(source, branch, env);
    if (probe.status !== "empty") requireRuleRemote(probe);
    const incoming = probe.status === "ready" ? probe.head : null;
    const local = hasLocal && isGitRepo(localRepo) ? gitHeadHash(localRepo) : null;
    const checkout = local ? gitCurrentBranch(localRepo) : null;
    const tree = hasLocal ? fingerprintPackTree(localRepo, { includeExecutable: true }) : null;
    const index = local ? runGit(["ls-files", "--stage"], { cwd: localRepo }) : null;
    const confirmation = sha256(JSON.stringify([view, source, branch, local, checkout, tree, index, incoming]));
    if (opts.preview) return { status: "preview", local, incoming, confirmRequired, confirmation };
    if (confirmRequired && !opts.confirmation) throw new Error("Rule source change requires confirmation from a preview");
    if (opts.confirmation && opts.confirmation !== confirmation) throw new Error("Rule source preview changed; request a new preview");

    const next: EvolverConfigV2 = { ...view, pack: { ...view.pack, remoteUrl: source, branch },
      syncModel: { ...view.syncModel, pull: { ...view.syncModel.pull, enabled: true } } };
    const runtime = runtimeConfigFromView(next);
    if (incoming === null) {
      if (next.syncModel.push.enabled && sourceChanged && hasLocal) {
        if (!checkPackPushReadiness(runtime, paths, { env }).ok) throw new Error("New rule source failed push readiness check");
      }
      if (opts.persist !== false) saveSyncModelConfig(paths, next);
      return { status: "waiting-for-initialization", local, incoming };
    }

    const work = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-rule-connect-"));
    const staging = path.join(work, "pack");
    try {
      const reconciliation = await prepareRuleConnection(staging, localRepo, hasLocal, runtime, paths, source, incoming, env);
      const invalid = lintErrors(staging, runtime);
      if (invalid) throw new Error("Incoming rules failed validation: " + invalid);
      configureOrigin(staging, source);
      if (next.syncModel.push.enabled && sourceChanged) {
        if (!checkPackPushReadiness({ ...runtime, pack: { ...runtime.pack, localRepo: staging } }, paths, { env }).ok) {
          throw new Error("New rule source failed push readiness check");
        }
      }
      const checked = inspectRuleRemote(source, branch, env);
      if (checked.status !== "ready" || checked.head !== incoming ||
          JSON.stringify(loadSyncModelConfig(paths)) !== JSON.stringify(recorded) ||
          (!hasLocal && fs.existsSync(localRepo) && fs.readdirSync(localRepo).length > 0) ||
          (hasLocal && fingerprintPackTree(localRepo, { includeExecutable: true }) !== tree) ||
          (local && (gitHeadHash(localRepo) !== local || gitCurrentBranch(localRepo) !== checkout ||
            runGit(["ls-files", "--stage"], { cwd: localRepo }) !== index))) {
        throw new Error("Rule source preview changed; request a new preview");
      }
      const recoveryId = hasLocal ? snapshotRuleDirectory(localRepo, paths) : undefined;
      const previousSkills = legacySkillSnapshot(localRepo, readJson<SyncStateExtended>(paths.syncStateFile, EMPTY_STATE));
      copyDirAtomic(staging, localRepo);
      const outcome = { result: reconciliation, remote: { head: incoming, tag: null, source } };
      const synced = syncNowUnlocked(runtime, paths, { noPull: true, cliEntryPath: opts.cliEntryPath }, outcome, previousSkills);
      if (synced.incompleteTargets.length) {
        throw new Error("Rule repository updated but deployment was incomplete; configuration unchanged" +
          (recoveryId ? " (recovery " + recoveryId + ")" : ""));
      }
      if (opts.persist !== false) saveSyncModelConfig(paths, next);
      return { ...synced, status: "connected", local: gitHeadHash(localRepo), incoming, recoveryId };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  };
  // Preview is read only. Application always takes the pack lock and recomputes the preview.
  return opts.preview ? execute() : withPackReconcileLock(paths, execute);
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
      const names = local?.isDirectory() ? fs.readdirSync(localRepo) : [];
      // The explicit legacy archive operation remains available for genuinely
      // unowned folders. Any recognizable rule payload needs safe reconciliation.
      const archiveOnly = gitSource && local?.isDirectory() && !isGitRepo(localRepo) &&
        !names.some((name) => ["manifest.json", "core.md", "skills", ".git"].includes(name.toLowerCase()));
      if (names.length && !archiveOnly) {
        throw new Error("Existing rule content must use the safe rule source connection");
      }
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

    // Already holding the file lock: call the unlocked core directly.
    if (recovery) logRecovery(paths, config, [recovery]);
    const next = { ...config, pack: { ...config.pack, remoteUrl: resolvedSource } };
    const result = syncNowUnlocked(next, paths, {
      noPull: true,
      cliEntryPath: opts?.cliEntryPath,
    });
    if (!result.incompleteTargets.length) {
      saveConfig(paths, next);
      config.pack.remoteUrl = resolvedSource;
    }
    return recovery ? { ...result, warnings: [...(result.warnings ?? []), recovery] } : result;
  });
}

/** Publish only a rollback which has already passed its local application gate. */
export function pushAppliedRollback(config: EvolverConfig, paths: EvolverPaths, tag: string): boolean {
  if (!config.publish.autoGitPush || (config.schemaVersion !== 2 && !config.publish.autoGitCommitTag)) return false;
  const localRepo = expandTilde(config.pack.localRepo, paths.homeDir);
  const remote = config.pack.remoteUrl && resolveGitRemote(config.pack.remoteUrl);
  const transport = remote ? ruleGitEnv(remote, paths, config.pack.credentials) : undefined;
  if (config.schemaVersion === 2 && (!remote || !checkPackPushReadiness(config, paths, { env: transport }).ok)) {
    throw new Error("Applied rollback is waiting for push readiness verification");
  }
  return gitPush(localRepo, config.pack.branch, tag, remote, transport);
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
  return withFileLockSync(paths.lockFile, () => {
    if (fs.existsSync(paths.configFile)) {
      const live = loadConfig(paths);
      if (live.schemaVersion === 2 && JSON.stringify([live.pack, live.syncModel]) !== JSON.stringify([config.pack, config.syncModel])) {
        throw new Error("Rule configuration changed before acquiring the write lock; retry");
      }
    }
    return action((options) => syncNowUnlocked(config, paths, options));
  });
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
export async function syncWithReconciliation(
  config: EvolverConfig, paths: EvolverPaths, opts: SyncNowOptions, reconcile: ReconcileOptions,
): Promise<SyncNowResult> {
  const view = config.syncModel;
  const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
  if (!opts.noPull && config.pack.remoteUrl && isRuleGitSource(config.pack.remoteUrl) && !isGitRepo(packDir) &&
      (view || hasUsableLocalPack(packDir))) {
    const connected = await connectRuleSource(config.pack.remoteUrl, paths, { branch: config.pack.branch,
      cliEntryPath: opts.cliEntryPath, persist: false, useCurrentTarget: true, checkOnOpen: opts.ifStale,
      legacyRuntime: view ? undefined : config });
    if ("syncedTargets" in connected && connected.syncedTargets) return connected;
    return { skipped: true, reason: connected.status, pulled: false, version: null,
      syncedTargets: [], incompleteTargets: [], skippedTargets: [] };
  }
  return withPackReconcileLock(paths, async () => {
    if (fs.existsSync(paths.configFile)) {
      const live = loadConfig(paths);
      // V1 callers may use a deliberate in-memory pack override (e.g. legacy callers),
      // but once an on-disk v2 policy is present it is authoritative for pulls.
      if (live.schemaVersion === 2) config = live;
    }
    if (config.syncModel && (!config.syncModel.pull.enabled || (opts.ifStale && !config.syncModel.pull.checkOnOpen))) {
      return { skipped: true, reason: "pull-disabled", pulled: false, version: null,
        syncedTargets: [], incompleteTargets: [], skippedTargets: [] };
    }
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
    const outcome = await reconcilePackLocked(config, paths, config.schemaVersion === 2 ? { ...reconcile, push: false } : reconcile);
    if (outcome.result.reason === "waiting-for-initialization" && !hasUsableLocalPack(localRepo)) {
      return { skipped: true, reason: outcome.result.reason, pulled: false, version: null, syncedTargets: [],
        incompleteTargets: [], skippedTargets: [], reconcile: outcome.result };
    }
    if (outcome.bootstrap) {
      if (config.schemaVersion === 2) throw new Error("Rule source became uninitialized; retry the safe connection");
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
