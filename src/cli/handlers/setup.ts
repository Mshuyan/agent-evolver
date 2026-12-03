import { runDoctor } from "../../commands/doctor.js";
import { uninstallCoreState } from "../../commands/uninstall.js";
import { checkPackPushReadiness } from "../../pack/push-check.js";
import { seedStarterPackIfMissing } from "../../pack/starter-pack.js";
import {
  applyConfigPatch,
  loadConfig,
  parseRunnerSpec,
  saveConfig,
  setConfigByDotPath,
  setConfigValue,
  VALID_SOURCE_NAMES,
  VALID_TARGET_NAMES,
} from "../../config.js";
import { checkSchedulerHealth, uninstallScheduler } from "../../sync/scheduler.js";
import { connectRuleSource, isRuleGitSource, subscribePack, syncNow, syncWithReconciliation } from "../../sync/syncer.js";
import { ruleGitEnv, validateRuleRemote } from "../../pack/git-transport.js";
import type { SchedulerBackend } from "../../types.js";
import { withFileLockSync } from "../../utils/lock.js";
import { asString, messageOf, oneOfFlag, rejectUnsupportedDryRun, textFlag, validateCsvNames } from "../args.js";
import type { CliContext } from "../context.js";

export async function init(context: CliContext): Promise<void> {
  const { initializeConfig, paths, config, runtime, flags, install, cliEntryPath } = context;
  const packSource = textFlag(flags, "pack");
  const seed = flags["seed-pack"] === true;
  if (seed && packSource) throw new Error("--seed-pack cannot be combined with --pack");
  if (initializeConfig && !packSource) saveConfig(paths, config);
  const starterPack = seed ? seedStarterPackIfMissing(config, paths, { cliEntryPath }) : undefined;
  const syncResult = packSource ? isRuleGitSource(packSource)
    ? await connectRuleSource(packSource, paths, { cliEntryPath })
    : subscribePack(packSource, config, paths, { cliEntryPath })
    : seed && flags.sync !== false ? syncNow(config, paths, { cliEntryPath, noPull: true }) : undefined;
  runtime();
  let schedInfo = "skipped (--no-scheduler)";
  if (flags.scheduler !== false) {
    const res = install();
    schedInfo = `${res.backend} (${res.filesWritten.length || res.cronLines.length || res.tasks?.length || 0} entries)`;
    if (res.warnings.length > 0) {
      process.stderr.write(res.warnings.map((w) => `Warning: ${w}`).join("\n") + "\n");
    }
  }
  const doctor = flags.verify === true ? await runDoctor(config, paths) : undefined;
  if (doctor && !doctor.ok) process.exitCode = 1;
  process.stdout.write(
    JSON.stringify(
      {
        ok: doctor?.ok ?? true,
        doctor,
        starterPack,
        sync: syncResult,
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

function configMutation(context: CliContext): boolean {
  const { flags, positional } = context;
  return positional[1] === "save" ||
    textFlag(flags, "patch") !== undefined ||
    asString(flags["set-runner"]) !== undefined ||
    asString(flags["set-fallback"]) !== undefined ||
    asString(flags["set-reviewer"]) !== undefined ||
    asString(flags.sources) !== undefined ||
    asString(flags.targets) !== undefined ||
    asString(flags.set) !== undefined ||
    Boolean(flags["reload-scheduler"]);
}

export function config(context: CliContext): void {
  if (configMutation(context) && context.flags.capabilities !== true && context.flags["check-push"] !== true) {
    // Reject dry-run before the file lock can create its parent directory.
    rejectUnsupportedDryRun(context.flags, "config");
    return withFileLockSync(context.paths.lockFile, () => {
      context.config = loadConfig(context.paths);
      handleConfig(context);
    });
  }
  handleConfig(context);
}

function handleConfig(context: CliContext): void {
  const { positional, flags, paths, install, warn, runtime } = context;
  let { config } = context;
  const sub = positional[1];
  const hasMutation = configMutation(context);
  if (flags.capabilities === true) {
    if (hasMutation || flags["check-push"] === true) {
      throw new Error("--capabilities is read-only and cannot be combined with config changes or --check-push");
    }
    process.stdout.write(JSON.stringify({ ok: true, capabilities: { checkPush: true, verifyPush: true, syncModel: 1 } }) + "\n");
    return;
  }
  if (flags["check-push"] === true) {
    if (hasMutation) {
      throw new Error("--check-push is read-only and cannot be combined with config changes");
    }
    const push = checkPackPushReadiness(config, paths, config.pack.remoteUrl && config.pack.credentials
      ? { env: ruleGitEnv(config.pack.remoteUrl, paths, config.pack.credentials) } : undefined);
    process.stdout.write(`${JSON.stringify(push, null, 2)}\n`);
    if (!push.ok) process.exitCode = 1;
    return;
  }
  const prevAutoGitPush = config.publish.autoGitPush;
  const previousPack = config.pack;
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
    if (config.schemaVersion === 2 && (config.pack.remoteUrl !== previousPack.remoteUrl || config.pack.branch !== previousPack.branch)) {
      if (config.syncModel?.pull.enabled) throw new Error("Active rule source changes require a subscribe preview");
      if (config.pack.remoteUrl) validateRuleRemote(config.pack.remoteUrl, config.pack.branch);
    }
    if (config.publish.autoGitPush && (flags["verify-push"] === true || (!prevAutoGitPush && flags["verify-push"] !== false))) {
      const push = checkPackPushReadiness(config, paths);
      if (!push.ok) {
        throw new Error(push.guidance ? `${push.detail}。${push.guidance}` : push.detail);
      }
    }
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
  if (isRuleGitSource(src)) {
    const connection = { branch: textFlag(flags, "branch"), preview: flags.preview === true,
      confirmation: textFlag(flags, "confirm"), cliEntryPath };
    const result = connection.preview ? await connectRuleSource(src, paths, connection) :
      await logRun("subscribe", { runtime: true }, async (log) => {
        const connected = await connectRuleSource(src, paths, connection);
        log.status = "warnings" in connected && connected.warnings?.length ? "warn" : "ok";
        if ("version" in connected) log.versionAfter = connected.version;
        return connected;
      });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }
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
  const res = await logRun("sync", { disabled: dryRun, runtime: true }, async (log) => {
    if (dryRun) {
      return { skipped: true, reason: "dry-run", pulled: false, version: globalVersion(), syncedTargets: [], incompleteTargets: [], skippedTargets: [] };
    }
    const synced = await syncWithReconciliation(config, paths, {
      ifStale: Boolean(flags["if-stale"]),
      noPull: flags.pull === false,
      projectDir: asString(flags.project),
      quiet: Boolean(flags.quiet),
      force: Boolean(flags.force),
      cliEntryPath,
    }, { push: config.schemaVersion !== 2, reason: "sync" });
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
  if (sub === "install" || sub === "uninstall" || sub === "refresh-existing") rejectUnsupportedDryRun(flags, "scheduler " + sub);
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
  } else if (sub === "refresh-existing") {
    const result = await logRun("scheduler", { action: sub }, (log) => {
      const res = install(backend, true);
      log.status = res.warnings.length ? "warn" : "ok";
      log.summary = res.backend === "none" ? "未更新定时任务" : "已刷新已有定时任务，保留启停状态";
      return { ok: true, ...res };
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
    throw new Error("Usage: agent-evolver scheduler <status|install|refresh-existing|uninstall> [--backend <backend>]");
  }
}

export function uninstall({ flags, config, paths }: CliContext): void {
  rejectUnsupportedDryRun(flags, "uninstall");
  const result = uninstallCoreState(config, paths, flags);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (!result.ok) process.exitCode = 1;
}
