import type { PluginClientContext } from "@getpaseo/plugin/client";
import { EvolverSettingsScreen } from "./client/settings-screen";
import { evolverSyncRpc } from "./shared/contracts.ts";
import { requestReportOpen } from "./client/report-navigation.ts";
import { requestSyncFeedback, syncFeedback } from "./client/sync-navigation.ts";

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
        requestSyncFeedback(syncFeedback(await rpc(evolverSyncRpc, {})));
      } catch (error) {
        requestSyncFeedback({ ok: false, message: error instanceof Error ? error.message : "同步请求未完成" });
      }
      openSettings(settingsId);
    },
  });

  const removeNotificationOpen = client.onNotificationOpen(({ event, openSettings }) => {
    requestReportOpen(event.data?.reportId, event.data?.host);
    openSettings(settingsId);
  });

  return () => {
    removeNotificationOpen();
    removeCommand();
    removeSettings();
  };
}
