import type { PluginServerContext } from "@getpaseo/plugin/server";
import fs from "node:fs";
import os from "node:os";
import {
  createEvolverTools,
  EVOLVER_TOOLS_HINT,
  shouldInjectEvolverTools,
} from "./server/agent-tools.ts";
import {
  getEvolverStatus,
  previewCollectDryRun,
  recordMistake,
  scheduleStartupUpdateCheck,
  syncMethodology,
  getEvolverConfig,
  checkEvolverPush,
  createEvolutionSession,
  runEvolverDoctor,
  manageEvolverScheduler,
  getEvolverLogs,
  manageEvolverProject,
  inspectEvolverMethodology,
  applyEvolverGlobalReview,
  installOrUpdateCore,
  uninstallCoreFromPlugin,
} from "./server/evolver-bridge.ts";
import {
  evolverEvolveDryRunRpc,
  evolverRecordMistakeRpc,
  evolverStatusRpc,
  evolverSyncRpc,
  evolverConfigGetRpc,
  evolverConfigSaveRpc,
  evolverCredentialsRpc,
  evolverHttpsCredentialWriteRpc,
  evolverEvolveRpc,
  evolverRollbackRpc,
  evolverDoctorRpc,
  evolverPushCheckRpc,
  evolverSchedulerRpc,
  evolverLogsRpc,
  evolverProjectRpc,
  evolverInspectRpc,
  evolverReviewApplyRpc,
  evolverCoreInstallRpc,
  evolverCoreUninstallRpc,
  type CoreAutoUpgrade,
} from "./shared/contracts.ts";
import { manageEvolverCredentials, runEvolverReleaseRollback, saveEvolverPluginConfig, writeEvolverHttpsCredential } from "./server/rule-settings.ts";
import { requireCompatibleCore } from "./server/control-plane.ts";
import { syncModelSchema } from "./shared/sync-model.ts";
import { DEFAULT_EVOLVER_SETTINGS, evolverSettings, type EvolverSettingsValues } from "./shared/settings.ts";
import { evolverReportsRpc } from "./shared/reports.ts";
import { pluginVersion, supportsReports } from "./shared/version.ts";
import { advanceReportState, listEvolverReports, manageEvolverReports, readReportState, reportDirectory } from "./server/reports.ts";
import { startReportWatching } from "./server/report-notifications.ts";
import { autoUpgradeManagedCore, cleanDetail } from "./server/core-lifecycle.ts";
import { detectCoreVersion, resolveDataHome, runCliQuiet } from "./server/cli-process.ts";
import { createFallbackScheduler } from "./server/fallback-scheduler.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(evolverSettings);
  const lifecycleAbort = new AbortController();
  let disposed = false;
  let autoHome: string | undefined;
  let autoUpgrade: CoreAutoUpgrade = { state: "skipped", from: null, to: pluginVersion, reason: "scheduled", at: new Date().toISOString() };
  let finishStartup: () => void = () => {};
  const startupUpgrade = new Promise<void>((resolve) => { finishStartup = resolve; });

  async function requireValues(): Promise<EvolverSettingsValues> {
    if (disposed) throw new Error("插件已停用");
    let state: Awaited<ReturnType<typeof settings.read>>;
    try {
      state = await settings.read();
    } catch {
      throw new Error("无法读取当前插件设置，操作已停止");
    }
    if (disposed) throw new Error("插件已停用");
    if (state.status !== "ready") throw new Error("当前插件设置无效，操作已停止");
    return state.values;
  }

  async function readValues(): Promise<EvolverSettingsValues> {
    try {
      return await requireValues();
    } catch {
      return DEFAULT_EVOLVER_SETTINGS;
    }
  }

  async function requireCoreWrites(): Promise<EvolverSettingsValues> {
    const values = await requireValues();
    await requireCompatibleCore(values);
    return values;
  }

  const reports = typeof server.notifications?.send === "function" ? startReportWatching(async (signal) => {
    let { cliPath, evolverHome, reportNotify } = await requireValues();
    if (!supportsReports(detectCoreVersion({ cliPath, evolverHome }))) {
      // After upgrading a pre-report core, establish the initial cursor before its first new report.
      await startupUpgrade;
      ({ cliPath, evolverHome, reportNotify } = await requireValues());
    }
    const opts = { cliPath, evolverHome, signal };
    return {
      directory: reportDirectory(opts),
      notifications: !supportsReports(detectCoreVersion(opts)) ? undefined : {
        policy: reportNotify,
        list: () => listEvolverReports({ ...opts, timeoutMs: 15_000 }),
        readState: () => readReportState(opts),
        advance: (patch, initial) => advanceReportState(opts, patch, initial),
        send: (input) => server.notifications.send(input),
      },
    };
  }) : undefined;
  const evolution = createEvolutionSession(undefined, () => reports?.check());
  let watchedConfig: { home: string; watch: fs.FSWatcher } | undefined;
  function watchSchedule(home?: string) {
    if (watchedConfig?.home === home) return;
    watchedConfig?.watch.close();
    watchedConfig = undefined;
    if (!home || disposed) return;
    try {
      const watch = fs.watch(home, { persistent: false }, (_event, file) => {
        if (file === "config.json" || file === null) void fallback.refresh();
      });
      watchedConfig = { home, watch };
      watch.on("error", () => { if (watchedConfig?.watch === watch) watchSchedule(); });
    } catch { /* Every scheduled wake still re-reads the current config. */ }
  }
  const fallback = createFallbackScheduler(async (signal) => {
    let values = await readValues();
    if (!values.fallbackScheduler) {
      watchSchedule();
      return { enabled: false };
    }
    await startupUpgrade;
    if (signal.aborted) return { enabled: false };
    values = await readValues();
    if (!values.fallbackScheduler) {
      watchSchedule();
      return { enabled: false };
    }
    const opts = { cliPath: values.cliPath, evolverHome: values.evolverHome, signal, trigger: "scheduler" as const };
    const home = resolveDataHome(values.evolverHome);
    watchSchedule(home);
    let config: Awaited<ReturnType<typeof requireCompatibleCore>>;
    try { config = await requireCompatibleCore(opts); }
    catch (error) { return { enabled: true, reason: cleanDetail(error instanceof Error ? error.message : String(error)) }; }
    const syncModel = config?.schemaVersion === 2 ? syncModelSchema.safeParse(config.syncModel).data : undefined;
    if (config?.schemaVersion === 2 && !syncModel) return { enabled: true, reason: "本机同步角色不可读，兜底未启用" };
    const allowed = syncModel ? [...(syncModel.pull.enabled ? ["sync" as const] : []),
      ...(syncModel.evolve.enabled ? ["daily", "weekly"] as const : [])] : undefined;
    const scheduler = await manageEvolverScheduler({ action: "status" }, opts);
    return {
      enabled: true,
      available: scheduler.ok ? scheduler.available : undefined,
      installed: scheduler.backend !== "none",
      schedule: syncModel && !scheduler.fallbackPlan ? undefined : scheduler.schedule ?? undefined,
      plans: scheduler.fallbackPlan,
      identity: home + "\0" + values.cliPath,
      tasks: allowed,
      reason: scheduler.error ?? (syncModel && !scheduler.fallbackPlan ? "核心没有提供可用的错峰计划，Paseo 兜底未启动。" : undefined),
      async run(task, runSignal) {
        if (runSignal.aborted || disposed) return { ok: false, message: "任务已取消" };
        if (task === "sync") {
          if (syncModel) {
            const { ok, error } = await syncMethodology({ ...opts, signal: runSignal });
            return { ok, message: error ?? "定时同步已完成" };
          }
          try {
            await runCliQuiet(["sync", "--quiet", "--trigger", "scheduler"], { ...opts, timeoutMs: 900_000, signal: runSignal });
            return { ok: true, message: "定时同步已完成" };
          } catch (error) {
            return { ok: false, message: cleanDetail(error instanceof Error ? error.message : String(error)) };
          }
        }
        // The timer already runs off-RPC. Wait here for the result and reuse the session's completion hook.
        const result = await evolution.invoke({ mode: task }, { ...opts, signal: runSignal });
        return { ok: result.ok, message: cleanDetail(result.error ?? result.summary) };
      },
    };
  });
  const unsubscribeSettings = settings.subscribe?.((state) => {
    reports?.rebind();
    if ((state.status === "ready" && state.values.fallbackScheduler) || fallback.status().enabled) void fallback.refresh();
  });

  function setUpgrade(state: CoreAutoUpgrade) {
    if (disposed) return;
    autoUpgrade = state;
    const title = "[agent-evolver] 核心自动升级 " + state.state;
    if (state.state === "failed") console.error(title + "：" + state.error);
    else console.info(title + (state.reason ? "：" + state.reason : "：" + state.from + " → " + state.to));
  }
  function runUpgrade({ cliPath, evolverHome }: EvolverSettingsValues) {
    return autoUpgradeManagedCore({ cliPath, evolverHome, signal: lifecycleAbort.signal }, (state) => {
      autoHome = resolveDataHome(evolverHome);
      setUpgrade(state);
    });
  }
  const upgradeTimer = setTimeout(() => {
    void requireValues().then(runUpgrade).catch((error: unknown) => {
      setUpgrade({ state: "skipped", reason: cleanDetail(error instanceof Error ? error.message : String(error)),
        from: null, to: pluginVersion, at: new Date().toISOString() });
    }).finally(finishStartup);
  }, 15_000);
  upgradeTimer.unref();

  // Keep the existing sync --if-stale check, but don't race a core replacement.
  const cancelStartupCheck = scheduleStartupUpdateCheck({
    readOptions: async () => {
      await startupUpgrade;
      const { cliPath, evolverHome, fallbackScheduler } = await requireValues();
      if (fallbackScheduler && !fallback.status().enabled) void fallback.refresh();
      return { cliPath, evolverHome };
    },
  });

  const unhook = server.addHook("agent.open.before", async ({ request }) => {
    if (disposed) return;
    const values = await readValues();
    if (values.injectTools === false || !shouldInjectEvolverTools(request)) return;
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), EVOLVER_TOOLS_HINT],
      tools: [
        ...request.tools,
        ...createEvolverTools({ readSettings: requireCoreWrites }),
      ],
    };
  });

  server.handle(evolverStatusRpc, async (input) => {
    const values = await readValues();
    const status = await getEvolverStatus({ cliPath: values.cliPath, evolverHome: values.evolverHome, includeScheduler: input.includeScheduler });
    return { ...status, hostname: os.hostname(), fallbackScheduler: fallback.status(),
      coreAutoUpgrade: autoHome === undefined || autoHome === status.evolverHome ? autoUpgrade : undefined };
  });

  server.handle(evolverSyncRpc, async (input) => {
    const values = await requireValues();
    return syncMethodology({ force: input.force, cliPath: values.cliPath, evolverHome: values.evolverHome });
  });

  server.handle(evolverRecordMistakeRpc, async (input) => {
    const values = await requireCoreWrites();
    return recordMistake(input, { cliPath: values.cliPath, evolverHome: values.evolverHome });
  });

  server.handle(evolverEvolveDryRunRpc, async () => {
    const values = await requireCoreWrites();
    return previewCollectDryRun({ cliPath: values.cliPath, evolverHome: values.evolverHome });
  });

  server.handle(evolverConfigGetRpc, async (_input, { paseo }) => getEvolverConfig(await readValues(), paseo));
  server.handle(evolverConfigSaveRpc, async (input) => {
    const values = await requireValues();
    const result = await saveEvolverPluginConfig(input, values);
    if (result.ok && !result.preview && values.fallbackScheduler) await fallback.refresh();
    return result;
  });
  server.handle(evolverCredentialsRpc, async (input) => manageEvolverCredentials(input,
    await (input.action.endsWith("-status") || input.action === "test" || input.action === "ssh-inspect-host" ? readValues() : requireValues())));
  server.handle(evolverHttpsCredentialWriteRpc, async (input) => {
    try { return await writeEvolverHttpsCredential(input, await requireValues()); }
    catch { return { ok: false, error: "核心当前不可写，未保存 HTTPS 凭据。" }; }
  });
  server.handle(evolverEvolveRpc, async (input) => evolution.invoke(input,
    await ("operation" in input ? requireValues() : requireCoreWrites())));
  server.handle(evolverRollbackRpc, async (input) => runEvolverReleaseRollback(input,
    await (input.operation === "preview" ? readValues() : requireValues())));
  server.handle(evolverDoctorRpc, async () => runEvolverDoctor(await readValues()));
  server.handle(evolverPushCheckRpc, async () => checkEvolverPush(await readValues()));
  server.handle(evolverSchedulerRpc, async (input) => {
    const values = await (input.action === "status" ? readValues() : requireCoreWrites());
    if (input.schedule) return { ok: false, schedulerOk: false, backend: "none" as const, details: [], schedule: null, warnings: [],
      error: "请先在设置页保存定时时间，再启用已配置的定时任务。" };
    const result = await manageEvolverScheduler(input, values);
    if (input.action !== "status" && values.fallbackScheduler) await fallback.refresh();
    return { ...result, fallbackScheduler: fallback.status() };
  });
  server.handle(evolverLogsRpc, async (input) => getEvolverLogs(input, await readValues()));
  server.handle(evolverReportsRpc, async (input) => {
    const result = await manageEvolverReports(input, await (input.action === "list" ? readValues() : requireValues()));
    if (input.action === "list") reports?.check();
    return result;
  });
  server.handle(evolverProjectRpc, async (input) => {
    const values = await (input.action === "list" || input.action === "status" ? readValues() : requireCoreWrites());
    if (input.action === "rollback") return { ok: false, data: null, message: "未执行项目回滚", error: "请使用新版撤销入口，整体恢复需要先确认预览。" };
    return manageEvolverProject(input, values);
  });
  server.handle(evolverInspectRpc, async () => inspectEvolverMethodology(await readValues()));
  server.handle(evolverReviewApplyRpc, async (input) => applyEvolverGlobalReview(input, await requireCoreWrites()));

  server.handle(evolverCoreInstallRpc, async (input) => {
    const values = await requireValues();
    if (input.retryAutoUpgrade) return runUpgrade(values);
    const { cliPath, evolverHome } = values;
    return installOrUpdateCore(input, { cliPath, evolverHome, signal: lifecycleAbort.signal });
  });
  server.handle(evolverCoreUninstallRpc, async (input) => {
    const { cliPath, evolverHome } = await requireValues();
    return uninstallCoreFromPlugin(input, { cliPath, evolverHome, signal: lifecycleAbort.signal });
  });

  return () => {
    disposed = true;
    cancelStartupCheck();
    clearTimeout(upgradeTimer);
    finishStartup();
    unsubscribeSettings?.();
    fallback.dispose();
    watchSchedule();
    reports?.dispose();
    lifecycleAbort.abort();
    evolution.dispose();
    unhook();
  };
}
