import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { evolverConfigSaveRpc, evolverRollbackRpc, evolverSyncRpc, type EvolverConfig, type EvolverStatusResult } from "../../shared/contracts.ts";
import type { SyncModel } from "../../shared/sync-model.ts";
import { ActionRow, choice, Confirm, describeCron, formatTime, InputRow, MoreOptions, Result, SaveButton, SelectRow, useAction, type Theme } from "./common.tsx";
import { syncFeedback } from "../sync-navigation.ts";

export function RollbackDialog({ advanced, tags, host, theme, remotePush, projectId, onClose }: {
  advanced: boolean; tags: string[]; host: string; theme: Theme; remotePush: boolean; projectId?: string; onClose(): void;
}) {
  const rpc = useRpc(evolverRollbackRpc);
  const [tag, setTag] = useState("");
  const [manual, setManual] = useState(false);
  const [reason, setReason] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [settled, setSettled] = useState(false);
  const previewAction = useAction(rpc);
  const rollback = useAction(rpc, { host, success: (result) => result.summary, after: (result) => { if (result.rolledBackTo) setSettled(true); } });
  const preview = previewAction.data?.preview;
  const selected = tag.trim();
  const busy = previewAction.isPending || rollback.isPending;
  const detail = projectId ? "只应用到所选项目，并保留原快照。" : remotePush ? "会新增一条提交，应用后按现有权限推送。" : "会新增一条提交，只在本机应用。";
  const action = () => {
    if (settled) onClose();
    else if (!advanced) rollback.mutate({ operation: "revert", revertTag: selected, reason: reason.trim(), projectId });
    else if (!preview) previewAction.mutate({ operation: "preview", toTag: selected, projectId });
    else if (accepted) rollback.mutate({ operation: "restore", toTag: preview.target, projectId,
      expectedHead: preview.head, confirmation: preview.confirmation, reason: reason.trim() });
  };

  return <Confirm title={advanced ? "整体恢复到指定版本" : "撤销一次发布"}
    note={(advanced ? "恢复到指定版本的全部内容。这个版本之后的发布都会被撤销，包括其他主机的发布。"
      : "只撤销所选发布的改动，保留其后独立的发布。") + detail}
    danger={!settled && (!advanced || Boolean(preview))} theme={theme} busy={busy} onClose={onClose}
    confirmLabel={settled ? "关闭" : !advanced ? "确认撤销这一次" : preview ? "确认整体恢复" : "预览受影响发布"}
    disabled={!settled && (!selected || ((!advanced || preview) && !reason.trim()) || Boolean(preview && !accepted))} onConfirm={action}>
    {!preview && !settled && (tags.length > 0 && !manual ? <SelectRow label={advanced ? "恢复到" : "要撤销的发布"} value={selected}
      options={[{ label: "请选择版本", value: "" }, ...choice(tags), { value: "__manual__", label: "手动输入版本…" }]}
      theme={theme} disabled={busy} onValueChange={(value) => { if (value === "__manual__") { setManual(true); setTag(""); } else setTag(value); }} />
      : <InputRow label={advanced ? "目标版本" : "发布标签或版本"} onChangeText={setTag} disabled={busy} theme={theme} stacked />)}
    {preview && !settled && <>
      <SettingsRow label="恢复到" hint={preview.target} />
      <SettingsRow label="将撤销的发布" hint={preview.releases.length ? preview.releases.length + " 次发布" : "核心未发现目标之后的发布标签"} />
      {preview.releases.map(tag => <SettingsRow key={tag} label={tag} />)}
      <SettingsSwitch label="我已核对受影响的发布，确定要整体恢复" value={accepted} disabled={busy} onValueChange={setAccepted} />
    </>}
    {(!advanced || preview) && !settled && <InputRow label="原因" hint="必填，会记录在回滚历史中" onChangeText={setReason} disabled={busy} theme={theme} stacked />}
    {rollback.data?.summary && <Result label={rollback.data.summary} error={rollback.data.error} />}
    {rollback.data?.warnings?.map((warning, ix) => <SettingsRow key={ix} label="提示" hint={warning} />)}
    {previewAction.data?.error && <Result label="未取得发布预览" error={previewAction.data.error} />}
    {advanced && preview && !settled && rollback.data?.error && <ActionRow label="重新核对发布清单" actionLabel="重新预览" theme={theme}
      disabled={busy} onPress={() => { setAccepted(false); rollback.reset(); previewAction.mutate({ operation: "preview", toTag: selected, projectId }); }} />}
  </Confirm>;
}

export function useSubscriptionSync(host: string) {
  return useAction(useRpc(evolverSyncRpc), { host, success: (result) => syncFeedback(result).message });
}

export function SubscriptionSettings({ config, model, host, disabled, theme, sync }: {
  config: EvolverConfig; model: SyncModel; host: string; disabled: boolean; theme: Theme; sync: ReturnType<typeof useSubscriptionSync>;
}) {
  const [cron, setCron] = useState(config.schedule.syncCron);
  const [checkOnOpen, setCheckOnOpen] = useState(model.pull.checkOnOpen);
  const save = useAction(useRpc(evolverConfigSaveRpc), { host, success: "已保存订阅设置" });
  const busy = disabled || save.isPending || sync.isPending;
  const schedule = cron.trim() !== config.schedule.syncCron ? { syncCron: cron.trim() } : undefined;
  const startup = checkOnOpen !== model.pull.checkOnOpen ? { pull: { checkOnOpen } } : undefined;
  return <SettingsSection title="订阅设置"
    trailing={<SaveButton dirty={Boolean(schedule || startup)} disabled={busy || !cron.trim()} busy={save.isPending} theme={theme}
      onSave={() => save.mutate({ patch: { ...(schedule && { schedule }), ...(startup && { syncModel: startup }) } })} />}>
    <SettingsCard>
      <InputRow label="同步频率" initialValue={config.schedule.syncCron}
        hint={describeCron(cron) + " · " + config.schedule.timezone + " · 按五段式 Cron 填写，如 0 */6 * * * 表示每 6 小时。推送开启时，同一任务也会推送本机规则。"}
        onChangeText={setCron} disabled={busy} theme={theme} stacked />
      <SettingsSwitch label="打开软件时检查更新"
        hint={"启动受支持的工具时检查仓库更新，最多每 " + config.pack.syncTtlHours + " 小时一次。"}
        value={checkOnOpen} disabled={busy} onValueChange={setCheckOnOpen} />
      <ActionRow label="立即同步" actionLabel={sync.isPending ? "同步中…" : "同步"} disabled={busy}
        onPress={() => sync.mutate({})} theme={theme} />
      {save.data?.error && <Result label="订阅设置未保存" error={save.data.error} />}
      {sync.data?.error && <Result label="同步未完成" error={sync.data.error} />}
      {sync.data?.warnings.map((warning, i) => <SettingsRow key={i} label="提示" hint={warning} />)}
    </SettingsCard>
  </SettingsSection>;
}

export function RuleActions({ config, status, model, host, disabled, openCore, theme }: {
  config: EvolverConfig | null; status?: EvolverStatusResult; model?: SyncModel; host: string; disabled: boolean; openCore(): void; theme: Theme;
}) {
  const [dialog, setDialog] = useState<"revert" | "restore">();
  const source = config ? config.pack.remoteUrl && config.pack.remoteUrl + " · " + config.pack.branch : status?.remoteUrl;
  return <SettingsSection title="本机规则版本与回滚">
    <SettingsCard>
      <ActionRow label="当前来源" hint={source || "未配置规则仓库"}
        actionLabel="前往核心与维护" onPress={openCore} theme={theme} />
      <SettingsRow label="本机版本" hint={status?.packVersion ?? "尚未应用"} />
      <SettingsRow label="上次远端检查" hint={formatTime(status?.lastCheckedAt)} />
      <SettingsRow label="上次拉取" hint={formatTime(status?.lastPulledAt)} />
      <SettingsRow label="上次完整部署" hint={formatTime(status?.lastSyncedAt)} />
      {status?.publicationState && <SettingsRow label="发布状态" hint={status.publicationState === "tag-pending" ? "分支已确认，标签待补发"
        : status.publicationState === "deployment-pending" ? "本机部署尚未确认" : "已生效内容待推送"} />}
      {config && !model && <SettingsRow label="当前核心未声明支持新版规则同步" hint="升级后可在本页订阅和撤销发布。" />}
      {model && <>
        <ActionRow label="撤销一次发布" actionLabel="选择版本" disabled={disabled} onPress={() => setDialog("revert")} theme={theme} />
        <MoreOptions title="进阶回滚" summary="整体恢复到某个版本" theme={theme}>
          <ActionRow label="整体恢复" hint="先预览将被撤销的发布，核对后才能执行" actionLabel="选择版本"
            disabled={disabled} onPress={() => setDialog("restore")} theme={theme} />
        </MoreOptions>
      </>}
    </SettingsCard>
    {dialog && model && <RollbackDialog key={dialog} advanced={dialog === "restore"} tags={status?.rollbackTags ?? []}
      host={host} theme={theme} remotePush={model.push.enabled} onClose={() => setDialog(undefined)} />}
  </SettingsSection>;
}
