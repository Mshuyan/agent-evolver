import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RunnerExecutionOptions } from "../../evolve/runners.js";
import type { EvolverPaths, ProjectPrivatePaths } from "../../paths.js";
import type { PendingRollbackReason } from "../../sync/conflict-state.js";
import { resolveForwardRevert } from "../../sync/rollback-decision.js";
import type { EvolverConfig, ProjectEvolutionEntry } from "../../types.js";
import { copyDirAtomic, readJson, writeJsonAtomic } from "../../utils/fs.js";
import { compareSemverStrings } from "../../utils/git.js";
import { fingerprintReviewBundle, sha256 } from "../review-content.js";
import { fingerprintProjectPack } from "./review.js";
import { listProjectSnapshots, rollbackProjectFromSnapshot, stageCurrentProjectPack } from "./sync.js";

interface ProjectRollbackRequest {
  revertVersion: string;
  reason?: string;
  evaluation?: { offendingPrincipleIds: string[]; date: string };
}

interface PendingProjectRollback extends ProjectRollbackRequest {
  binding: string;
  current: string;
  recoveryId: string;
  attemptedAt: string;
  retryReason: PendingRollbackReason | "target-changed";
}

const pendingFile = (paths: ProjectPrivatePaths) => path.join(paths.rootDir, "pending-rule-rollback.json");
const recoveryRoot = (paths: ProjectPrivatePaths) => path.join(paths.rootDir, "rollback-recoveries");
export const readPendingProjectRollback = (paths: ProjectPrivatePaths) => readJson<PendingProjectRollback | null>(pendingFile(paths), null);

function selectedSnapshot(paths: ProjectPrivatePaths, version: string) {
  const snapshots = listProjectSnapshots(paths);
  const tag = "v" + version.trim().replace(/^v/, "");
  const older = snapshots.filter((candidate) => compareSemverStrings(candidate, tag) < 0).at(-1);
  if (!snapshots.includes(tag) || !older) throw new Error("Selected project publication has no available snapshot or predecessor");
  const publication = path.join(paths.snapshotsDir, tag), predecessor = path.join(paths.snapshotsDir, older);
  const binding = sha256(JSON.stringify([tag, older, fingerprintReviewBundle(publication), fingerprintReviewBundle(predecessor)]));
  return { tag, publication, predecessor, binding };
}

/** Hold the project pack lock until the staged inverse has been validated and applied. */
export async function rollbackProjectReleaseLocked(
  config: EvolverConfig, paths: EvolverPaths, project: ProjectEvolutionEntry, privatePaths: ProjectPrivatePaths,
  request: ProjectRollbackRequest, runnerOptions?: RunnerExecutionOptions, retry?: PendingProjectRollback,
) {
  const prior = readPendingProjectRollback(privatePaths);
  if (retry) {
    const unchanged = () => {
      try { return selectedSnapshot(privatePaths, retry.revertVersion).binding === retry.binding; }
      catch { return false; }
    };
    if (!unchanged()) return { pending: true as const, ...projectRollbackWaiting(privatePaths, { ...retry, retryReason: "target-changed" }) };
  }
  const target = selectedSnapshot(privatePaths, request.revertVersion);
  const current = fingerprintProjectPack(project).fingerprint;
  const sameTarget = prior?.binding === target.binding;
  let recoveryId = sameTarget && prior.current === current ? prior.recoveryId : undefined;
  const result = await resolveForwardRevert(config, paths, (inverseChoices) => {
    if (fingerprintProjectPack(project).fingerprint !== current || selectedSnapshot(privatePaths, target.tag).binding !== target.binding) {
      throw new Error("Project rollback inputs changed during staging; retry against the current pack");
    }
    return rollbackProjectFromSnapshot(project, privatePaths, { ...request, revertVersion: target.tag,
      extraDenylist: config.redaction.denylistPatterns, inverseChoices });
  }, () => {
    if (recoveryId) return;
    const root = recoveryRoot(privatePaths);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const dest = path.join(root, id);
    fs.mkdirSync(dest, { mode: 0o700 });
    stageCurrentProjectPack(project, path.join(dest, "current"));
    copyDirAtomic(target.publication, path.join(dest, "publication"), { preserveSymlinks: true });
    copyDirAtomic(target.predecessor, path.join(dest, "predecessor"), { preserveSymlinks: true });
    recoveryId = id;
  }, runnerOptions);
  if ("pending" in result) {
    if (!recoveryId) throw new Error("Project rollback conflict has no recovery snapshot");
    return { pending: true as const, ...projectRollbackWaiting(privatePaths, { ...request,
      revertVersion: target.tag, binding: target.binding, current, recoveryId, retryReason: result.reason,
      attemptedAt: new Date().toISOString(),
    }) };
  }
  if (sameTarget) fs.unlinkSync(pendingFile(privatePaths));
  return result.result;
}

function projectRollbackWaiting(paths: ProjectPrivatePaths, pending: PendingProjectRollback) {
  writeJsonAtomic(pendingFile(paths), pending);
  return projectRollbackPendingStatus(pending)!;
}

export function projectRollbackPendingStatus(pending: PendingProjectRollback | null) {
  return pending ? { version: pending.revertVersion, recoveryId: pending.recoveryId,
    reason: pending.retryReason, attemptedAt: pending.attemptedAt, automaticRetry: true as const } : null;
}
