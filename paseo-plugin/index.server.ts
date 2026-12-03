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
} from "./shared/contracts.ts";
import { DEFAULT_EVOLVER_SETTINGS, evolverSettings, type EvolverSettingsValues } from "./shared/settings.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(evolverSettings);
  const evolution = createEvolutionSession();
  const lifecycleAbort = new AbortController();
  let disposed = false;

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
    return getEvolverStatus({ cliPath: values.cliPath, evolverHome: values.evolverHome, includeScheduler: input.includeScheduler });
  });

  server.handle(evolverSyncRpc, async (input, { paseo }) => {
    const values = await requireValues();
    return syncMethodology(
      {
        force: input.force,
        pushHosts: input.pushHosts ?? values.pushOnlineHosts,
        cliPath: values.cliPath,
        evolverHome: values.evolverHome,
      },
      paseo,
    );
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
  server.handle(evolverProjectRpc, async (input) => manageEvolverProject(input,
    await (input.action === "list" || input.action === "status" ? readValues() : requireValues())));
  server.handle(evolverInspectRpc, async () => inspectEvolverMethodology(await readValues()));
  server.handle(evolverReviewApplyRpc, async (input) => applyEvolverGlobalReview(input, await requireValues()));

  server.handle(evolverCoreInstallRpc, async (input) => {
    const { cliPath, evolverHome } = await requireValues();
    return installOrUpdateCore(input, { cliPath, evolverHome, signal: lifecycleAbort.signal });
  });
  server.handle(evolverCoreUninstallRpc, async (input) => {
    const { cliPath, evolverHome } = await requireValues();
    return uninstallCoreFromPlugin(input, { cliPath, evolverHome, signal: lifecycleAbort.signal });
  });

  return () => {
    disposed = true;
    lifecycleAbort.abort();
    evolution.dispose();
    unhook();
  };
}
