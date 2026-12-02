import fs from "node:fs";
import {
  applyConfigPatch,
  parseRunnerSpec,
  saveConfig,
  setConfigByDotPath,
  setConfigValue,
  VALID_SOURCE_NAMES,
  VALID_TARGET_NAMES,
} from "../../config.js";
import { checkSchedulerHealth, uninstallScheduler } from "../../sync/scheduler.js";
import { subscribePack, syncNow, withPackWriteLock } from "../../sync/syncer.js";
import { uninstallTargets } from "../../sync/targets.js";
import type { SchedulerBackend } from "../../types.js";
import { asString, messageOf, oneOfFlag, rejectUnsupportedDryRun, textFlag, validateCsvNames } from "../args.js";
import type { CliContext } from "../context.js";

export function init({ initializeConfig, paths, config, runtime, flags, install }: CliContext): void {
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
}

export function config(context: CliContext): void {
  const { positional, flags, paths, install, warn, runtime } = context;
  let { config } = context;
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
  context.config = config;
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
}

export async function subscribe({ flags, positional, logRun, config, paths, cliEntryPath, install, warn }: CliContext): Promise<void> {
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
}

export async function sync({ flags, logRun, globalVersion, config, paths, cliEntryPath }: CliContext): Promise<void> {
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
}

export async function scheduler({ positional, flags, config, paths, logRun, install }: CliContext): Promise<void> {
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
}

export function uninstall({ flags, config, paths }: CliContext): void {
  rejectUnsupportedDryRun(flags, "uninstall");
  const tgt = withPackWriteLock(config, paths, () => uninstallTargets(paths));
  const sched = uninstallScheduler(paths);
  if (!flags["keep-config"] && fs.existsSync(paths.configFile)) {
    fs.rmSync(paths.configFile, { force: true });
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, ...tgt, ...sched }, null, 2)}\n`
  );
}
