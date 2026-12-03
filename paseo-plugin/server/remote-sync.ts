import { type EvolverSyncResult } from "../shared/contracts.ts";
import { errorMessage, asString, asStringArray, readLooseConfig } from "./bridge-fs.ts";
import { resolveDataHome, runCliJson } from "./cli-process.ts";
import type { EvolverBridgeOptions, SyncMethodologyOptions } from "./types.ts";

const UPDATE_CHECK_TIMEOUT_MS = 15 * 60_000;

/**
 * Run `agent-evolver sync` on this host. Other devices fetch updates from the
 * rules repository themselves; this plugin never dispatches syncs to other hosts.
 */
export async function syncMethodology(opts: SyncMethodologyOptions = {}): Promise<EvolverSyncResult> {
  try {
    const args = ["sync", ...(opts.force ? ["--force"] : []), ...(opts.ifStale ? ["--if-stale"] : [])];
    const res = await runCliJson<Record<string, unknown>>(args, { ...opts, timeoutMs: opts.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS });
    return {
      ok: true,
      skipped: res?.skipped === true,
      reason: asString(res?.reason),
      version: asString(res?.version),
      syncedTargets: asStringArray(res?.syncedTargets),
      warnings: asStringArray(res?.warnings),
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      reason: null,
      version: null,
      syncedTargets: [],
      warnings: [],
      error: errorMessage(error),
    };
  }
}

export const STARTUP_CHECK_DELAY_MS = 20_000;

/**
 * Check for rule updates once after Paseo loads the plugin ("on app start"). It is deferred so it never
 * competes with daemon startup, shares the `targets.syncHooks` switch with the coding-tool session hooks,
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
      if (!config || config.targets?.syncHooks === false) return;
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
