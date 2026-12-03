import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { evolverSettings, type EvolverSettingsValues } from "../../shared/settings.ts";
import { evolverCoreUninstallRpc, type EvolverCoreUninstallInput, type EvolverStatusResult } from "../../shared/contracts.ts";
import { Confirm, message, queryRoot, Result } from "./common.tsx";
import { CoreInstallControls, useCoreLifecycleBusy, useCoreLifecycleMutation } from "./core-lifecycle.tsx";
import { pluginVersion } from "../../shared/version.ts";

function Paths({ values, disabled, save }: {
  values: EvolverSettingsValues; disabled: boolean; save(patch: Partial<EvolverSettingsValues>): void;
}) {
  const [cliPath, setCliPath] = useState(values.cliPath);
  const [evolverHome, setHome] = useState(values.evolverHome);
  return <>
    <SettingsInput label="CLI 路径" hint="留空自动查找。路径以守护进程所在机器为准。" initialValue={values.cliPath} onChangeText={setCliPath} disabled={disabled} />
    <SettingsInput label="数据目录" hint="留空使用独立核心默认目录。" initialValue={values.evolverHome} onChangeText={setHome} disabled={disabled} />
    <SettingsAction label="应用路径设置" actionLabel="保存路径" disabled={disabled || (cliPath.trim() === values.cliPath && evolverHome.trim() === values.evolverHome)} onPress={() => save({ cliPath: cliPath.trim(), evolverHome: evolverHome.trim() })} />
  </>;
}

export function PluginSettings({ host, status }: { host: string; status?: EvolverStatusResult }) {
  const settings = useSettings(evolverSettings);
  const toast = useToast();
  const cache = useQueryClient();
  const lifecycleBusy = useCoreLifecycleBusy(host);
  useEffect(() => {
    if (settings.saveError) toast.error(settings.saveError);
  }, [settings.saveError, toast]);
  if (settings.status !== "ready") {
    return <SettingsSection title="插件设置">
      <SettingsCard>
        {settings.saveError && <SettingsRow label="保存失败" error={settings.saveError} />}
        <SettingsRow label={settings.status === "loading" ? "正在读取插件设置…" : "无法读取插件设置"} />
        <SettingsAction label="重新读取设置" actionLabel="重试" onPress={() => { void settings.reload(); }} />
        {settings.status === "invalid" && <SettingsAction label="替换无法解析的设置文档" actionLabel="恢复默认" onPress={() => { void settings.reset(); }} />}
      </SettingsCard>
    </SettingsSection>;
  }
  const { values, revision, saving } = settings;
  const save = (patch: Partial<EvolverSettingsValues>) => {
    void settings.save({ ...values, ...patch }, revision).then((ok) => {
      // A failed save publishes its error through useSettings on the next render.
      if (ok === false) return;
      toast.show("插件设置已保存", { variant: "success" });
      void cache.invalidateQueries({ queryKey: queryRoot(host) });
    }).catch((error: unknown) => toast.error(message(error)));
  };
  return <>
    <SettingsSection title="插件设置">
    <SettingsCard>
      {settings.saveError && <SettingsRow label="保存失败" error={settings.saveError} />}
      <SettingsSwitch label="注入智能体工具" hint="为符合条件的会话提供失误登记、方法论检索和同步工具。" value={values.injectTools} onValueChange={(injectTools) => save({ injectTools })} disabled={saving} />
      <SettingsSwitch label="同步后通知在线宿主执行同步" hint="只派发给已连接的在线宿主，离线不阻塞本机同步。" value={values.pushOnlineHosts} onValueChange={(pushOnlineHosts) => save({ pushOnlineHosts })} disabled={saving} />
      <Paths key={JSON.stringify([values.cliPath, values.evolverHome])} values={values} disabled={saving || lifecycleBusy} save={save} />
      <SettingsRow label="实际 CLI 路径" hint={status?.cliPath ?? "未解析"} />
      <SettingsRow label="插件版本" hint={pluginVersion} />
    </SettingsCard>
    </SettingsSection>
    <CoreLifecycleSettings key={JSON.stringify([values.cliPath, values.evolverHome])} host={host} status={status} saving={saving} />
  </>;
}

function CoreLifecycleSettings({ host, status, saving }: { host: string; status?: EvolverStatusResult; saving: boolean }) {
  const [deleteConfig, setDeleteConfig] = useState(false);
  const [deleteData, setDeleteData] = useState(false);
  const [uninstallInput, setUninstallInput] = useState<EvolverCoreUninstallInput | null>(null);
  const uninstall = useCoreLifecycleMutation(host, useRpc(evolverCoreUninstallRpc));
  const busy = useCoreLifecycleBusy(host);
  const blocked = saving || busy || !status?.ok;
  const result = uninstall.data;

  return <SettingsSection title="核心安装与卸载">
    <SettingsCard>
      <SettingsRow label="核心版本" hint={status?.coreVersion ?? "未知"} />
      <SettingsRow label="托管核心路径" hint={status?.managedCorePath ?? "未找到托管核心"} />
      <CoreInstallControls host={host} mode="settings" disabled={blocked} evolverHome={status?.evolverHome} />
    </SettingsCard>
    <SettingsCard>
      <SettingsSwitch label="卸载时删除核心配置（config.json）" value={deleteConfig} onValueChange={setDeleteConfig} disabled={blocked} />
      <SettingsSwitch label="卸载时删除产生的数据与默认方法论包（private/ 与 pack/）" value={deleteData}
        onValueChange={setDeleteData} disabled={blocked} />
      <SettingsAction label="默认保留配置和数据，不移除 Paseo 插件" actionLabel={uninstall.isPending ? "卸载中…" : "卸载独立核心"}
        disabled={blocked} onPress={() => { uninstall.reset(); setUninstallInput({ deleteConfig, deleteData }); }} />
      {uninstallInput && <Confirm title="确认卸载独立核心"
        note={"将在所选守护进程卸载" + (status?.evolverHome ? "（" + status.evolverHome + "）" : "") +
          "。移除托管核心、启动器，以及可识别的托管部署、会话钩子和系统定时任务。" +
          (uninstallInput.deleteConfig ? "删除 config.json。" : "保留 config.json。") +
          (uninstallInput.deleteData ? "删除 private/ 和默认 pack/。" : "保留 private/ 和默认 pack/。") +
          "保留用户自建文件、外部自定义方法论包及 Paseo 插件。"}
        busy={uninstall.isPending} disabled={blocked} onClose={() => setUninstallInput(null)}
        onConfirm={() => {
          uninstall.mutate(uninstallInput, { onSuccess: (data) => {
            if (data.ok) { setDeleteConfig(false); setDeleteData(false); }
          } });
          setUninstallInput(null);
        }} />}
      {(result || uninstall.error) && <Result label={result?.ok ? "核心卸载已完成" : "未确认核心卸载完成"}
        hint={result ? (result.coreRemoved ? "已移除托管核心" : "未移除托管核心") + " · " +
          (result.configRemoved ? "已删除配置" : "未删除配置") : undefined}
        error={result?.error ?? (uninstall.error ? message(uninstall.error) : null)} />}
      {result?.removedShims.map((file) => <SettingsRow key={file} label="已移除启动器" hint={file} />)}
      {result?.removedDataPaths.map((file) => <SettingsRow key={file} label="已删除数据" hint={file} />)}
      {result?.preservedPaths.map((file) => <SettingsRow key={file} label="已保留" hint={file} />)}
      {result?.warnings.map((warning, index) => <SettingsRow key={index} label="卸载提示" hint={warning} />)}
    </SettingsCard>
  </SettingsSection>;
}
