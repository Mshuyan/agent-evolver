import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { evolverConfigSaveRpc, type EvolverConfig } from "../../shared/contracts.ts";
import { privateRuleUrl } from "../../shared/sync-model.ts";
import { Confirm, InputRow, Result, SaveButton, useAction, type Theme } from "./common.tsx";
import { RepositoryCredentials } from "./rule-credentials.tsx";

const shortHead = (head: string | null) => head?.slice(0, 12);
const sourceNotice = (status: string) => status === "waiting-for-initialization" ? "仓库为空，正在等待初始化" : "已切换并应用规则来源";
type RepositoryProps = { config: EvolverConfig; host: string; disabled: boolean; theme: Theme };

function RuleRepositoryForm({ config, host, disabled, theme }: RepositoryProps) {
  const current = config.pack.remoteUrl ?? "";
  const [remoteUrl, setRemoteUrl] = useState(current);
  const [branch, setBranch] = useState(config.pack.branch);
  const save = useAction(useRpc(evolverConfigSaveRpc), { host });
  const source = { remoteUrl: remoteUrl.trim() || null, branch: branch.trim() };
  const busy = disabled || save.isPending;
  const preview = save.data?.preview?.status === "preview" ? save.data.preview : null;
  const dirty = (source.remoteUrl ?? "") !== current || source.branch !== config.pack.branch;
  const addressError = source.remoteUrl && privateRuleUrl(source.remoteUrl) ? "不要在仓库地址里填写凭据或查询参数"
    : !source.remoteUrl && config.syncModel?.pull.enabled ? "订阅开启时必须保留仓库地址" : null;

  return <SettingsSection title="规则仓库"
    trailing={<SaveButton dirty={dirty} disabled={disabled || Boolean(addressError) || !source.branch} busy={save.isPending} theme={theme}
      onSave={() => save.mutate({ source })} />}>
    <SettingsCard>
      <InputRow label="仓库地址" hint="支持 HTTPS、SSH 或 Core 主机上的 Git 仓库目录，不在地址中填写访问令牌"
        initialValue={current} onChangeText={(value) => { save.reset(); setRemoteUrl(value); }} error={addressError} disabled={busy} theme={theme} stacked />
      <InputRow label="仓库分支" initialValue={config.pack.branch} onChangeText={(value) => { save.reset(); setBranch(value); }} disabled={busy} theme={theme} stacked />
      {!preview && save.data?.error && <Result label="仓库设置未保存" error={save.data.error} />}
      {save.data?.ok && save.data.sourceStatus && <SettingsRow label={sourceNotice(save.data.sourceStatus)} />}
      {!save.data?.ok && save.data?.recoveryId && <SettingsRow label="恢复记录" hint={save.data.recoveryId} />}
      {dirty && <SettingsRow label="保存地址和分支后，可为该仓库配置凭据和检测访问" />}
      <RepositoryCredentials key={JSON.stringify(config.pack.credentials)} config={config} host={host} disabled={busy || dirty} theme={theme} />
    </SettingsCard>
    {preview && <Confirm title="确认更换规则来源"
      note="核心会先备份本机规则，再合并并应用新来源。不会用远端整包覆盖本机规则，也不会在保存时推送。"
      confirmLabel="确认更换" theme={theme} busy={save.isPending} disabled={disabled}
      onClose={save.reset} onConfirm={() => save.mutate({ source, confirmation: preview.confirmation })}>
      <SettingsRow label="新来源" hint={(source.remoteUrl ?? "") + " · " + source.branch} />
      <SettingsRow label="本机版本提交" hint={shortHead(preview.local) ?? "有本地内容，但没有 Git 提交"} />
      <SettingsRow label="新来源提交" hint={shortHead(preview.incoming) ?? "新仓库为空，等待初始化"} />
    </Confirm>}
  </SettingsSection>;
}

export function RuleSettingsSection({ config, v2, host, disabled, theme }: RepositoryProps & { v2: boolean }) {
  if (!v2 || !config.syncModel) return <SettingsSection title="规则仓库"><SettingsCard>
    <SettingsRow label="当前核心不支持新版规则同步设置" hint="先升级核心，本页不会用旧版方式写入仓库或同步设置。" />
    <SettingsRow label="当前来源" hint={config.pack.remoteUrl ?? "未配置规则仓库"} />
  </SettingsCard></SettingsSection>;
  return <RuleRepositoryForm key={JSON.stringify([config.pack.remoteUrl, config.pack.branch])}
    config={config} host={host} disabled={disabled} theme={theme} />;
}
