import { useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { evolverSettings, type EvolverSettingsValues } from "../../shared/settings.ts";
import type { EvolverConfig, EvolverStatusResult, ProviderCatalog, WorkspaceChoice } from "../../shared/contracts.ts";
import { ActionRow, InputRow, message, MoreOptions, NeedsCore, queryRoot, SaveButton, type Theme } from "./common.tsx";
import { CoreSection, useCoreLifecycleBusy } from "./core-lifecycle.tsx";
import { CollectSection, ConfigUnavailable, DeploySection, ModelSection, PublishSection } from "./core-settings.tsx";
import { RuleSettingsSection } from "./rule-settings.tsx";
import { RuleActions, SubscriptionSettings, useSubscriptionSync } from "./rule-actions.tsx";
import { SyncRoleControl, type useSyncRoles } from "./sync-roles.tsx";
import { Projects } from "./projects.tsx";
import { EvolveScheduleSection, RecentRuns, SchedulerSection } from "./schedule-logs.tsx";
import { ReportsSection } from "./reports.tsx";

const evolveRunCommands = ["evolve", "collect", "eval", "review", "project"] as const;
const applyRunCommands = ["sync", "subscribe", "rollback"] as const;
const maintenanceRunCommands = ["scheduler"] as const;

export function useEvolverPluginSettings(host: string) {
  const settings = useSettings(evolverSettings);
  const toast = useToast();
  const cache = useQueryClient();

  useEffect(() => {
    if (settings.saveError) toast.error(settings.saveError);
  }, [settings.saveError, toast]);

  const save = (patch: Partial<EvolverSettingsValues>) => {
    if (settings.status !== "ready") return;
    void settings.save({ ...settings.values, ...patch }, settings.revision).then((ok) => {
      // A failed save publishes its error through useSettings on the next render.
      if (ok === false) return;
      toast.show("已保存", { variant: "success" });
      void cache.invalidateQueries({ queryKey: queryRoot(host) });
    }).catch((error: unknown) => toast.error(message(error)));
  };

  return { settings, save };
}

type PluginSettingsState = ReturnType<
  typeof useEvolverPluginSettings
>;

type StageProps = {
  host: string;
  theme: Theme;
  status?: EvolverStatusResult;
  config: EvolverConfig | null;
  syncModelV2: boolean;
  configError: string | null;
  configLoading: boolean;
  refreshConfig(): void;
  openMaintenance(): void;
};

type Roles = ReturnType<typeof useSyncRoles>;

export function GenerationTab({ host, theme, status, config, syncModelV2, roles, providerCatalog, workspaces, configError, configLoading, refreshConfig, openMaintenance,
  pluginSettings: { settings, save }, openReport }:
  StageProps & { roles: Roles; providerCatalog?: ProviderCatalog; workspaces: WorkspaceChoice[]; pluginSettings: PluginSettingsState; openReport(id: string): void }) {
  const cliReady = Boolean(status?.cliPath);
  if (!cliReady) return <NeedsCore title="规则生成" onOpenMaintenance={openMaintenance} theme={theme} />;
  // Older cores don't report a generation switch. Keep their existing evolution settings available.
  const generationEnabled = roles.model?.evolve.enabled ?? Boolean(config);
  return <>
    {roles.model && <SyncRoleControl role="evolve" roles={roles} theme={theme}>
      {!generationEnabled && <SettingsRow label="生成已关闭，不会扫描会话或生成规则" />}
    </SyncRoleControl>}
    {!config && <ConfigUnavailable title="规则生成" loading={configLoading} error={configError} refresh={refreshConfig} theme={theme} />}
    {config && generationEnabled && <>
      <CollectSection config={config} host={host} theme={theme} />
      <ModelSection config={config} host={host} providerCatalog={providerCatalog ?? {}} theme={theme} />
      <EvolveScheduleSection host={host} cliReady={cliReady} theme={theme} />
      <PublishSection config={config} host={host} theme={theme} />
    </>}
    {/* Push permission is checked by 仓库访问 in 核心与维护 → 规则仓库, which tests push access while push is on. */}
    {roles.model?.evolve.enabled && <SyncRoleControl role="push" roles={roles} theme={theme} />}
    <Projects host={host} theme={theme} cliReady={cliReady} defaultScope={status?.defaultScope} workspaces={workspaces}
      syncModelV2={syncModelV2} generationDisabled={roles.model?.evolve.enabled === false} />
    <ReportsSection host={host} theme={theme} coreVersion={status?.coreVersion} policy={settings.status === "ready" ? settings.values.reportNotify : undefined}
      disabled={settings.status !== "ready" || settings.saving} save={(reportNotify) => save({ reportNotify })} open={openReport} />
    <RecentRuns host={host} cliReady={cliReady} commands={evolveRunCommands} theme={theme} />
  </>;
}

export function SubscriptionTab({ host, theme, status, config, roles, configError, configLoading, refreshConfig, openMaintenance }: StageProps & { roles: Roles }) {
  const cliReady = Boolean(status?.cliPath);
  const model = roles.model;
  const sync = useSubscriptionSync(host);
  if (!cliReady) return <NeedsCore title="订阅与应用" onOpenMaintenance={openMaintenance} theme={theme} />;
  return <>
    <SyncRoleControl role="pull" roles={roles} theme={theme} />
    {config && model?.pull.enabled && <SubscriptionSettings key={JSON.stringify([config.schedule.syncCron, model.pull.checkOnOpen])}
      config={config} model={model} host={host} disabled={!roles.repository || roles.blocked} theme={theme} sync={sync} />}
    <RuleActions config={config} status={status} model={model} host={host} disabled={roles.blocked || sync.isPending} theme={theme} />
    {config ? <DeploySection config={config} host={host} theme={theme} />
      : <ConfigUnavailable title="部署到工具" loading={configLoading} error={configError} refresh={refreshConfig} theme={theme} />}
    <RecentRuns host={host} cliReady={cliReady} commands={applyRunCommands} theme={theme} />
  </>;
}

/** 核心 with the plugin's path overrides: where the core is found and where its data lives. */
function CoreWithPaths({ host, status, coreDisabled, values, disabled, theme, save }: {
  host: string; status?: EvolverStatusResult; coreDisabled: boolean; values: EvolverSettingsValues; disabled: boolean; theme: Theme;
  save(patch: Partial<EvolverSettingsValues>): void;
}) {
  const [cliPath, setCliPath] = useState(values.cliPath);
  const [evolverHome, setHome] = useState(values.evolverHome);
  const custom = Boolean(values.cliPath || values.evolverHome);
  const dirty = cliPath.trim() !== values.cliPath || evolverHome.trim() !== values.evolverHome;
  return <CoreSection host={host} status={status} disabled={coreDisabled} theme={theme}
    trailing={<SaveButton dirty={dirty} busy={false} disabled={disabled} theme={theme}
      onSave={() => save({ cliPath: cliPath.trim(), evolverHome: evolverHome.trim() })} />}>
    <SettingsRow label="数据目录" hint={status?.evolverHome ?? "未知"} />
    <MoreOptions title="自定义路径" summary={custom ? "已自定义" : "自动查找"} defaultOpen={custom} theme={theme}>
      <InputRow label="核心命令路径" hint="留空自动查找" initialValue={values.cliPath} onChangeText={setCliPath} disabled={disabled} theme={theme} stacked />
      <InputRow label="数据目录" hint="留空使用默认目录" initialValue={values.evolverHome} onChangeText={setHome} disabled={disabled} theme={theme} stacked />
      {custom && <ActionRow label="恢复自动查找" actionLabel="恢复" disabled={disabled}
        onPress={() => save({ cliPath: "", evolverHome: "" })} theme={theme} />}
    </MoreOptions>
  </CoreSection>;
}

function SettingsUnavailable({ title, settings, theme }: {
  title: string; theme: Theme; settings: { status: string; saveError: string | null; reload(): unknown; reset(): unknown };
}) {
  return <SettingsSection title={title}>
    <SettingsCard>
      <SettingsRow label={settings.status === "loading" ? "读取中…" : "无法读取插件设置"} error={settings.saveError} />
      {settings.status !== "loading" && <ActionRow label="重新读取" actionLabel="重试" onPress={() => { void settings.reload(); }} theme={theme} />}
      {settings.status === "invalid" && <ActionRow label="设置文件已损坏" actionLabel="恢复默认" onPress={() => { void settings.reset(); }} theme={theme} />}
    </SettingsCard>
  </SettingsSection>;
}

export function MaintenanceTab({ host, theme, status, config, syncModelV2, configError, configLoading, refreshConfig, pluginSettings, roleBusy }:
  StageProps & { pluginSettings: PluginSettingsState; roleBusy: boolean }) {
  const lifecycleBusy = useCoreLifecycleBusy(host);
  const { settings, save } = pluginSettings;
  const ready = settings.status === "ready";
  const saving = ready ? settings.saving : false;

  return <>
    {ready ? <CoreWithPaths key={JSON.stringify([settings.values.cliPath, settings.values.evolverHome])} host={host} status={status}
      coreDisabled={saving} values={settings.values} disabled={saving || lifecycleBusy} theme={theme} save={save} />
      : <CoreSection host={host} status={status} disabled theme={theme} />}
    {status?.cliPath && (config ? <RuleSettingsSection config={config} v2={syncModelV2} host={host}
      disabled={!ready || saving || roleBusy} theme={theme} />
      : <ConfigUnavailable title="规则仓库" loading={configLoading} error={configError} refresh={refreshConfig} theme={theme} />)}
    {status?.cliPath && <SchedulerSection host={host} cliReady theme={theme}
      fallback={{ enabled: ready ? settings.values.fallbackScheduler : undefined, saving, save: (fallbackScheduler) => save({ fallbackScheduler }) }} />}
    {ready ? <SettingsSection title="对话 AI 工具">
      <SettingsCard>
        <SettingsSwitch label="让对话中的 AI 使用进化工具" hint="可登记失误、查规则、同步规则"
          value={settings.values.injectTools} onValueChange={(injectTools) => save({ injectTools })} disabled={saving} />
      </SettingsCard>
    </SettingsSection> : <SettingsUnavailable title="插件设置" settings={settings} theme={theme} />}
    <RecentRuns host={host} cliReady={Boolean(status?.cliPath)} commands={maintenanceRunCommands} theme={theme} />
  </>;
}
