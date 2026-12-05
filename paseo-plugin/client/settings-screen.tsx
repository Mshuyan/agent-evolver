import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { evolverConfigGetRpc, evolverStatusRpc } from "../shared/contracts.ts";
import { supportsReports } from "../shared/version.ts";
import { configQueryKey, message, queryRoot, TabBar, type TopTab } from "./sections/common.tsx";
import { Overview } from "./sections/overview.tsx";
import { useCoreLifecycleBusy } from "./sections/core-lifecycle.tsx";
import { GenerationTab, SubscriptionTab, MaintenanceTab, useEvolverPluginSettings } from "./sections/plugin-settings.tsx";
import { SyncRoleDialogs, useSyncRoles } from "./sections/sync-roles.tsx";
import { ReportModal } from "./sections/reports.tsx";
import { consumeReportOpen, pendingReport, subscribeReportOpen, type ReportOpenRequest } from "./report-navigation.ts";
import { consumeSyncFeedback, pendingSyncFeedback, subscribeSyncFeedback, type SyncFeedback } from "./sync-navigation.ts";

const tabs: readonly { id: TopTab; title: string }[] = [
  { id: "overview", title: "概览" },
  { id: "generation", title: "规则生成" },
  { id: "subscription", title: "订阅与应用" },
  { id: "maintenance", title: "核心与维护" },
];

export function EvolverSettingsScreen(props: PluginSurfaceProps) {
  return <ControlPlane key={props.host.id} {...props} />;
}

function ControlPlane({ theme, host, layout }: PluginSurfaceProps) {
  const [tab, setTab] = useState<TopTab>("overview");
  const [report, setReport] = useState<
    ReportOpenRequest | null
  >(null);
  const [syncResult, setSyncResult] = useState<SyncFeedback | null>(null);
  const cache = useQueryClient();
  const requested = useSyncExternalStore(subscribeReportOpen, pendingReport, pendingReport);
  useEffect(() => {
    if (requested && consumeReportOpen(requested)) {
      setTab("overview");
      setReport(requested);
    }
  }, [requested]);
  const requestedSync = useSyncExternalStore(subscribeSyncFeedback, pendingSyncFeedback, pendingSyncFeedback);
  useEffect(() => {
    if (requestedSync && consumeSyncFeedback(requestedSync)) {
      setTab("overview");
      setSyncResult(requestedSync);
      void cache.invalidateQueries({ queryKey: queryRoot(host.id) });
    }
  }, [requestedSync, cache, host.id]);
  const openReport = (id: string) => setReport({ id });
  const readStatus = useRpc(evolverStatusRpc);
  const readConfig = useRpc(evolverConfigGetRpc);
  const pluginSettings = useEvolverPluginSettings(host.id);
  const lifecycleBusy = useCoreLifecycleBusy(host.id);
  const status = useQuery({
    queryKey: [...queryRoot(host.id), "status"], queryFn: () => readStatus({}),
    refetchInterval: (query) => {
      const upgrade = query.state.data?.coreAutoUpgrade;
      return upgrade?.state === "running" || upgrade?.reason === "scheduled" ? 3_000 : false;
    },
  });
  const cliReady = Boolean(status.data?.cliPath);
  const config = useQuery({
    queryKey: configQueryKey(host.id),
    queryFn: () => readConfig({}),
    enabled: cliReady,
  });
  const gap = layout.compact ? 16 : 24;
  const stage = {
    host: host.id,
    theme,
    status: status.data,
    config: config.data?.config ?? null,
    syncModelV2: config.data?.capabilities?.syncModel === 1 && config.data.config?.schemaVersion === 2 && Boolean(config.data.config.syncModel),
    configError: config.data?.error ?? (config.error ? message(config.error) : null),
    configLoading: config.isFetching,
    refreshConfig: () => { void config.refetch(); },
    openMaintenance: () => setTab("maintenance"),
  };
  const model = cliReady && stage.syncModelV2 ? stage.config?.syncModel : undefined;
  const roles = useSyncRoles(host.id, model, stage.config?.pack.remoteUrl?.trim() || null,
    !cliReady || lifecycleBusy || status.data?.coreAutoUpgrade?.state === "running");

  return <View style={{ paddingBottom: gap }}>
    <View style={{ marginBottom: layout.compact ? 16 : 20 }}>
      <TabBar items={tabs} value={tab} onChange={setTab} theme={theme} compact={layout.compact} />
    </View>
    <View style={{ display: tab === "overview" ? "flex" : "none" }} accessibilityElementsHidden={tab !== "overview"}>
      {syncResult && <SettingsSection title="方法论同步">
        <SettingsCard>
          {syncResult.ok ? <SettingsRow label={syncResult.message} /> : <SettingsRow label="同步失败" error={syncResult.message} />}
        </SettingsCard>
      </SettingsSection>}
      <Overview host={host.id} active={tab === "overview"} theme={theme} status={status.data} loading={status.isFetching}
        syncModel={model}
        error={status.error ? message(status.error) : undefined}
        refresh={() => { void status.refetch(); }} openTab={setTab} openReport={openReport} />
    </View>
    {tab === "generation" && <GenerationTab {...stage} roles={roles} providerCatalog={config.data?.providerCatalog}
      workspaces={config.data?.workspaces ?? []} pluginSettings={pluginSettings} openReport={openReport} />}
    {tab === "subscription" && <SubscriptionTab {...stage} roles={roles} />}
    {tab === "maintenance" && <MaintenanceTab {...stage} pluginSettings={pluginSettings} roleBusy={roles.blocked} />}
    <SyncRoleDialogs roles={roles} theme={theme} />
    {report && supportsReports(status.data?.coreVersion) &&
      <ReportModal key={report.id} host={host.id} id={report.id} sourceHost={report.host}
        currentHostname={status.data?.hostname} canRetry={cliReady && !lifecycleBusy} close={() => setReport(null)} theme={theme} />}
  </View>;
}
