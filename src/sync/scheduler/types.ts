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
  hostname?: string;
  hostTimezone?: string;
  now?: Date;
  /** Positive verification of cron daemon CRON_TZ support, injectable for tests. */
  cronTimeZoneSupported?: boolean;
  /** Internal selectors shared by explicit config changes and refresh-existing. */
  taskKinds?: readonly SchedulerTaskKind[];
  taskChanges?: Partial<Record<SchedulerTaskKind, boolean>>;
  createEnabledTasks?: boolean;
  /** Data home used when a timezone probe needs the validated Node launcher. */
  nodeResolutionHome?: string;
}

export const SCHEDULER_TASK_KINDS = ["sync", "daily", "weekly"] as const;
export type SchedulerTaskKind = typeof SCHEDULER_TASK_KINDS[number];

export interface SchedulerTaskState {
  kind: SchedulerTaskKind;
  name: string;
  enabled: boolean;
  active?: boolean;
  schedule: string | null;
  actionError?: string;
}

export interface SchedulerTaskStatus {
  kind: SchedulerTaskKind;
  backend: ActiveSchedulerBackend;
  expected: { enabled: boolean; schedule: string };
  actual: SchedulerTaskState | null;
  drift: boolean;
  scheduleDrift: boolean;
}

export interface SchedulerDriftReport {
  available: boolean;
  refreshAttempted: boolean;
  refreshed: boolean;
  details: string[];
  warnings: string[];
  tasks: SchedulerTaskStatus[];
}

export interface SchedulerConfigResult {
  ok: boolean;
  skipped?: boolean;
  warnings: string[];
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
  invalidAction?: boolean;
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
  inspectTasks(context: SchedulerHostContext): SchedulerTaskState[];
  expectedSchedule(config: EvolverConfig, kind: SchedulerTaskKind, context: SchedulerHostContext): string;
  /** Check access to the backend without creating, enabling, or removing anything. */
  probe(context: SchedulerHostContext): void;
  inspect(config: EvolverConfig, context: SchedulerHostContext, details: string[]): SchedulerHealthReport | null;
}
