import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { evolverConfigSaveRpc, evolverPushCheckRpc, type EvolverConfig } from "../../shared/contracts.ts";
import { linkedSyncModel, privateRuleUrl, type SyncModel, type SyncSwitch } from "../../shared/sync-model.ts";
import { ActionRow, Confirm, describeCron, InputRow, Result, SaveButton, SelectRow, useAction, type Theme } from "./common.tsx";
import { RepositoryCredentials } from "./rule-credentials.tsx";

const shortHead = (head: string | null) => head?.slice(0, 12);
const sourceNotice = (status: string) => status === "waiting-for-initialization" ? "仓库为空，正在等待初始化" : "已切换并应用规则来源";

function RuleSourceForm({ config, host, disabled, theme }: { config: EvolverConfig; host: string; disabled: boolean; theme: Theme }) {
  const current = config.pack.remoteUrl ?? "";
  const [remoteUrl, setRemoteUrl] = useState(current);
  const [branch, setBranch] = useState(config.pack.branch);
  const save = useAction(useRpc(evolverConfigSaveRpc), { host });
  const source = { remoteUrl: remoteUrl.trim() || null, branch: branch.trim() };
  const busy = disabled || save.isPending;
  const preview = save.data?.preview?.status === "preview" ? save.data.preview : null;
  const dirty = (source.remoteUrl ?? "") !== current || source.branch !== config.pack.branch;
  const addressError = source.remoteUrl && privateRuleUrl(source.remoteUrl) ? "不要在仓库地址里填写凭据或查询参数"
    : !source.remoteUrl && config.syncModel?.pull.enabled ? "拉取开启时必须保留仓库地址" : null;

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

function RuleSwitches({ config, initial, host, disabled, theme }: {
  config: EvolverConfig; initial: SyncModel; host: string; disabled: boolean; theme: Theme;
}) {
  const [model, setModel] = useState(initial);
  const [cron, setCron] = useState(config.schedule.syncCron);
  const [choice, setChoice] = useState<"" | "keep" | "overwrite">("");
  const [note, setNote] = useState<string>();
  const save = useAction(useRpc(evolverConfigSaveRpc), { host });
  const check = useAction(useRpc(evolverPushCheckRpc));
  const preview = save.data?.preview?.status === "role-preview" ? save.data.preview : null;
  const busy = disabled || save.isPending || check.isPending;
  const schedule = cron.trim() !== config.schedule.syncCron ? { syncCron: cron.trim() } : undefined;
  const dirty = Boolean(schedule) || JSON.stringify(initial) !== JSON.stringify(model);
  const remote = Boolean(config.pack.remoteUrl);
  const patch = { syncModel: model, ...(schedule ? { schedule } : {}) };
  const change = (key: SyncSwitch, enabled: boolean) => {
    const next = linkedSyncModel(model, key, enabled);
    setNote(model.push.enabled && !next.push.enabled ? (key === "evolve" ? "关闭生成会同时关闭推送。" : "关闭拉取会同时关闭推送。")
      : !model.pull.enabled && next.pull.enabled && key === "push" ? "开启推送会同时开启拉取。" : undefined);
    setModel(next);
    save.reset();
  };
  return <SettingsSection title="同步角色"
    trailing={<SaveButton dirty={dirty} disabled={busy || !cron.trim() || model.pull.enabled && !remote} busy={save.isPending} theme={theme}
      onSave={() => { setChoice(""); save.mutate({ patch }); }} />}>
    <SettingsCard>
      <SettingsSwitch label="生成" hint="允许扫描本机新会话并生成规则。关掉不会删除历史。" value={model.evolve.enabled}
        disabled={busy} onValueChange={(enabled) => change("evolve", enabled)} />
      <SettingsSwitch label="拉取" hint={remote ? "从已配置的仓库拉取规则，通过校验后在本机应用" : "请先在上方保存仓库地址"}
        value={model.pull.enabled} disabled={busy || !remote && !model.pull.enabled} onValueChange={(enabled) => change("pull", enabled)} />
      <SettingsSwitch label="推送" hint={!model.evolve.enabled ? "需要先开启生成" : !remote ? "需要先配置仓库" : "同时开启拉取，只推送已在本机生效的规则。保存时 Core 验证权限。"}
        value={model.push.enabled} disabled={busy || !model.push.enabled && (!model.evolve.enabled || !remote)} onValueChange={(enabled) => change("push", enabled)} />
      {note && <SettingsRow label={note} />}
      <InputRow label="定时拉取频率" initialValue={config.schedule.syncCron}
        hint={describeCron(cron) + " · " + config.schedule.timezone + " · 按五段式 Cron 填写，如 0 */6 * * * 表示每 6 小时"}
        onChangeText={setCron} disabled={busy} theme={theme} stacked />
      <SettingsSwitch label="打开软件时检查" hint={"启动受支持的工具时检查仓库更新，最多每 " + config.pack.syncTtlHours + " 小时一次。拉取关闭时不执行。"}
        value={model.pull.checkOnOpen} disabled={busy} onValueChange={(checkOnOpen) => setModel({ ...model, pull: { ...model.pull, checkOnOpen } })} />
      {remote && <ActionRow label="推送权限" actionLabel={check.isPending ? "检测中…" : "测试权限"}
        hint="只做 Git 推送试跑，不更新远端。检测不代表服务端一定接受正式推送。"
        disabled={busy} theme={theme} onPress={() => check.mutate({})} />}
      {check.data && <Result label={check.data.ok ? "推送检测通过" : "推送检测未通过"}
        hint={check.data.result?.guidance ?? check.data.result?.detail} error={check.data.error} />}
      {save.data?.error && <Result label="同步设置未保存" error={save.data.error} />}
    </SettingsCard>
    {preview && <Confirm title="转为仅拉取" note="核心发现这台主机生成过规则。请选择如何处理本机内容。" theme={theme}
      busy={save.isPending} disabled={disabled || !choice} danger={choice === "overwrite"}
      confirmLabel={choice === "overwrite" ? "确认备份并覆盖" : "确认保留并合并"}
      onClose={() => { setChoice(""); save.reset(); }}
      onConfirm={() => { if (choice) save.mutate({ patch, roleChoice: choice, confirmation: preview.confirmation }); }}>
      <SettingsRow label="本机生成内容" hint={preview.localGeneration.commits + " 个提交 · " + preview.localGeneration.reviews + " 个待审核" +
        (preview.localGeneration.worktree ? " · 有工作树改动" : "") + (preview.localGeneration.pendingPublication ? " · 有待同步内容" : "")} />
      <SettingsRow label="远端提交" hint={shortHead(preview.incoming) ?? "未取得有效提交，不能覆盖"} />
      <SelectRow<"" | "keep" | "overwrite"> label="处理方式" value={choice} theme={theme} disabled={save.isPending}
        options={[{ value: "", label: "请选择" }, ...preview.choices.map(value => ({ value,
          label: value === "keep" ? "保留本机内容，之后继续合并更新" : "先验证本机备份，再覆盖为预览的远端内容" }))]}
        onValueChange={setChoice} />
    </Confirm>}
  </SettingsSection>;
}

export function RuleSettingsSection({ config, v2, host, disabled, theme }: {
  config: EvolverConfig; v2: boolean; host: string; disabled: boolean; theme: Theme;
}) {
  if (!v2 || !config.syncModel) return <SettingsSection title="规则仓库"><SettingsCard>
    <SettingsRow label="当前核心不支持新版规则同步设置" hint="先升级核心，本页不会用旧版方式写入仓库或同步设置。" />
    <SettingsRow label="当前来源" hint={config.pack.remoteUrl ?? "未配置规则仓库"} />
  </SettingsCard></SettingsSection>;
  return <>
    <RuleSourceForm key={JSON.stringify([config.pack.remoteUrl, config.pack.branch])} config={config} host={host} disabled={disabled} theme={theme} />
    <RepositoryCredentials key={JSON.stringify([config.pack.remoteUrl, config.pack.branch, config.pack.credentials])}
      config={config} host={host} disabled={disabled} theme={theme} />
    <RuleSwitches key={JSON.stringify([config.syncModel, config.schedule.syncCron, config.pack.remoteUrl])}
      config={config} initial={config.syncModel} host={host} disabled={disabled} theme={theme} />
  </>;
}
