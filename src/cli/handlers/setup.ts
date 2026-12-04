import { runDoctor } from "../../commands/doctor.js";
import { uninstallCoreState } from "../../commands/uninstall.js";
import { checkPackPushReadiness } from "../../pack/push-check.js";
import { seedStarterPackIfMissing } from "../../pack/starter-pack.js";
import {
  applyConfigPatch,
  loadConfig,
  loadSyncModelConfig,
  parseRunnerSpec,
  runtimeConfigFromView,
  saveConfig,
  setConfigByDotPath,
  setConfigValue,
  VALID_SOURCE_NAMES,
  VALID_TARGET_NAMES,
} from "../../config.js";
import { applySchedulerConfig, checkSchedulerHealth, isSandboxedHome, uninstallScheduler } from "../../sync/scheduler.js";
import { expectedTaskEnabled, nativeScheduleExpressions } from "../../sync/scheduler/plan.js";
import { SCHEDULER_TASK_KINDS } from "../../sync/scheduler/types.js";
import { applyPullOnlyOverwriteLocked, connectRuleSource, connectRuleSourceLocked, isRuleGitSource,
  previewPullOnlyRole, subscribePack, syncNow, syncWithReconciliation, withPackWriteLock } from "../../sync/syncer.js";
import { withPackReconcileLock } from "../../sync/reconcile.js";
import { recordAppliedRuleChange } from "../../sync/rule-publication.js";
import { ruleGitEnv, validateRuleRemote } from "../../pack/git-transport.js";
import type { EvolverConfigV2, SchedulerBackend } from "../../types.js";
import { asString, messageOf, oneOfFlag, rejectUnsupportedDryRun, textFlag, validateCsvNames } from "../args.js";
import type { CliContext } from "../context.js";

export async function init(context: CliContext): Promise<void> {
  const { initializeConfig, paths, config, runtime, flags, install, cliEntryPath } = context;
  const packSource = textFlag(flags, "pack");
  const seed = flags["seed-pack"] === true;
  if (seed && packSource) throw new Error("--seed-pack cannot be combined with --pack");
  if (config.schemaVersion === 2 && packSource && !isRuleGitSource(packSource)) {
    throw new Error("A v2 rule source must be a Git repository");
  }
  if (initializeConfig && !packSource) saveConfig(paths, config);
  const starterPack = seed ? seedStarterPackIfMissing(config, paths, { cliEntryPath }) : undefined;
  let connectedTasks: ReturnType<CliContext["install"]> | undefined;
  const gitConnection = Boolean(packSource && isRuleGitSource(packSource));
  const syncResult = packSource ? isRuleGitSource(packSource)
    ? await connectRuleSource(packSource, paths, { cliEntryPath, beforeSave(_previous, next) {
        context.config = next;
        if (flags.scheduler === false) return;
        connectedTasks = install();
        if (connectedTasks.backend === "none" && !isSandboxedHome(paths) &&
            (next.syncModel?.evolve.enabled || next.syncModel?.pull.enabled)) {
          throw new Error("No scheduler could install the enabled task groups; configuration unchanged");
        }
      } })
    : subscribePack(packSource, config, paths, { cliEntryPath })
    : seed && flags.sync !== false ? (starterPack?.seeded && config.schemaVersion === 2
      ? withPackWriteLock(config, paths, (apply) => {
          const synced = apply({ cliEntryPath, noPull: true });
          if (!synced.incompleteTargets.length) recordAppliedRuleChange(config, paths, "initial");
          return synced;
        })
      : syncNow(config, paths, { cliEntryPath, noPull: true })) : undefined;
  runtime();
  let schedInfo = "skipped (--no-scheduler)";
  if (flags.scheduler !== false && (!gitConnection || connectedTasks)) {
    const res = connectedTasks ?? install();
    schedInfo = `${res.backend} (${res.filesWritten.length || res.cronLines.length || res.tasks?.length || 0} entries)`;
    if (res.warnings.length > 0) {
      process.stderr.write(res.warnings.map((w) => `Warning: ${w}`).join("\n") + "\n");
    }
  }
  if (gitConnection) context.config = loadConfig(paths);
  const doctor = flags.verify === true ? await runDoctor(context.config, paths, { skipSchedulerRefresh: flags.scheduler === false }) : undefined;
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
        sources: context.config.sources.enabled,
        targets: context.config.targets.enabled,
        runner: context.config.runner.primary,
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

export async function config(context: CliContext): Promise<void> {
  if (context.flags["sync-model"] === true) {
    const { flags, positional, paths } = context;
    if (configMutation(context) || flags.capabilities || flags["check-push"] || flags.preview ||
        flags["verify-push"] !== undefined || (positional[1] !== undefined && positional[1] !== "show")) {
      throw new Error("--sync-model is a read-only v2 view and cannot be combined with config changes or checks");
    }
    process.stdout.write(JSON.stringify(loadSyncModelConfig(paths), null, 2) + "\n");
    return;
  }
  if (configMutation(context) && context.flags.preview !== true && context.flags.capabilities !== true && context.flags["check-push"] !== true) {
    // Reject dry-run before the file lock can create its parent directory.
    rejectUnsupportedDryRun(context.flags, "config");
    return withPackReconcileLock(context.paths, () => {
      context.config = loadConfig(context.paths);
      return handleConfig(context);
    });
  }
  return handleConfig(context);
}

function requestsV2(flags: CliContext["flags"]): boolean {
  const set = asString(flags.set);
  if (set?.startsWith("syncModel.") || set?.startsWith("pack.credentials.")) return true;
  if (typeof flags.patch !== "string") return false;
  try {
    const value = JSON.parse(flags.patch);
    return Boolean(value && typeof value === "object" && (Object.hasOwn(value, "syncModel") ||
      (value.pack && typeof value.pack === "object" && Object.hasOwn(value.pack, "credentials"))));
  } catch { return false; } // The patch parser reports a useful error later.
}

function v2View(config: CliContext["config"]): EvolverConfigV2 {
  const { targets: { syncHooks: _hooks, ...targets }, publish: { autoGitPush: _push, ...publish } } = config;
  return { ...config, schemaVersion: 2, targets, publish, syncModel: config.syncModel!,
    pack: { ...config.pack, credentials: config.pack.credentials! } };
}

async function handleConfig(context: CliContext): Promise<void> {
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
  if (config.schemaVersion === 1 && requestsV2(flags)) config = runtimeConfigFromView(loadSyncModelConfig(paths));
  const previous = structuredClone(config);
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
  let refreshedV2Tasks = false;
  if (flags.preview === true && (!mutated || config.schemaVersion !== 2)) {
    throw new Error("Config preview requires a v2 rule role patch");
  }
  if (mutated || sub === "save" || flags["reload-scheduler"]) {
    rejectUnsupportedDryRun(flags, "config");
    const v2 = config.schemaVersion === 2;
    const sourceChanged = config.pack.remoteUrl !== previousPack.remoteUrl || config.pack.branch !== previousPack.branch;
    const switchChanged = JSON.stringify(previous.syncModel) !== JSON.stringify(config.syncModel);
    if (v2 && sourceChanged) {
      if (previous.syncModel?.pull.enabled || config.syncModel?.pull.enabled) throw new Error("Active rule source changes require a subscribe preview");
      if (switchChanged) throw new Error("Save the rule repository address separately from switch changes");
      if (config.pack.remoteUrl) validateRuleRemote(config.pack.remoteUrl, config.pack.branch);
    }
    if (v2 && config.pack.localRepo !== previousPack.localRepo && (previous.syncModel?.pull.enabled || config.syncModel?.pull.enabled)) {
      throw new Error("Cannot switch the local rule directory while a subscription is active");
    }
    const preview = v2 ? previewPullOnlyRole(previous, config, paths) : undefined;
    if (flags.preview === true) {
      process.stdout.write(JSON.stringify(preview ?? { status: "role-preview", confirmRequired: false }, null, 2) + "\n");
      return;
    }
    const choice = oneOfFlag(flags, "role-choice", ["keep", "overwrite"] as const);
    const confirmation = textFlag(flags, "confirm");
    if (preview && (!choice || !confirmation)) throw new Error("Pull-only change requires a role preview and an explicit keep or overwrite choice");
    if (preview && confirmation !== preview.confirmation) throw new Error("Pull-only preview changed; request a new preview");
    if (!preview && (choice || confirmation)) throw new Error("Pull-only preview changed; there is no current role choice to apply");

    const willConnect = v2 && !previous.syncModel?.pull.enabled && config.syncModel?.pull.enabled && choice !== "overwrite";
    if (!willConnect && config.publish.autoGitPush && (flags["verify-push"] === true ||
        (!prevAutoGitPush && (v2 || flags["verify-push"] !== false)))) {
      const push = checkPackPushReadiness(config, paths, v2 && config.pack.remoteUrl
        ? { env: ruleGitEnv(config.pack.remoteUrl, paths, config.pack.credentials) } : undefined);
      if (!push.ok) {
        throw new Error(push.guidance ? `${push.detail}。${push.guidance}` : push.detail);
      }
    }
    const completed: string[] = [];
    if (choice === "overwrite") {
      const id = applyPullOnlyOverwriteLocked(previous, config, paths, preview, context.cliEntryPath);
      warn(["Local rules archived before remote overwrite (recovery " + id + ")"]);
      completed.push("rules overwritten and applied (recovery " + id + ")");
    }
    if (willConnect) {
      const connected = await connectRuleSourceLocked(config.pack.remoteUrl!, paths, {
        branch: config.pack.branch, target: v2View(config), persist: false, cliEntryPath: context.cliEntryPath,
      });
      if (connected.status !== "connected" && connected.status !== "waiting-for-initialization") {
        throw new Error("Rule source activation remains " + connected.status + "; configuration unchanged");
      }
      completed.push(connected.status === "connected" ? "rule repository connected and applied" +
        ("recoveryId" in connected && connected.recoveryId ? " (recovery " + connected.recoveryId + ")" : "") : "empty rule remote checked");
    }
    if (v2) {
      const tasks = applySchedulerConfig(previous, config, paths, { cliEntryPath: context.cliEntryPath });
      warn(tasks.warnings);
      if (!tasks.ok) throw new Error("Scheduler task changes failed; configuration unchanged" +
        (completed.length ? "; completed: " + completed.join(", ") : ""));
      if (flags["reload-scheduler"]) {
        const refreshed = install(undefined, true);
        warn(refreshed.warnings);
        if (refreshed.warnings.length) throw new Error("Existing scheduled tasks could not be refreshed cleanly; configuration unchanged" +
          (completed.length ? "; completed: " + completed.join(", ") : ""));
        refreshedV2Tasks = true;
      }
    }
    if (v2 && prevAutoGitPush && !config.publish.autoGitPush) warn(["Push disabled by the current evolution and pull settings"]);
    saveConfig(paths, config);
  }
  if (flags["reload-scheduler"] && !refreshedV2Tasks) {
    try {
      warn(install().warnings);
    } catch (error) {
      warn(["Scheduler reload failed: " + messageOf(error)]);
    }
    runtime();
  }
  if (refreshedV2Tasks) runtime();
  process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
}

export async function subscribe({ flags, positional, logRun, config, paths, cliEntryPath, install, warn }: CliContext): Promise<void> {
  rejectUnsupportedDryRun(flags, "subscribe");
  const src = positional[1];
  if (!src) throw new Error("subscribe requires <pack-path-or-git-url>");
  if (isRuleGitSource(src)) {
    const connection = { branch: textFlag(flags, "branch"), preview: flags.preview === true,
      confirmation: textFlag(flags, "confirm"), cliEntryPath,
      beforeSave(previous: CliContext["config"], next: CliContext["config"]) {
        if (flags.scheduler === false) return;
        const changed = applySchedulerConfig(previous, next, paths, { cliEntryPath });
        warn(changed.warnings);
        if (!changed.ok) throw new Error("Rule repository prepared but task changes failed; configuration unchanged");
      } };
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
  if (config.schemaVersion === 2) throw new Error("A v2 rule source must be a Git repository");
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
    }, { push: true, reason: "sync" });
    const warnings = synced.warnings ?? [];
    log.status = synced.skipped ? "skipped" : warnings.length ? "warn" : "ok";
    log.summary = synced.skipped ? "Sync skipped: " + (synced.reason ?? "not needed") :
      "Synced " + synced.syncedTargets.length + " target(s)" + (warnings.length ? ", " + warnings.length + " warning(s)" : "");
    // A warn status must say what it warns about; stdout is gone after a scheduled run.
    if (warnings.length) log.details = { ...log.details, warnings };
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
    const health = healthFor();
    let fallbackPlan;
    if (config.syncModel) {
      try {
        fallbackPlan = Object.fromEntries(SCHEDULER_TASK_KINDS.filter((kind) => expectedTaskEnabled(config, kind))
          .map((kind) => [kind, nativeScheduleExpressions(config, kind)]));
      } catch (error) {
        health.details.push("No usable fallback scheduler plan: " + messageOf(error));
      }
    }
    process.stdout.write(JSON.stringify({ ...health, schedule: config.schedule, fallbackPlan }, null, 2) + "\n");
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
