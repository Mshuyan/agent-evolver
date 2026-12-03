import type { EvolverSyncResult } from "../shared/contracts.ts";

export type SyncFeedback = { ok: boolean; message: string };
let pending: SyncFeedback | null = null;
const listeners = new Set<() => void>();

export function syncFeedback(result: EvolverSyncResult): SyncFeedback {
  return { ok: result.ok, message: !result.ok ? result.error ?? "同步未完成"
    : result.skipped ? "已是最新" + (result.version ? " " + result.version : "")
      : "已更新到 " + (result.version ?? "最新版本") };
}

export const pendingSyncFeedback = () => pending;
export function subscribeSyncFeedback(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function requestSyncFeedback(result: SyncFeedback): void {
  pending = result;
  for (const listener of listeners) listener();
}
export function consumeSyncFeedback(result: SyncFeedback): boolean {
  if (pending !== result) return false;
  pending = null;
  for (const listener of listeners) listener();
  return true;
}
