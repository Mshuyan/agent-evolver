#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectSessionsAndIncidents } from "./collect/collector.js";
import { runPipelineAudit } from "./commands/audit.js";
import { runDoctor } from "./commands/doctor.js";
import {
  applyProjectReview,
  disableProject,
  enableProject,
  findRegisteredProject,
  getProjectStatus,
  listProjects,
  rollbackProject,
  uninstallProject,
} from "./commands/project.js";
import { recordMistake } from "./commands/record-mistake.js";
import {
  applyConfigPatch,
  createDefaultConfig,
  getGlobalDenylistPatterns,
  loadConfig,
  parseRunnerSpec,
  saveConfig,
  setConfigByDotPath,
  setConfigValue,
  VALID_SOURCE_NAMES,
  VALID_TARGET_NAMES,
} from "./config.js";
import { evaluateVersionEfficacy } from "./evolve/eval.js";
import { applyGlobalReview, inspectGlobalPack, listGlobalReviews, runEvolve, runScopedEvolve } from "./evolve/evolver.js";
import { lintPack } from "./pack/lint.js";
import { rollbackPack } from "./pack/publish.js";
import { expandTilde, resolvePaths, resolveProjectRepoPaths } from "./paths.js";
import { checkSchedulerHealth, installScheduler, uninstallScheduler } from "./sync/scheduler.js";
import { subscribePack, syncNow, withPackWriteLock } from "./sync/syncer.js";
import { uninstallTargets } from "./sync/targets.js";
import type { EvolutionScope, RunLogCommand, RunLogEntry, SchedulerBackend } from "./types.js";
import { readJson } from "./utils/fs.js";
import { appendRunLog, readRunLogs, recordRuntimeMetadata, resolveRunTrigger } from "./utils/run-log.js";
import { isValidDateString } from "./utils/time.js";

interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

/** `--flag=false` / `--flag=0` mean boolean false ( likewise true/1 ). */
function parseFlagValue(raw: string): string | boolean {
  if (raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  return raw;
}

function parseArgs(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const projectBooleans = new Set(["claude-rules", "skills", "keep-config", "remove-private", "keep-default-scope"]);
  const freeText = new Set(["summary", "context", "reason", "patch", "set", "name", "digest", "evolver-home"]);
  const textOptions = new Set([...freeText, "backend", "command", "limit", "review", "status", "trigger",
    "scope", "mode", "project", "publish-mode", "to", "severity", "principle", "session-id", "source",
    "since", "date", "runner", "set-runner", "set-fallback", "set-reviewer", "sources", "targets"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      const key = eq === -1 ? body : body.slice(0, eq);
      // --no-<flag> is an explicit boolean false for <flag>.
      if (key.startsWith("no-") && key.length > 3) {
        flags[key.slice(3)] = false;
        continue;
      }
      if (eq !== -1) {
        const value = body.slice(eq + 1);
        flags[key] = textOptions.has(key) ? value : parseFlagValue(value);
      } else {
        const next = argv[i + 1];
        if (key === "dry-run" || (positional[0] === "project" && projectBooleans.has(key))) {
          if (next !== undefined && /^(true|false|0|1)$/.test(next)) {
            flags[key] = parseFlagValue(next);
            i++;
          } else {
            flags[key] = true;
          }
        } else if (textOptions.has(key)) {
          if (next === undefined || next.startsWith("--") ||
              (next.startsWith("-") && !freeText.has(key) && !(key === "limit" && /^-\d+$/.test(next)))) {
            throw new Error("--" + key + " requires a value");
          }
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp(): void {
  process.stdout.write(`agent-evolver — Cross-agent self-evolution & methodology sync CLI

Usage:
  agent-evolver [--evolver-home <dir>] <command> [options]
  agent-evolver --version | -v          Print the package version

Commands:
  init                                Initialize ~/.agent-evolver, config, and OS scheduler
       [--no-scheduler] [--force]
  config [show] [--set k=v]           View or modify configuration
         [--set-runner adapter/model] Configure single primary runner (and optional --set-fallback / --set-reviewer)
         [--sources a,b,c] [--targets a,b,c] Shortcut list updates
         [--patch <json>] [--reload-scheduler]
  subscribe <pack-path-or-git-url>    Subscribe to a methodology-pack repo and sync now
            [--no-scheduler]          (installs the OS scheduler by default)
  sync [--if-stale] [--no-pull]       Sync CORE.md and skills to enabled targets
       [--project <dir>] [--quiet] [--force] [--dry-run]
  scheduler <status|install|uninstall> [--backend auto|systemd|cron|launchd|windows-task]
  logs [--limit <n>] [--command <cmd>] [--status <status>] [--trigger <trigger>]
  review list                        List pending global pack reviews
  review apply [--review <path>] [--digest <sha256>]      Approve, publish, and sync a global pack review
  inspect                             Show global pack contents, reviews, candidates, and rollback tags
  audit [--since <date>] [--json]      Audit pipeline invariants without writing state
  doctor                              Inspect environment, pack lint, sync health, scheduler, and dedup
  uninstall [--keep-config]           Remove managed rules, skills, hooks, and scheduler timers
  collect [--since <ISO-date>]        Collect incremental redacted incidents and stitch Task Arcs
          [--dry-run]
  eval [--date <YYYY-MM-DD>] [--dry-run]  Evaluate version efficacy and check rollback thresholds
  evolve [--mode daily|weekly]        Run collect -> eval -> single-runner retro -> lint -> publish
         [--runner adapter/model] [--dry-run] [--force] [--date <YYYY-MM-DD>]
         [--scope global|project|all] [--project <dir>]
  project enable [dir] [--name <name>] [--publish-mode review|auto]
                 [--claude-rules] [--skills=false|--no-skills] [--keep-default-scope]
  project disable [dir]              Disable collection and evolution for a registered project
  project list                       List registered projects and private pack status
  project status [dir]               Inspect the charter, snapshots, reviews, and scorecard
  project apply [dir] [--review <path>] [--digest <sha256>]
  project rollback [dir] [--to <version>] [--reason <msg>]
  project uninstall [dir] [--keep-config] [--remove-private]
  lint [pack-dir]                     Validate pack budgets, schema, SKILL frontmatter, and zero leakage
  rollback [--to <tag>] --reason <m>  Roll back pack to prior stable semver tag and sync
  record-mistake --summary <text>     Record a manual incident into today's evolution pool
                 [--severity high|normal] [--principle <ID>] [--source <name>]
                 [--scope global|project] [--project <dir>]

Project commands accept --project <dir> in place of [dir].
Logged commands accept --trigger cli|scheduler|paseo|hook. For logs it is a filter.

Boolean flags accept --flag, --flag=true/false, --flag=1/0, and --no-<flag>.
`);
}

function asString(val: string | boolean | undefined): string | undefined {
  return typeof val === "string" ? val : undefined;
}

function rejectUnsupportedDryRun(flags: ParsedFlags["flags"], label: string): void {
  if (flags["dry-run"]) throw new Error(`${label} does not support --dry-run`);
}

function textFlag(flags: ParsedFlags["flags"], key: string): string | undefined {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error("--" + key + " requires a value");
  return value;
}

function oneOfFlag<T extends string>(flags: ParsedFlags["flags"], key: string, allowed: readonly T[]): T | undefined {
  const raw = flags[key];
  if (raw === undefined) return undefined;
  const value = allowed.find((item) => item === raw);
  if (!value) throw new Error("Invalid --" + key + ' "' + String(raw) + '": expected ' + allowed.join("|"));
  return value;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(import.meta.dirname, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof pkg.version === "string" && pkg.version.length > 0
      ? pkg.version
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function validateCsvNames(csv: string, allowed: ReadonlySet<string>, flag: string): void {
  for (const item of csv.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!allowed.has(item)) {
      throw new Error(
        `Unknown name "${item}" in ${flag}. Allowed: ${[...allowed].join(", ")}`
      );
    }
  }
}

function validateDateFlag(flags: Record<string, string | boolean>): string | undefined {
  const date = asString(flags.date);
  if (date !== undefined && !isValidDateString(date)) {
    throw new Error(`Invalid --date "${date}": expected a real YYYY-MM-DD calendar date`);
  }
  return date;
}

type RunOutcome = Pick<RunLogEntry, "summary" | "status" | "error" | "details" | "versionAfter">;

interface LogRunOptions {
  disabled?: boolean;
  runtime?: boolean;
  action?: string;
  scope?: EvolutionScope;
  version?: () => string | null;
}

function versionAt(manifestFile: string): string | null {
  const manifest = readJson<{ packVersion?: unknown } | null>(manifestFile, null);
  return typeof manifest?.packVersion === "string" ? manifest.packVersion : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logErrorMessage(error: unknown): string {
  // execFileSync errors can embed original command arguments, including prompts.
  const e = error as { cmd?: unknown; spawnargs?: unknown; status?: unknown; code?: unknown } | null;
  if (e?.cmd || e?.spawnargs) {
    const reason = e.code ?? e.status;
    return "Child process failed" + (reason === undefined ? "" : " (" + String(reason) + ")");
  }
  return messageOf(error);
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  // --version / -v takes priority over help and any subcommand.
  if (flags.version) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }
  if (!cmd || flags.help) {
    printHelp();
    return;
  }

  const trigger = resolveRunTrigger(flags.trigger);
  const paths = resolvePaths({ evolverHome: textFlag(flags, "evolver-home") });
  if (cmd === "init") rejectUnsupportedDryRun(flags, "init");
  const initializeConfig = cmd === "init" && (Boolean(flags.force) || !fs.existsSync(paths.configFile));
  let config = initializeConfig ? createDefaultConfig(paths) : loadConfig(paths);
  const cliEntryPath = fileURLToPath(import.meta.url);
  const runtime = () => recordRuntimeMetadata(paths, { cliEntryPath, packageVersion: readPackageVersion() });
  const globalVersion = () => versionAt(path.join(expandTilde(config.pack.localRepo, paths.homeDir), "manifest.json"));
  const install = (backend?: SchedulerBackend | "auto") =>
    installScheduler(config, paths, { backend, cliEntryPath });
  const warn = (messages: string[]) => {
    for (const message of messages) process.stderr.write("Warning: " + message + "\n");
  };

  async function logRun<T>(
    command: RunLogCommand,
    options: LogRunOptions,
    execute: (outcome: RunOutcome) => T | Promise<T>,
  ): Promise<T> {
    const label = options.action ? command + " " + options.action : command;
    const outcome: RunOutcome = { status: "ok", summary: label + " completed" };
    if (options.disabled) return execute(outcome);
    const startedAt = new Date();
    const versionBefore = options.version?.();
    const persist = () => {
      const finishedAt = new Date();
      appendRunLog(paths, config, {
        command, action: options.action, scope: options.scope, trigger,
        startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
        durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
        versionBefore, ...outcome,
        versionAfter: outcome.versionAfter === undefined ? options.version?.() : outcome.versionAfter,
      });
    };
    let result: T;
    try {
      if (options.runtime) runtime();
      result = await execute(outcome);
    } catch (error) {
      outcome.summary = label + " failed";
      outcome.status = "error";
      outcome.error = logErrorMessage(error);
      try {
        persist();
      } catch (logError) {
        warn(["Failed to record run: " + messageOf(logError)]);
      }
      throw error;
    }
    try {
      persist();
    } catch (logError) {
      warn(["Failed to record run: " + messageOf(logError)]);
    }
    return result;
  }

  switch (cmd) {
    case "init": {
      if (initializeConfig) saveConfig(paths, config);
      let schedInfo = "skipped (--no-scheduler)";
      runtime();
      if (flags.scheduler !== false) {
        const res = install();
        schedInfo = `${res.backend} (${res.filesWritten.length || res.cronLines.length || res.tasks?.length || 0} entries)`;
        if (res.warnings.length > 0) {
          process.stderr.write(res.warnings.map((w) => `Warning: ${w}`).join("\n") + "\n");
        }
      }
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            evolverHome: paths.evolverHome,
            configFile: paths.configFile,
            sources: config.sources.enabled,
            targets: config.targets.enabled,
            runner: config.runner.primary,
            scheduler: schedInfo,
          },
          null,
          2
        ) + "\n"
      );
      return;
    }

    case "config": {
      const sub = positional[1];
      let mutated = false;
      const patch = textFlag(flags, "patch");
      if (patch !== undefined) {
        config = applyConfigPatch(config, patch);
        mutated = true;
      }
      const setRunner = asString(flags["set-runner"]);
      if (setRunner) {
        config.runner.primary = parseRunnerSpec(setRunner, config.runner.primary);
        mutated = true;
      }
      const setFallback = asString(flags["set-fallback"]);
      if (setFallback) {
        config.runner.fallback =
          setFallback === "null"
            ? null
            : parseRunnerSpec(setFallback, config.runner.fallback);
        mutated = true;
      }
      const setReviewer = asString(flags["set-reviewer"]);
      if (setReviewer) {
        config.runner.reviewer =
          setReviewer === "null"
            ? null
            : parseRunnerSpec(setReviewer, config.runner.reviewer);
        mutated = true;
      }
      const sourcesCsv = asString(flags.sources);
      if (sourcesCsv !== undefined) {
        validateCsvNames(sourcesCsv, VALID_SOURCE_NAMES, "--sources");
        config = setConfigValue(config, "sources.enabled", sourcesCsv);
        mutated = true;
      }
      const targetsCsv = asString(flags.targets);
      if (targetsCsv !== undefined) {
        validateCsvNames(targetsCsv, VALID_TARGET_NAMES, "--targets");
        config = setConfigValue(config, "targets.enabled", targetsCsv);
        mutated = true;
      }
      const setExpr = asString(flags.set);
      if (setExpr) {
        const eq = setExpr.indexOf("=");
        if (eq <= 0) throw new Error("--set requires key=value format");
        config = setConfigByDotPath(config, setExpr.slice(0, eq), setExpr.slice(eq + 1));
        mutated = true;
      }
      if (mutated || sub === "save" || flags["reload-scheduler"]) {
        rejectUnsupportedDryRun(flags, "config");
        saveConfig(paths, config);
      }
      if (flags["reload-scheduler"]) {
        try {
          warn(install().warnings);
        } catch (error) {
          warn(["Scheduler reload failed: " + messageOf(error)]);
        }
        runtime();
      }
      process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
      return;
    }

    case "subscribe": {
      rejectUnsupportedDryRun(flags, "subscribe");
      const src = positional[1];
      if (!src) throw new Error("subscribe requires <pack-path-or-git-url>");
      const result = await logRun("subscribe", { runtime: true }, (log) => {
        const res = subscribePack(src, config, paths, { cliEntryPath });
        let scheduler: unknown = "skipped (--no-scheduler)";
        let schedulerWarnings = 0;
        if (flags.scheduler !== false) {
          const sched = install();
          scheduler = {
            backend: sched.backend,
            filesWritten: sched.filesWritten,
            cronLines: sched.cronLines,
            warnings: sched.warnings,
          };
          warn(sched.warnings);
          schedulerWarnings = sched.warnings.length;
        }
        log.status = schedulerWarnings || res.warnings?.length ? "warn" : "ok";
        log.versionAfter = res.version;
        return { ...res, scheduler };
      });
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return;
    }

    case "sync": {
      const dryRun = Boolean(flags["dry-run"]);
      const res = await logRun("sync", { disabled: dryRun, runtime: true }, (log) => {
        if (dryRun) {
          return { skipped: true, reason: "dry-run", pulled: false, version: globalVersion(), syncedTargets: [], incompleteTargets: [], skippedTargets: [] };
        }
        const synced = syncNow(config, paths, {
          ifStale: Boolean(flags["if-stale"]),
          noPull: flags.pull === false,
          projectDir: asString(flags.project),
          quiet: Boolean(flags.quiet),
          force: Boolean(flags.force),
          cliEntryPath,
        });
        log.status = synced.skipped ? "skipped" : synced.warnings?.length ? "warn" : "ok";
        log.summary = synced.skipped ? "Sync skipped: " + (synced.reason ?? "not needed") :
          "Synced " + synced.syncedTargets.length + " target(s)";
        log.versionAfter = synced.version;
        return synced;
      });
      if (!flags.quiet) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      }
      return;
    }

    case "scheduler": {
      const sub = positional[1];
      if (sub === "install" || sub === "uninstall") rejectUnsupportedDryRun(flags, "scheduler " + sub);
      const backend = oneOfFlag(flags, "backend", ["auto", "systemd", "cron", "launchd", "windows-task"]);
      const healthFor = (selected: SchedulerBackend | "auto" | undefined = backend) =>
        checkSchedulerHealth(config, { paths, backend: selected });
      if (sub === "status") {
        process.stdout.write(JSON.stringify({ ...healthFor(), schedule: config.schedule }, null, 2) + "\n");
      } else if (sub === "install") {
        const result = await logRun("scheduler", { action: sub, runtime: true }, (log) => {
          const res = install(backend);
          const ok = res.backend !== "none";
          const health = healthFor(ok ? res.backend : backend);
          log.status = !ok ? "error" : res.warnings.length || !health.ok ? "warn" : "ok";
          log.summary = ok ? "Installed scheduler: " + res.backend : "No scheduler backend installed";
          log.details = { backend: res.backend, healthy: health.ok };
          return { ok, ...res, health, schedule: config.schedule };
        });
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else if (sub === "uninstall") {
        const result = await logRun("scheduler", { action: sub }, (log) => {
          const res = uninstallScheduler(paths, { backend });
          const health = healthFor();
          if (health.backend !== "none") {
            log.status = "warn";
            log.summary = "Scheduler entries still detected";
          }
          return { ok: true, ...res, health, schedule: config.schedule };
        });
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        throw new Error("Usage: agent-evolver scheduler <status|install|uninstall> [--backend <backend>]");
      }
      return;
    }

    case "logs": {
      const rawLimit = textFlag(flags, "limit");
      const limit = rawLimit === undefined ? undefined : Number(rawLimit);
      if (rawLimit !== undefined && (!/^-?\d+$/.test(rawLimit) || !Number.isSafeInteger(limit))) {
        throw new Error("Invalid --limit: expected an integer");
      }
      const result = readRunLogs(paths, {
        limit, command: textFlag(flags, "command"), status: textFlag(flags, "status"),
        trigger: flags.trigger === undefined ? undefined : trigger,
      });
      process.stdout.write(JSON.stringify({ ok: true, logFile: paths.runsLogFile, ...result }, null, 2) + "\n");
      return;
    }

    case "review": {
      const sub = positional[1];
      if (sub === "list") {
        process.stdout.write(JSON.stringify({ ok: true, pendingReviews: listGlobalReviews(paths) }, null, 2) + "\n");
      } else if (sub === "apply") {
        rejectUnsupportedDryRun(flags, "review apply");
        const result = await applyGlobalReview(config, paths, { reviewPath: textFlag(flags, "review"), expectedDigest: textFlag(flags, "digest"), trigger });
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        throw new Error("Usage: agent-evolver review <list|apply> [--review <path>]");
      }
      return;
    }

    case "inspect": {
      process.stdout.write(JSON.stringify(inspectGlobalPack(config, paths), null, 2) + "\n");
      return;
    }

    case "audit": {
      const report = await runPipelineAudit(config, paths, {
        since: asString(flags.since), date: asString(flags.date),
      });
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      if (!report.ok) process.exitCode = 1;
      return;
    }

    case "doctor": {
      const report = await runDoctor(config, paths);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (!report.ok) process.exitCode = 1;
      return;
    }

    case "uninstall": {
      rejectUnsupportedDryRun(flags, "uninstall");
      const tgt = withPackWriteLock(config, paths, () => uninstallTargets(paths));
      const sched = uninstallScheduler(paths);
      if (!flags["keep-config"] && fs.existsSync(paths.configFile)) {
        fs.rmSync(paths.configFile, { force: true });
      }
      process.stdout.write(
        `${JSON.stringify({ ok: true, ...tgt, ...sched }, null, 2)}\n`
      );
      return;
    }

    case "collect": {
      const dryRun = Boolean(flags["dry-run"]);
      const summary = await logRun("collect", { disabled: dryRun }, async (log) => {
        const collected = await collectSessionsAndIncidents(config, paths, {
          since: asString(flags.since),
          dryRun,
          ignoreWatermarks: Boolean(flags["ignore-watermarks"]),
        });
        log.summary = "Collected " + collected.sessionsCollected + " session(s) and " +
          collected.incidentsCreated + " incident(s)";
        if (collected.failedSources.length) {
          log.status = "warn";
          log.details = { failedSources: collected.failedSources };
        }
        return collected;
      });
      process.stdout.write(
        `${JSON.stringify(
          {
            sessionsCollected: summary.sessionsCollected,
            arcsStitched: summary.arcsStitched,
            incidentsCreated: summary.incidentsCreated,
            bySource: summary.bySource,
            failedSources: summary.failedSources,
            dryRun,
          },
          null,
          2
        )}\n`
      );
      return;
    }

    case "eval": {
      const dryRun = Boolean(flags["dry-run"]);
      const date = validateDateFlag(flags);
      const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
      const scorecard = await logRun("eval", { disabled: dryRun }, (log) => {
        const evaluated = evaluateVersionEfficacy({ config, paths, packDir, date, dryRun });
        log.versionAfter = evaluated.activeVersion;
        log.status = evaluated.rollbackDecision.shouldRollback ? "warn" : "ok";
        log.summary = "Evaluated " + evaluated.totalSessionsScanned + " session(s)";
        return evaluated;
      });
      process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
      return;
    }

    case "project": {
      const sub = positional[1];
      const mutating = sub !== undefined && ["enable", "disable", "apply", "rollback", "uninstall"].includes(sub);
      if (mutating) rejectUnsupportedDryRun(flags, "project " + sub);
      const flaggedDir = textFlag(flags, "project");
      const positionalDir = positional[2];
      if (positional.length > 3 || (flaggedDir && positionalDir)) {
        throw new Error("Supply a single project directory as [dir] or --project <dir>");
      }
      const dir = flaggedDir ?? positionalDir;
      const execute = () => {
        switch (sub) {
          case "enable": {
            const { config: _updatedConfig, ...enabled } = enableProject(config, paths, {
              dir,
              name: textFlag(flags, "name"),
              publishMode: oneOfFlag(flags, "publish-mode", ["review", "auto"]),
              syncClaudeProjectRules: typeof flags["claude-rules"] === "boolean" ? flags["claude-rules"] : undefined,
              syncSkills: typeof flags.skills === "boolean" ? flags.skills : undefined,
              keepDefaultScope: flags["keep-default-scope"] === true,
            });
            return enabled;
          }
          case "disable":
            return disableProject(config, paths, dir);
          case "list":
            if (dir) throw new Error("Usage: agent-evolver project list (no directory)");
            return listProjects(config, paths);
          case "status":
            return getProjectStatus(config, paths, dir);
          case "apply":
            return applyProjectReview(config, paths, { dirOrId: dir, reviewPath: textFlag(flags, "review"), expectedDigest: textFlag(flags, "digest") });
          case "rollback":
            return rollbackProject(config, paths, { dirOrId: dir, toVersion: textFlag(flags, "to"), reason: textFlag(flags, "reason") });
          case "uninstall":
            return uninstallProject(config, paths, {
              dirOrId: dir, keepConfig: flags["keep-config"] === true, removePrivate: flags["remove-private"] === true,
            });
          default:
            throw new Error("Usage: agent-evolver project <enable|disable|list|status|apply|rollback|uninstall> [dir] [options]");
        }
      };
      const result = mutating ? await logRun("project", { action: sub, scope: "project" }, execute) : execute();
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return;
    }

    case "evolve": {
      const modeRaw = asString(flags.mode) ?? "daily";
      if (modeRaw !== "daily" && modeRaw !== "weekly") {
        throw new Error(`Invalid --mode "${modeRaw}", expected daily or weekly`);
      }
      const date = validateDateFlag(flags);
      const runnerOverride = asString(flags.runner);
      if (runnerOverride) {
        config.runner.primary = parseRunnerSpec(runnerOverride, config.runner.primary);
      }
      const requestedScope: EvolutionScope | undefined = oneOfFlag(flags, "scope", ["global", "project", "all"]);
      const projectDir = textFlag(flags, "project");
      const effectiveScope = requestedScope ?? config.projects?.defaultScope ?? "global";
      const options = {
        mode: modeRaw,
        dryRun: Boolean(flags["dry-run"]),
        date,
        since: asString(flags.since),
        force: Boolean(flags.force),
      } satisfies Parameters<typeof runEvolve>[2];
      const version = () => {
        if (effectiveScope !== "project") return globalVersion();
        const enabled = (config.projects?.registered ?? []).filter((entry) => entry.enabled);
        const project = projectDir ? findRegisteredProject(config, projectDir) : enabled.length === 1 ? enabled[0] : undefined;
        return project ? versionAt(resolveProjectRepoPaths(project.rootPath).manifestFile) : null;
      };
      const result = await logRun("evolve", {
        disabled: options.dryRun, runtime: true, action: modeRaw, scope: effectiveScope, version,
      }, async (log) => {
        if (effectiveScope === "global" && !projectDir) {
          const res = await runEvolve(config, paths, options);
          log.summary = "Evolution: " + res.action;
          if (res.action === "lint_rejected") {
            log.status = "error";
            process.exitCode = 1;
          } else if (res.action === "reviewer_rejected") {
            log.status = "warn";
          } else if (res.action === "no_incidents") {
            log.status = "skipped";
          }
          return res;
        }
        const res = await runScopedEvolve(config, paths, { ...options, scope: effectiveScope, projectDir });
        log.summary = "Evolution processed " + res.projects.length + " project(s)" +
          (res.global ? " and the global pack (" + res.global.action + ")" : "");
        if (!res.ok) {
          log.status = "error";
          process.exitCode = 1;
        }
        return res;
      });
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return;
    }

    case "lint": {
      const targetDir = positional[1]
        ? path.resolve(positional[1])
        : expandTilde(config.pack.localRepo, paths.homeDir);
      const res = lintPack(targetDir, {
        extraDenylist: getGlobalDenylistPatterns(config),
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (!res.ok) process.exitCode = 1;
      return;
    }

    case "rollback": {
      rejectUnsupportedDryRun(flags, "rollback");
      const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
      const reason = asString(flags.reason) ?? "Manual rollback requested via CLI";
      const result = await logRun("rollback", { version: globalVersion }, (log) => withPackWriteLock(config, paths, (sync) => {
        const rb = rollbackPack(packDir, {
          toTag: asString(flags.to),
          reason,
          autoGitCommitTag: config.publish.autoGitCommitTag,
          autoGitPush: config.publish.autoGitPush,
          branch: config.pack.branch,
          remote: config.pack.remoteUrl,
          extraDenylist: getGlobalDenylistPatterns(config),
        });
        const synced = sync({ noPull: true, cliEntryPath, force: true });
        log.status = synced.warnings?.length ? "warn" : "ok";
        log.versionAfter = rb.newVersion;
        return { rollback: rb, synced };
      }));
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return;
    }

    case "record-mistake": {
      rejectUnsupportedDryRun(flags, "record-mistake");
      const summary = asString(flags.summary);
      if (!summary) throw new Error("record-mistake requires --summary <text>");
      const sevRaw = asString(flags.severity);
      if (sevRaw !== undefined && sevRaw !== "normal" && sevRaw !== "high") {
        throw new Error(`Invalid --severity "${sevRaw}": expected "normal" or "high"`);
      }
      const inc = recordMistake({
        config,
        paths,
        summary,
        severity: sevRaw as "normal" | "high" | undefined,
        suspectedPrincipleId: asString(flags.principle),
        sessionId: asString(flags["session-id"]),
        context: asString(flags.context),
        source: asString(flags.source),
        scope: oneOfFlag(flags, "scope", ["global", "project"]),
        projectDir: textFlag(flags, "project"),
      });
      process.stdout.write(`${JSON.stringify(inc, null, 2)}\n`);
      return;
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run 'agent-evolver --help' for usage.`);
  }
}

main().catch((err) => {
  process.stderr.write(`Error: ${(err as Error).message}\n`);
  process.exitCode = 1;
});
