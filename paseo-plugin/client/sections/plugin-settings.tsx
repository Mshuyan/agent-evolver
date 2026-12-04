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
import { RuleActions } from "./rule-actions.tsx";
import { Projects } from "./projects.tsx";
import { EvolveScheduleSection, RecentRuns, SchedulerSection } from "./schedule-logs.tsx";
import { ReportsSection } from "./reports.tsx";

const evolveRunCommands = ["evolve", "collect", "eval", "review", "project", "scheduler"] as const;
const applyRunCommands = ["sync", "subscribe", "rollback"] as const;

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

export function EvolveStageTab({ host, theme, status, config, syncModelV2, providerCatalog, workspaces, configError, configLoading, refreshConfig, openMaintenance,
  pluginSettings: { settings, save }, openReport }:
  StageProps & { providerCatalog?: ProviderCatalog; workspaces: WorkspaceChoice[]; pluginSettings: PluginSettingsState; openReport(id: string): void }) {
  const cliReady = Boolean(status?.cliPath);
  if (!cliReady) return <NeedsCore title="扫描与进化" onOpenMaintenance={openMaintenance} theme={theme} />;
  return <>
    {config ? <>
      <CollectSection config={config} host={host} theme={theme} />
      <ModelSection config={config} host={host} providerCatalog={providerCatalog ?? {}} theme={theme} />
      <PublishSection config={config} host={host} theme={theme} />
    </> : <ConfigUnavailable title="进化设置" loading={configLoading} error={configError} refresh={refreshConfig} theme={theme} />}
    <EvolveScheduleSection host={host} cliReady={cliReady} theme={theme} />
    <ReportsSection host={host} theme={theme} coreVersion={status?.coreVersion} policy={settings.status === "ready" ? settings.values.reportNotify : undefined}
      disabled={settings.status !== "ready" || settings.saving} save={(reportNotify) => save({ reportNotify })} open={openReport} />
    <Projects host={host} theme={theme} cliReady={cliReady} defaultScope={status?.defaultScope} workspaces={workspaces} syncModelV2={syncModelV2} />
    <RecentRuns host={host} cliReady={cliReady} commands={evolveRunCommands} theme={theme} />
  </>;
}

export function ApplyStageTab({ host, theme, status, config, syncModelV2, configError, configLoading, refreshConfig, openMaintenance }: StageProps) {
  const cliReady = Boolean(status?.cliPath);
  const lifecycleBusy = useCoreLifecycleBusy(host);
  if (!cliReady) return <NeedsCore title="获取与应用" onOpenMaintenance={openMaintenance} theme={theme} />;
  return <>
    {config ? <>
      <RuleActions config={config} status={status} v2={syncModelV2} host={host} disabled={lifecycleBusy} openCore={openMaintenance} theme={theme} />
      <DeploySection config={config} host={host} theme={theme} />
    </> : <ConfigUnavailable title="应用设置" loading={configLoading} error={configError} refresh={refreshConfig} theme={theme} />}
    <RecentRuns host={host} cliReady={cliReady} commands={applyRunCommands} theme={theme} />
  </>;
}

function PathsSection({ status, values, disabled, theme, save }: {
  status?: EvolverStatusResult; values: EvolverSettingsValues; disabled: boolean; theme: Theme;
  save(patch: Partial<EvolverSettingsValues>): void;
}) {
  const [cliPath, setCliPath] = useState(values.cliPath);
  const [evolverHome, setHome] = useState(values.evolverHome);
  const custom = Boolean(values.cliPath || values.evolverHome);
  const dirty = cliPath.trim() !== values.cliPath || evolverHome.trim() !== values.evolverHome;
  return <SettingsSection title="路径"
    trailing={<SaveButton dirty={dirty} busy={false} disabled={disabled} theme={theme}
      onSave={() => save({ cliPath: cliPath.trim(), evolverHome: evolverHome.trim() })} />}>
    <SettingsCard>
      <SettingsRow label="数据目录" hint={status?.evolverHome ?? "未知"} />
      <MoreOptions title="自定义路径" summary={custom ? "已自定义" : "自动查找"} defaultOpen={custom} theme={theme}>
        <InputRow label="核心命令路径" hint="留空自动查找" initialValue={values.cliPath} onChangeText={setCliPath} disabled={disabled} theme={theme} stacked />
        <InputRow label="数据目录" hint="留空使用默认目录" initialValue={values.evolverHome} onChangeText={setHome} disabled={disabled} theme={theme} stacked />
        {custom && <ActionRow label="恢复自动查找" actionLabel="恢复" disabled={disabled}
          onPress={() => save({ cliPath: "", evolverHome: "" })} theme={theme} />}
      </MoreOptions>
    </SettingsCard>
  </SettingsSection>;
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

export function MaintenanceTab({ host, theme, status, config, syncModelV2, configError, configLoading, refreshConfig, pluginSettings }:
  StageProps & { pluginSettings: PluginSettingsState }) {
  const lifecycleBusy = useCoreLifecycleBusy(host);
  const { settings, save } = pluginSettings;
  const ready = settings.status === "ready";
  const saving = ready ? settings.saving : false;

  return <>
    <CoreSection host={host} status={status} disabled={!ready || saving} theme={theme} />
    {status?.cliPath && (config ? <RuleSettingsSection config={config} v2={syncModelV2} host={host}
      disabled={!ready || saving || lifecycleBusy || status.coreAutoUpgrade?.state === "running"} theme={theme} />
      : <ConfigUnavailable title="规则仓库" loading={configLoading} error={configError} refresh={refreshConfig} theme={theme} />)}
    {status?.cliPath && <SchedulerSection host={host} cliReady theme={theme}
      fallback={{ enabled: ready ? settings.values.fallbackScheduler : undefined, saving, save: (fallbackScheduler) => save({ fallbackScheduler }) }} />}
    {ready ? <>
      <SettingsSection title="对话 AI 工具">
        <SettingsCard>
          <SettingsSwitch label="让对话中的 AI 使用进化工具" hint="可登记失误、查规则、检查更新"
            value={settings.values.injectTools} onValueChange={(injectTools) => save({ injectTools })} disabled={saving} />
        </SettingsCard>
      </SettingsSection>
      <PathsSection key={JSON.stringify([settings.values.cliPath, settings.values.evolverHome])} status={status}
        values={settings.values} disabled={saving || lifecycleBusy} theme={theme} save={save} />
    </> : <SettingsUnavailable title="插件设置" settings={settings} theme={theme} />}
  </>;
}
