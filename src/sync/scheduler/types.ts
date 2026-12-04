import type { EvolverPaths } from "../../paths.js";
import type { EvolverConfig, SchedulerBackend } from "../../types.js";

export interface SchedulerOptions {
  systemdUserDir?: string;
  cliEntryPath?: string;
  /**
   * Requested backend. "auto" (default) picks the native chain for the
   * platform; "none" is an explicit opt-out. Any explicit backend still
   * falls back to the remaining platform chain on failure instead of
   * reporting a false success.
   */
  backend?: "auto" | SchedulerBackend;
  /** Upgrade existing entries in place; never create missing schedules or enable paused ones. */
  refreshExisting?: boolean;
  /** Override the detected OS platform (unit tests / cross-platform generation). */
  platform?: NodeJS.Platform;
  /** Allow default host scheduler executors even when using an isolated home. */
  allowHostSchedulerInSandbox?: boolean;
  systemctlExec?: (args: string[]) => string;
  loginctlExec?: (args: string[]) => string;
  loginctlUser?: string;
  crontabRead?: () => string;
  crontabWrite?: (content: string) => void;
  /** Override ~/Library/LaunchAgents (unit tests). */
  launchAgentsDir?: string;
  launchctlExec?: (args: string[]) => string;
  schtasksExec?: (args: string[]) => string;
}

export interface SchedulerResult {
  backend: SchedulerBackend;
  filesWritten: string[];
  cronLines: string[];
  /** Non-fatal problems: calendar fallbacks, backend failures, degraded mode. */
  warnings: string[];
  /** Registered Windows task names (windows-task backend only). */
  tasks?: string[];
}

export interface SchedulerUninstallResult {
  removedUnitFiles: string[];
  cronCleaned: boolean;
  removedPlistFiles: string[];
  removedTasks: string[];
}

export interface SchedulerHealthOptions extends SchedulerOptions {
  /** Paths to inspect; defaults to resolvePaths() when omitted. */
  paths?: EvolverPaths;
}

export interface SchedulerHealthReport {
  ok: boolean;
  backend: SchedulerBackend;
  details: string[];
  available?: boolean;
  unavailableReason?: string;
  platform?: NodeJS.Platform;
}

export type ActiveSchedulerBackend = Exclude<SchedulerBackend, "none">;

export interface SchedulerHostContext {
  paths: EvolverPaths;
  opts: SchedulerOptions | undefined;
  platform: NodeJS.Platform;
  allowHost: boolean;
}

export interface SchedulerAdapter {
  readonly backend: ActiveSchedulerBackend;
  install(
    config: EvolverConfig,
    paths: EvolverPaths,
    cliEntryPath: string,
    nodeExecPath: string,
    opts: SchedulerOptions | undefined,
    warnings: string[],
  ): SchedulerResult;
  uninstall(context: SchedulerHostContext, result: SchedulerUninstallResult): void;
  /** Check access to the backend without creating, enabling, or removing anything. */
  probe(context: SchedulerHostContext): void;
  inspect(config: EvolverConfig, context: SchedulerHostContext, details: string[]): SchedulerHealthReport | null;
}
