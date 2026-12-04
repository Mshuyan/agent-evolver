import fs from "node:fs";
import path from "node:path";
import { hasUnsafeUninstallHome } from "../commands/uninstall.js";
import { createDefaultConfig, loadConfig } from "../config.js";
import { withRunnerFailureSink } from "../evolve/runner-diagnostics.js";
import { expandTilde, resolvePaths, type EvolverPaths } from "../paths.js";
import { installScheduler } from "../sync/scheduler.js";
import type { EvolutionScope, EvolverConfig, RunLogCommand, RunLogEntry, RunTrigger, SchedulerBackend } from "../types.js";
import { appendRunLog, recordRuntimeMetadata, resolveRunTrigger } from "../utils/run-log.js";
import { logErrorMessage, messageOf, readPackageVersion, rejectUnsupportedDryRun, textFlag, versionAt, type ParsedFlags } from "./args.js";

type RunOutcome = Pick<RunLogEntry, "summary" | "status" | "error" | "details" | "versionAfter" | "runnerFailure">;

interface LogRunOptions {
  disabled?: boolean;
  runtime?: boolean;
  action?: string;
  scope?: EvolutionScope;
  version?: () => string | null;
}

export interface CliContext extends ParsedFlags {
  trigger: RunTrigger;
  paths: EvolverPaths;
  config: EvolverConfig;
  initializeConfig: boolean;
  cliEntryPath: string;
  runtime: () => void;
  globalVersion: () => string | null;
  install: (backend?: SchedulerBackend | "auto", refreshExisting?: boolean) => ReturnType<typeof installScheduler>;
  warn: (messages: string[]) => void;
  logRun: <T>(command: RunLogCommand, options: LogRunOptions, execute: (outcome: RunOutcome) => T | Promise<T>) => Promise<T>;
}

export function createCliContext(cmd: string, parsed: ParsedFlags, cliEntryPath: string, beginLogRun?: () => void): CliContext {
  const { flags } = parsed;
  const trigger = resolveRunTrigger(flags.trigger);
  const paths = resolvePaths({ evolverHome: textFlag(flags, "evolver-home") });
  if (cmd === "init") rejectUnsupportedDryRun(flags, "init");
  const initializeConfig = cmd === "init" && (Boolean(flags.force) || !fs.existsSync(paths.configFile));
  const unsafeUninstall = cmd === "uninstall" && hasUnsafeUninstallHome(paths.evolverHome);
  const config = unsafeUninstall ? createDefaultConfig(paths, { detectRunner: false })
    : initializeConfig ? createDefaultConfig(paths) : loadConfig(paths);
  const context: CliContext = {
    ...parsed,
    trigger,
    paths,
    config,
    initializeConfig,
    cliEntryPath,
    runtime: () => recordRuntimeMetadata(paths, { cliEntryPath, packageVersion: readPackageVersion(cliEntryPath) }),
    globalVersion: () => versionAt(path.join(expandTilde(context.config.pack.localRepo, paths.homeDir), "manifest.json")),
    install: (backend, refreshExisting) => installScheduler(context.config, paths, { backend, cliEntryPath, refreshExisting }),
    warn: (messages) => {
      for (const message of messages) process.stderr.write("Warning: " + message + "\n");
    },
    logRun: (command, options, execute) => logRun(context, command, options, execute, beginLogRun),
  };
  return context;
}

export async function logRun<T>(
  context: CliContext,
  command: RunLogCommand,
  options: LogRunOptions,
  execute: (outcome: RunOutcome) => T | Promise<T>,
  beginLogRun?: () => void,
): Promise<T> {
  const { paths, trigger, runtime, warn } = context;
  const label = options.action ? command + " " + options.action : command;
  const outcome: RunOutcome = { status: "ok", summary: label + " completed" };
  if (options.disabled) return execute(outcome);
  const startedAt = new Date();
  const versionBefore = options.version?.();
  beginLogRun?.();
  const persist = () => {
    const finishedAt = new Date();
    appendRunLog(paths, context.config, {
      command, action: options.action, scope: options.scope, trigger,
      startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
      durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
      versionBefore, ...outcome,
      versionAfter: outcome.versionAfter === undefined ? options.version?.() : outcome.versionAfter,
    });
  };
  let result: T;
  const warnLogFailure = (error: unknown) => {
    if (trigger === "scheduler") {
      process.exitCode = 1;
      warn(["Failed to record scheduled run"]);
    } else {
      warn(["Failed to record run: " + messageOf(error)]);
    }
  };
  try {
    if (options.runtime) runtime();
    result = await withRunnerFailureSink((failure) => { outcome.runnerFailure = failure; }, () => execute(outcome));
  } catch (error) {
    outcome.summary = label + " failed";
    outcome.status = "error";
    outcome.error = logErrorMessage(error);
    try {
      persist();
    } catch (logError) {
      warnLogFailure(logError);
    }
    throw error;
  }
  try {
    persist();
  } catch (logError) {
    warnLogFailure(logError);
  }
  return result;
}
