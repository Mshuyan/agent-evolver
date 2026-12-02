import { useSettings } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { evolverSettings, type EvolverSettingsValues } from "../../shared/settings.ts";
import type { EvolverStatusResult } from "../../shared/contracts.ts";
import { message, queryRoot } from "./common.tsx";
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
  return <SettingsSection title="插件设置">
    <SettingsCard>
      {settings.saveError && <SettingsRow label="保存失败" error={settings.saveError} />}
      <SettingsSwitch label="注入智能体工具" hint="为符合条件的会话提供失误登记、方法论检索和同步工具。" value={values.injectTools} onValueChange={(injectTools) => save({ injectTools })} disabled={saving} />
      <SettingsSwitch label="同步后通知在线宿主执行同步" hint="只派发给已连接的在线宿主，离线不阻塞本机同步。" value={values.pushOnlineHosts} onValueChange={(pushOnlineHosts) => save({ pushOnlineHosts })} disabled={saving} />
      <Paths key={JSON.stringify([values.cliPath, values.evolverHome])} values={values} disabled={saving} save={save} />
      <SettingsRow label="实际 CLI 路径" hint={status?.cliPath ?? "未解析"} />
      <SettingsRow label="插件版本" hint={pluginVersion} />
    </SettingsCard>
  </SettingsSection>;
}
