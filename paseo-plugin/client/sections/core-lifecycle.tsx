import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { evolverCoreInstallRpc, type EvolverCoreInstallInput } from "../../shared/contracts.ts";
import { Confirm, message, queryRoot, Result } from "./common.tsx";

const affectedQueries = ["status", "config", "inspect", "projects", "scheduler", "logs"];
const lifecycleKey = (host: string) => [...queryRoot(host), "core-lifecycle"];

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

const installLabels = {
  setup: "一键安装独立核心并验证",
  upgrade: "升级独立核心并验证",
  settings: "安装 / 升级独立核心并验证",
} as const;
const checkLabels = { ok: "通过", warn: "警告", fail: "失败", info: "信息" } as const;

export function CoreInstallControls({ host, mode, disabled, evolverHome, card }: {
  host: string; mode: keyof typeof installLabels | "none"; disabled?: boolean; evolverHome?: string; card?: boolean;
}) {
  const [packUrl, setPackUrl] = useState("");
  const [installScheduler, setInstallScheduler] = useState(true);
  const [confirmedInput, setConfirmedInput] = useState<EvolverCoreInstallInput | null>(null);
  const install = useCoreLifecycleMutation(host, useRpc(evolverCoreInstallRpc));
  const busy = useCoreLifecycleBusy(host);
  const blocked = disabled || busy;
  const data = install.data;
  if (mode === "none" && !data && !install.error && !install.isPending && !confirmedInput) return null;

  const controls = <>
    {mode === "setup" && <SettingsInput label="方法论包来源（留空使用内置默认包）"
      hint="可填所选守护进程能访问的 Git 仓库地址或本机目录。" initialValue={packUrl} onChangeText={setPackUrl} disabled={blocked} />}
    {mode !== "none" && <>
      <SettingsSwitch label="安装系统定时任务" hint="关闭后，本次安装不会注册系统任务，也不会移除已有任务。"
        value={installScheduler} onValueChange={setInstallScheduler} disabled={blocked} />
      <SettingsAction label="在所选守护进程安装核心并运行体检"
        actionLabel={install.isPending ? "安装与体检中…" : installLabels[mode]} disabled={blocked}
        onPress={() => {
          install.reset();
          setConfirmedInput({ packUrl: mode === "setup" ? packUrl.trim() || undefined : undefined, installScheduler });
        }} />
    </>}
    {confirmedInput && <Confirm title="确认安装并验证独立核心"
      note={"将在所选守护进程安装或升级核心" + (evolverHome ? "（" + evolverHome + "）" : "") +
        "。优先使用插件所在源码，缺少源码时从 github.com/Mshuyan/agent-evolver 下载并执行安装脚本。已有配置与数据保留。" +
        (confirmedInput.packUrl ? "将使用所填来源作为方法论包。" : "没有现有方法论包时使用内置默认包。") +
        (confirmedInput.installScheduler ? "本次会尝试安装系统定时任务。" : "本次不安装系统定时任务。")}
      disabled={blocked} onClose={() => setConfirmedInput(null)} onConfirm={() => {
        install.mutate(confirmedInput);
        setConfirmedInput(null);
      }} />}
    {install.isPending && mode === "none" && <SettingsRow label="正在安装并验证核心…" />}
    {(data || install.error) && <Result label={data?.ok ? "核心已安装并通过体检" : "未确认核心安装与体检成功"}
      hint={data ? "核心 " + (data.installedVersion ?? "未知") + " · 方法论 " + (data.packVersion ?? "未确认") +
        " · 同步目标 " + (data.syncedTargets.join("、") || "无") : undefined}
      error={data?.error ?? (install.error ? message(install.error) : null)} />}
    {data?.warnings.map((warning, index) => <SettingsRow key={index} label="安装提示" hint={warning} />)}
    {data?.doctor && <SettingsRow label={data.doctor.ok ? "体检通过" : "体检未通过"} />}
    {data?.doctor?.checks.map((check, index) => <SettingsRow key={index} label={checkLabels[check.status] + " · " + check.name}
      hint={check.detail} error={check.status === "fail" ? "请处理此检查项后重新验证" : undefined} />)}
  </>;
  return card ? <SettingsCard>{controls}</SettingsCard> : controls;
}
