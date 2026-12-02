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
} from "./shared/contracts.ts";
import { DEFAULT_EVOLVER_SETTINGS, evolverSettings, type EvolverSettingsValues } from "./shared/settings.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(evolverSettings);
  const evolution = createEvolutionSession();
  let disposed = false;

  async function readValues(): Promise<EvolverSettingsValues> {
    try {
      const state = await settings.read();
      return state.status === "ready" ? state.values : DEFAULT_EVOLVER_SETTINGS;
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
        ...createEvolverTools({
          readSettings: async () => {
            if (disposed) throw new Error("插件已停用");
            const state = await settings.read();
            if (state.status !== "ready") throw new Error("无法读取智能体工具的当前插件设置");
            return state.values;
          },
        }),
      ],
    };
  });

  server.handle(evolverStatusRpc, async (input) => {
    const values = await readValues();
    return getEvolverStatus({ cliPath: values.cliPath, evolverHome: values.evolverHome, includeScheduler: input.includeScheduler });
  });

  server.handle(evolverSyncRpc, async (input, { paseo }) => {
    const values = await readValues();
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
    const values = await readValues();
    return recordMistake(input, { cliPath: values.cliPath, evolverHome: values.evolverHome });
  });

  server.handle(evolverEvolveDryRunRpc, async () => {
    const values = await readValues();
    return previewCollectDryRun({ cliPath: values.cliPath, evolverHome: values.evolverHome });
  });

  server.handle(evolverConfigGetRpc, async (_input, { paseo }) => getEvolverConfig(await readValues(), paseo));
  server.handle(evolverConfigSaveRpc, async (input) => saveEvolverConfig(input, await readValues()));
  server.handle(evolverSubscribeRpc, async (input) => subscribeEvolverPack(input, await readValues()));
  server.handle(evolverEvolveRpc, async (input) => evolution.invoke(input, await readValues()));
  server.handle(evolverRollbackRpc, async (input) => runEvolverRollback(input, await readValues()));
  server.handle(evolverDoctorRpc, async () => runEvolverDoctor(await readValues()));
  server.handle(evolverSchedulerRpc, async (input) => manageEvolverScheduler(input, await readValues()));
  server.handle(evolverLogsRpc, async (input) => getEvolverLogs(input, await readValues()));
  server.handle(evolverProjectRpc, async (input) => manageEvolverProject(input, await readValues()));
  server.handle(evolverInspectRpc, async () => inspectEvolverMethodology(await readValues()));
  server.handle(evolverReviewApplyRpc, async (input) => applyEvolverGlobalReview(input, await readValues()));

  return () => {
    disposed = true;
    evolution.dispose();
    unhook();
  };
}
