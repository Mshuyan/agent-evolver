import type { PluginServerContext } from "@getpaseo/plugin/server";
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
  saveEvolverConfig,
  subscribeEvolverPack,
  createEvolutionSession,
  runEvolverRollback,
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
  evolverSubscribeRpc,
  evolverEvolveRpc,
  evolverRollbackRpc,
  evolverDoctorRpc,
  evolverSchedulerRpc,
  evolverLogsRpc,
  evolverProjectRpc,
  evolverInspectRpc,
  evolverReviewApplyRpc,
  evolverCoreInstallRpc,
  evolverCoreUninstallRpc,
  type CoreAutoUpgrade,
} from "./shared/contracts.ts";
import { DEFAULT_EVOLVER_SETTINGS, evolverSettings, type EvolverSettingsValues } from "./shared/settings.ts";
import { evolverReportsRpc } from "./shared/reports.ts";
import { pluginVersion, supportsReports } from "./shared/version.ts";
import { advanceReportState, listEvolverReports, manageEvolverReports, readReportState, reportDirectory } from "./server/reports.ts";
import { startReportWatching } from "./server/report-notifications.ts";
import { autoUpgradeManagedCore, cleanDetail } from "./server/core-lifecycle.ts";
import { detectCoreVersion, resolveDataHome } from "./server/cli-process.ts";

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
  const unsubscribeSettings = settings.subscribe?.(() => reports?.rebind());
  const evolution = createEvolutionSession(undefined, () => reports?.check());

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
      const { cliPath, evolverHome } = await requireValues();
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
        ...createEvolverTools({ readSettings: requireValues }),
      ],
    };
  });

  server.handle(evolverStatusRpc, async (input) => {
    const values = await readValues();
    const status = await getEvolverStatus({ cliPath: values.cliPath, evolverHome: values.evolverHome, includeScheduler: input.includeScheduler });
    return { ...status, coreAutoUpgrade: autoHome === undefined || autoHome === status.evolverHome ? autoUpgrade : undefined };
  });

  server.handle(evolverSyncRpc, async (input) => {
    const values = await requireValues();
    return syncMethodology({ force: input.force, cliPath: values.cliPath, evolverHome: values.evolverHome });
  });

  server.handle(evolverRecordMistakeRpc, async (input) => {
    const values = await requireValues();
    return recordMistake(input, { cliPath: values.cliPath, evolverHome: values.evolverHome });
  });

  server.handle(evolverEvolveDryRunRpc, async () => {
    const values = await readValues();
    return previewCollectDryRun({ cliPath: values.cliPath, evolverHome: values.evolverHome });
  });

  server.handle(evolverConfigGetRpc, async (_input, { paseo }) => getEvolverConfig(await readValues(), paseo));
  server.handle(evolverConfigSaveRpc, async (input) => saveEvolverConfig(input, await requireValues()));
  server.handle(evolverSubscribeRpc, async (input) => subscribeEvolverPack(input, await requireValues()));
  server.handle(evolverEvolveRpc, async (input) => evolution.invoke(input, await requireValues()));
  server.handle(evolverRollbackRpc, async (input) => runEvolverRollback(input, await requireValues()));
  server.handle(evolverDoctorRpc, async () => runEvolverDoctor(await readValues()));
  server.handle(evolverSchedulerRpc, async (input) => manageEvolverScheduler(input,
    await (input.action === "status" ? readValues() : requireValues())));
  server.handle(evolverLogsRpc, async (input) => getEvolverLogs(input, await readValues()));
  server.handle(evolverReportsRpc, async (input) => {
    const result = await manageEvolverReports(input, await (input.action === "list" ? readValues() : requireValues()));
    if (input.action === "list") reports?.check();
    return result;
  });
  server.handle(evolverProjectRpc, async (input) => manageEvolverProject(input,
    await (input.action === "list" || input.action === "status" ? readValues() : requireValues())));
  server.handle(evolverInspectRpc, async () => inspectEvolverMethodology(await readValues()));
  server.handle(evolverReviewApplyRpc, async (input) => applyEvolverGlobalReview(input, await requireValues()));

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
    reports?.dispose();
    lifecycleAbort.abort();
    evolution.dispose();
    unhook();
  };
}
