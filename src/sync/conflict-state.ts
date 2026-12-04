import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import type { EvolverConfigV2 } from "../types.js";
import { readJson, writeFileAtomic } from "../utils/fs.js";

export type PendingRollbackReason = "no-accepted-decision" | "decision-limit" | "staged-validation";

export interface PendingRulePull {
  local: string;
  incoming: string;
  base: string | null;
  recoveryId: string;
  attemptedAt: string;
}

export interface PendingRuleConnection {
  source: string;
  branch: string;
  policy: string;
  approved?: string;
  binding: string;
  incoming: string;
  recoveryId: string;
  attemptedAt: string;
  transient?: boolean;
  target?: EvolverConfigV2;
  baseConfig?: EvolverConfigV2;
}

export interface PendingRuleConflicts {
  pull?: PendingRulePull;
  connection?: PendingRuleConnection;
  rollback?: { tag: string; target: string; repo: string; branch: string; recoveryId: string; attemptedAt: string;
    head?: string; reason?: PendingRollbackReason };
}

const file = (paths: EvolverPaths) => path.join(paths.privateDir, "pending-rule-conflicts.json");

export function readPendingRuleConflicts(paths: EvolverPaths): PendingRuleConflicts {
  return readJson<PendingRuleConflicts>(file(paths), {}) ?? {};
}

/** The caller holds the rule pack lock. This file is never shared or deployed. */
export function updatePendingRuleConflict<K extends keyof PendingRuleConflicts>(
  paths: EvolverPaths, key: K, conflict: PendingRuleConflicts[K],
): void {
  const pending = readPendingRuleConflicts(paths);
  if (conflict === undefined && pending[key] === undefined) return;
  if (conflict === undefined) delete pending[key];
  else pending[key] = conflict;
  writeFileAtomic(file(paths), JSON.stringify(pending, null, 2) + "\n", 0o600);
}

export function pendingRuleConflictStatus(paths: EvolverPaths) {
  return Object.entries(readPendingRuleConflicts(paths)).flatMap(([kind, item]) =>
    item ? [{ kind, recoveryId: item.recoveryId, attemptedAt: item.attemptedAt, automaticRetry: true,
      ...("reason" in item ? { reason: item.reason } : {}) }] : []);
}
