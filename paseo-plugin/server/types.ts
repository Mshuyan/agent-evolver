import type { PluginHandlerContext } from "@getpaseo/plugin/server";

/** The Paseo SDK surface a plugin handler receives (verified against @getpaseo/plugin 0.18.2). */
export type PaseoApi = PluginHandlerContext["paseo"];

export interface EvolverBridgeOptions {
  /** Optional explicit CLI path (settings.cliPath). */
  cliPath?: string;
  /** Optional override of ~/.agent-evolver (settings.evolverHome). */
  evolverHome?: string;
  /** CLI subprocess timeout; defaults to 30_000ms. */
  timeoutMs?: number;
  allowNonZeroJson?: boolean;
  signal?: AbortSignal;
}

export interface SyncMethodologyOptions extends EvolverBridgeOptions {
  force?: boolean;
  pushHosts?: boolean;
  /** Internal polling seam for tests; production callers omit it. */
  pollIntervalMs?: number;
}
