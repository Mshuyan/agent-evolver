import type { PluginClientContext } from "@getpaseo/plugin/client";
import { EvolverSettingsScreen } from "./client/settings-screen";
import { evolverSyncRpc } from "./shared/contracts.ts";

const settingsId = "agent-evolver";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: settingsId,
    title: "Agent 自我进化",
    icon: "Sparkles",
    Component: EvolverSettingsScreen,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "sync-methodology",
    title: "同步方法论包（Agent 自我进化）",
    icon: "RefreshCw",
    context: "global",
    keywords: ["evolver", "methodology", "sync", "进化", "方法论", "同步"],
    onSelect: async ({ rpc, openSettings }) => {
      try {
        await rpc(evolverSyncRpc, {});
      } catch {
        // The settings screen surfaces the CLI-missing / error state.
      }
      openSettings(settingsId);
    },
  });

  return () => {
    removeCommand();
    removeSettings();
  };
}
