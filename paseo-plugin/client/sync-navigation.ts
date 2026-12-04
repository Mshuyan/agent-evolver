import type { EvolverSyncResult } from "../shared/contracts.ts";

export type SyncFeedback = { ok: boolean; message: string };
let pending: SyncFeedback | null = null;
const listeners = new Set<() => void>();

export function syncFeedback(result: EvolverSyncResult): SyncFeedback {
  return { ok: result.ok, message: !result.ok ? result.error ?? "同步未完成"
    : result.skipped && result.reason === "pull-disabled" ? "拉取已关闭，未检查远端"
    : result.skipped && result.reason === "waiting-for-initialization" ? "远端仓库尚未初始化"
    : result.skipped && result.reason === "ttl-fresh" ? "最近已检查过远端，未重复检查"
    : result.skipped ? "已是最新" + (result.version ? " " + result.version : "")
    : result.publication === "published" ? "已同步并发布 " + (result.version ?? "本机规则")
    : result.pulled === false ? "已完成检查，本机版本 " + (result.version ?? "未确认")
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
