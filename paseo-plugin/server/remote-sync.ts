import { type EvolverSyncResult } from "../shared/contracts.ts";
import { errorMessage, asString, asStringArray, isRecord, readLooseConfig } from "./bridge-fs.ts";
import { resolveDataHome, runCliJson } from "./cli-process.ts";
import { requireCompatibleCore } from "./control-plane.ts";
import { cleanDetail } from "./core-lifecycle.ts";
import { syncModelSchema } from "../shared/sync-model.ts";
import type { EvolverBridgeOptions, SyncMethodologyOptions } from "./types.ts";

const UPDATE_CHECK_TIMEOUT_MS = 15 * 60_000;

/**
 * Run `agent-evolver sync` on this host. Other devices fetch updates from the
 * rules repository themselves; this plugin never dispatches syncs to other hosts.
 */
export async function syncMethodology(opts: SyncMethodologyOptions = {}): Promise<EvolverSyncResult> {
  try {
    await requireCompatibleCore(opts);
    const args = ["sync", ...(opts.force ? ["--force"] : []), ...(opts.ifStale ? ["--if-stale"] : [])];
    const res = await runCliJson<Record<string, unknown>>(args, { ...opts, timeoutMs: opts.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS });
    if (!isRecord(res) || typeof res.skipped !== "boolean") throw new Error("核心未返回可确认的同步结果");
    const publication = isRecord(res.publication) ? res.publication.status : undefined;
    const release = publication === "published" || publication === "pending" || publication === "tag-pending" ? publication : undefined;
    const reconcile = isRecord(res.reconcile) ? res.reconcile : null;
    const reason = asString(res.reason);
    const failure = asStringArray(res.incompleteTargets).length ? "部分部署目标未完成。"
      : release === "tag-pending" ? "分支已更新，标签尚未发布。核心会重试。"
      : release === "pending" ? "本机更新已应用，但未确认推送完成。"
      : reason === "ai-conflict-pending" || reconcile?.reason === "ai-conflict-pending" ? "同步遇到规则冲突，等待核心自动重试。"
      : reconcile?.status === "failed" ? "规则合并或拉取未完成。" : null;
    return {
      ok: !failure,
      skipped: res?.skipped === true,
      reason,
      version: asString(res?.version),
      syncedTargets: asStringArray(res?.syncedTargets),
      warnings: asStringArray(res?.warnings).map(item => cleanDetail(item)),
      ...(typeof res.pulled === "boolean" ? { pulled: res.pulled } : {}),
      ...(release ? { publication: release } : {}),
      error: failure,
    };
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      reason: null,
      version: null,
      syncedTargets: [],
      warnings: [],
      error: cleanDetail(errorMessage(error)),
    };
  }
}

export const STARTUP_CHECK_DELAY_MS = 20_000;

/**
 * Check for rule updates once after Paseo loads the plugin ("on app start"). It is deferred so it never
 * competes with daemon startup, shares the effective pull/open settings with the coding-tool session hooks,
 * and relies on core's `--if-stale` TTL so frequent restarts or plugin reloads stay cheap.
 * Returns a disposer that cancels the pending check or the running CLI.
 */
export function scheduleStartupUpdateCheck(opts: {
  readOptions(): Promise<EvolverBridgeOptions | null>;
  delayMs?: number;
  run?: (opts: SyncMethodologyOptions) => Promise<EvolverSyncResult>;
}): () => void {
  const abort = new AbortController();
  const timer = setTimeout(() => {
    void (async () => {
      const bridge = await opts.readOptions().catch(() => null);
      if (!bridge || abort.signal.aborted) return;
      const { config } = readLooseConfig(resolveDataHome(bridge.evolverHome));
      // No config means the core is not installed (or unreadable); nothing to update yet.
      if (!config) return;
      if (config.schemaVersion === 2) {
        const flags = syncModelSchema.safeParse(config.syncModel).data;
        if (!flags?.pull.enabled || !flags.pull.checkOnOpen) return;
      } else if ((config.schemaVersion !== undefined && config.schemaVersion !== 1) || config.targets?.syncHooks === false) return;
      await (opts.run ?? syncMethodology)({
        cliPath: bridge.cliPath, evolverHome: bridge.evolverHome, ifStale: true,
        timeoutMs: UPDATE_CHECK_TIMEOUT_MS, signal: abort.signal,
      });
    })().catch(() => {});
  }, opts.delayMs ?? STARTUP_CHECK_DELAY_MS);
  (timer as { unref?: () => void }).unref?.();
  return () => {
    clearTimeout(timer);
    abort.abort();
  };
}
