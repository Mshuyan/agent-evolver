import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  evolverCoreInstallRpc, evolverCoreUninstallRpc, evolverDoctorRpc, type EvolverCoreInstallResult, type EvolverStatusResult,
} from "../../shared/contracts.ts";
import { compareSemver, isOlderSemver, pluginVersion } from "../../shared/version.ts";
import { ActionButton, ButtonRow, checkStatusLabels, Confirm, Divided, InputRow, message, queryRoot, Result, useAction, type Theme } from "./common.tsx";

const affectedQueries = ["status", "config", "inspect", "projects", "scheduler", "logs", "reports"];
const lifecycleKey = (host: string) => [...queryRoot(host), "core-lifecycle"];

export type InstallMode = "setup" | "upgrade" | "reinstall";

export function useCoreLifecycleBusy(host: string) {
  return useIsMutating({ mutationKey: lifecycleKey(host) }) > 0;
}

export function useCoreLifecycleMutation<I, O>(host: string, action: (input: I) => Promise<O>) {
  const cache = useQueryClient();
  return useMutation({
    mutationKey: lifecycleKey(host),
    mutationFn: action,
    onSettled: () => Promise.all(affectedQueries.map((section) =>
      cache.invalidateQueries({ queryKey: [...queryRoot(host), section] }))),
  });
}

export function installModeFor(status?: EvolverStatusResult): InstallMode {
  if (!status?.cliPath) return "setup";
  return isOlderSemver(status.coreVersion, pluginVersion) ? "upgrade" : "reinstall";
}

const installTitles: Record<InstallMode, string> = { setup: "安装核心", upgrade: "升级核心", reinstall: "重新安装核心" };

function InstallDialog({ mode, evolverHome, busy, theme, onClose, onConfirm }: {
  mode: InstallMode; evolverHome?: string; busy: boolean; theme: Theme;
  onClose(): void; onConfirm(input: { packUrl?: string; installScheduler?: boolean }): void;
}) {
  const [packUrl, setPackUrl] = useState("");
  const [installScheduler, setInstallScheduler] = useState(true);
  return <Confirm
    title={installTitles[mode]}
    note={(mode === "setup" ? "安装到 " : "更新 ") + (evolverHome ?? "默认目录") + "。已有设置和数据会保留。"}
    confirmLabel={mode === "upgrade" ? "升级" : "安装"}
    theme={theme}
    busy={busy}
    onClose={onClose}
    onConfirm={() => onConfirm(mode === "setup" ? { packUrl: packUrl.trim() || undefined, installScheduler } : {})}>
    {mode === "setup" && <InputRow label="规则来源" hint="可选。留空使用内置默认规则，也可填 Git 仓库地址"
      initialValue="" onChangeText={setPackUrl} disabled={busy} theme={theme} stacked />}
    {mode === "setup" && <SettingsSwitch label="启用定时任务" hint="按计划自动进化和检查规则更新，之后可在「核心与维护」暂停"
      value={installScheduler} onValueChange={setInstallScheduler} disabled={busy} />}
  </Confirm>;
}

function InstallResult({ data, error, theme }: { data?: EvolverCoreInstallResult; error: unknown; theme: Theme }) {
  if (!data && !error) return null;
  const failed = data?.doctor?.checks.filter((check) => check.status === "fail" || check.status === "warn") ?? [];
  return <Divided theme={theme}>
    <Result
      label={data?.ok ? "安装完成" : "安装未完成"}
      hint={data?.ok ? "核心 " + (data.installedVersion ?? "?") + " · 规则 " + (data.packVersion ?? "?") +
        " · 部署到 " + data.syncedTargets.length + " 个工具" : undefined}
      error={data?.error ?? (error ? message(error) : null)} />
    {data?.warnings.map((warning, index) => <SettingsRow key={"warn-" + index} label="提示" hint={warning} />)}
    {failed.map((check, index) => <SettingsRow key={"check-" + index} label={checkStatusLabels[check.status] + " · " + check.name} hint={check.detail}
      error={check.status === "fail" ? "需要处理" : undefined} />)}
  </Divided>;
}

/** Install / upgrade entry used where the core is missing or outdated (overview). */
export function CoreInstallPrompt({ host, status, disabled, theme }: {
  host: string; status?: EvolverStatusResult; disabled?: boolean; theme: Theme;
}) {
  const [open, setOpen] = useState(false);
  const install = useCoreLifecycleMutation(host, useRpc(evolverCoreInstallRpc));
  const busy = useCoreLifecycleBusy(host);
  const mode = installModeFor(status);
  return <>
    <Divided theme={theme}>
      <ButtonRow>
        <ActionButton flex variant="primary" label={install.isPending ? "安装中…" : installTitles[mode]}
          disabled={disabled || busy} onPress={() => { install.reset(); setOpen(true); }} theme={theme} />
      </ButtonRow>
      {install.isPending && <SettingsRow label="正在安装并检查环境…" />}
      {(install.data || install.error) && <InstallResult data={install.data} error={install.error} theme={theme} />}
    </Divided>
    {open && <InstallDialog mode={mode} evolverHome={status?.evolverHome} busy={install.isPending} theme={theme}
      onClose={() => setOpen(false)} onConfirm={(input) => { install.mutate(input); setOpen(false); }} />}
  </>;
}

/** The core's whole lifecycle in one place: version, install/upgrade, health check, uninstall. */
export function CoreSection({ host, status, disabled, theme }: {
  host: string; status?: EvolverStatusResult; disabled?: boolean; theme: Theme;
}) {
  const [installOpen, setInstallOpen] = useState(false);
  const [uninstallOpen, setUninstallOpen] = useState(false);
  const [deleteConfig, setDeleteConfig] = useState(false);
  const [deleteData, setDeleteData] = useState(false);
  const install = useCoreLifecycleMutation(host, useRpc(evolverCoreInstallRpc));
  const uninstall = useCoreLifecycleMutation(host, useRpc(evolverCoreUninstallRpc));
  const doctor = useAction(useRpc(evolverDoctorRpc));
  const busy = useCoreLifecycleBusy(host);
  const installed = Boolean(status?.cliPath);
  const mode = installModeFor(status);
  const blocked = disabled || busy || !status?.ok || status.coreAutoUpgrade?.state === "running";
  const removed = uninstall.data;
  const newer = status?.coreVersion && compareSemver(status.coreVersion, pluginVersion) === 1;
  const custom = status?.coreAutoUpgrade?.reason === "unmanaged" || !status?.managedCorePath;
  const versionText = installed
    ? (status?.coreVersion ?? "未知") + (mode === "upgrade" ? (custom ? "，核心来自自定义路径，需要自行更新" : "，可升级到 " + pluginVersion)
      : newer ? "（比插件 " + pluginVersion + " 新）" : "")
    : "未安装";

  return <SettingsSection title="核心">
    <SettingsCard>
      <SettingsRow label="核心版本" hint={versionText} error={status?.error} />
      {installed && <SettingsRow label="位置" hint={status?.cliPath ?? undefined} />}
      <ButtonRow>
        <ActionButton flex variant={mode === "reinstall" ? "secondary" : "primary"}
          label={install.isPending ? "安装中…" : mode === "setup" ? "安装" : mode === "upgrade" ? "升级" : "重新安装"}
          disabled={blocked} onPress={() => { install.reset(); setInstallOpen(true); }} theme={theme} />
        {installed && <ActionButton flex label={doctor.isPending ? "检查中…" : "体检"}
          disabled={blocked || doctor.isPending} onPress={() => doctor.mutate({})} theme={theme} />}
        {installed && <ActionButton flex variant="danger" label={uninstall.isPending ? "卸载中…" : "卸载"}
          disabled={blocked} onPress={() => { uninstall.reset(); setDeleteConfig(false); setDeleteData(false); setUninstallOpen(true); }} theme={theme} />}
      </ButtonRow>

      {install.isPending && <SettingsRow label="正在安装并检查环境…" />}
      {(install.data || install.error) && <InstallResult data={install.data} error={install.error} theme={theme} />}

      {doctor.data && <Divided theme={theme}>
        <Result label={doctor.data.ok && doctor.data.reportOk ? "体检通过" : "发现问题"} error={doctor.data.error} />
        {doctor.data.checks.filter((check) => check.status !== "ok").map((check, i) =>
          <SettingsRow key={i} label={checkStatusLabels[check.status] + " · " + check.name} hint={check.detail}
            error={check.status === "fail" ? "需要处理" : undefined} />)}
      </Divided>}

      {uninstall.isPending && <SettingsRow label="正在卸载…" />}
      {(removed || uninstall.error) && <Result
        label={removed?.ok ? "已卸载" : "卸载未完成"}
        hint={removed?.ok ? (removed.configRemoved ? "设置已删除" : "设置已保留") + " · " + (removed.removedDataPaths.length ? "数据已删除" : "数据已保留") : undefined}
        error={removed?.error ?? (uninstall.error ? message(uninstall.error) : null)} />}
      {removed?.warnings.map((warning, index) => <SettingsRow key={index} label="提示" hint={warning} />)}
    </SettingsCard>

    {installOpen && <InstallDialog mode={mode} evolverHome={status?.evolverHome} busy={install.isPending} theme={theme}
      onClose={() => setInstallOpen(false)} onConfirm={(input) => { install.mutate(input); setInstallOpen(false); }} />}

    {uninstallOpen && <Confirm
      title="卸载核心"
      note="移除核心程序、命令行入口、已部署的规则和定时任务。Paseo 插件不受影响。"
      confirmLabel="卸载"
      danger
      theme={theme}
      busy={uninstall.isPending}
      onClose={() => setUninstallOpen(false)}
      onConfirm={() => { uninstall.mutate({ deleteConfig, deleteData }); setUninstallOpen(false); }}>
      <SettingsSwitch label="同时删除设置" hint="保留则重装后无需重新设置"
        value={deleteConfig} onValueChange={setDeleteConfig} disabled={uninstall.isPending} />
      <SettingsSwitch label="同时删除数据" hint="历史记录、快照和本地规则，删除后无法恢复"
        value={deleteData} onValueChange={setDeleteData} disabled={uninstall.isPending} />
    </Confirm>}
  </SettingsSection>;
}
