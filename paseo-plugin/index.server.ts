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
} from "./server/evolver-bridge.ts";
import {
  evolverEvolveDryRunRpc,
  evolverRecordMistakeRpc,
  evolverStatusRpc,
  evolverSyncRpc,
} from "./shared/contracts.ts";
import { DEFAULT_EVOLVER_SETTINGS, evolverSettings, type EvolverSettingsValues } from "./shared/settings.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(evolverSettings);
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
          cliPath: values.cliPath,
          evolverHome: values.evolverHome,
          pushOnlineHosts: values.pushOnlineHosts,
        }),
      ],
    };
  });

  server.handle(evolverStatusRpc, async () => {
    const values = await readValues();
    return getEvolverStatus({ cliPath: values.cliPath, evolverHome: values.evolverHome });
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

  return () => {
    disposed = true;
    unhook();
  };
}
