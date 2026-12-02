import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { evolverLogsRpc, evolverSchedulerRpc, runCommands, runStatuses, runTriggers, type RunLogEntry, type Schedule } from "../../shared/contracts.ts";
import { choice, Confirm, formatTime, JsonText, message, queryRoot, Result, useAction, type Theme } from "./common.tsx";

const scheduleFields = [
  ["timezone", "时区", "例如 Asia/Shanghai"],
  ["syncCron", "同步频率", "例如 0 */6 * * *"],
  ["dailyEvolveCron", "日常进化频率", "例如 0 3 * * *"],
  ["weeklyEvolveCron", "每周进化频率", "例如 0 4 * * 0"],
] as const;

function ScheduleEditor({ initial, disabled, save }: { initial: Schedule; disabled: boolean; save(schedule: Schedule): void }) {
  const [draft, setDraft] = useState(initial);
  return <>
    {scheduleFields.map(([key, label, hint]) => <SettingsInput key={key} label={label} hint={hint} initialValue={initial[key]} disabled={disabled}
      onChangeText={(value) => setDraft((old) => ({ ...old, [key]: value }))} />)}
    <SettingsAction label="保存频率并安装或重载系统定时任务" actionLabel="保存并重载定时任务"
      disabled={disabled || Object.values(draft).some((item) => !item.trim())}
      onPress={() => save({
        timezone: draft.timezone.trim(), syncCron: draft.syncCron.trim(),
        dailyEvolveCron: draft.dailyEvolveCron.trim(), weeklyEvolveCron: draft.weeklyEvolveCron.trim(),
      })} />
  </>;
}

function SchedulerPanel({ host, cliReady }: { host: string; cliReady: boolean }) {
  const rpc = useRpc(evolverSchedulerRpc);
  const [confirm, setConfirm] = useState(false);
  const status = useQuery({
    queryKey: [...queryRoot(host), "scheduler"],
    queryFn: () => rpc({ action: "status" }),
    enabled: cliReady,
  });
  const mutation = useAction(rpc, { host, after: (data) => { if (data.ok) setConfirm(false); } });
  const health = status.data;
  const effective = health?.schedule ?? mutation.data?.schedule;
  const disabled = !cliReady || mutation.isPending;
  return <>
    <SettingsSection title="定时任务健康与控制">
      <SettingsCard>
        <SettingsRow label="系统调度器" hint={health?.ok ? health.backend : status.isFetching ? "正在检测…" : "未知"} />
        <SettingsRow label="健康状态" hint={health?.ok ? health.backend === "none" ? "未安装" : health.schedulerOk ? "正常" : "需要检查" : "未知"}
          error={health?.error ?? (status.error ? message(status.error) : null)} />
        {health?.details.map((detail, i) => <SettingsRow key={i} label="检测结果" hint={detail} />)}
        <SettingsAction label="重新检测系统调度器" actionLabel="刷新" onPress={() => { void status.refetch(); }} disabled={disabled || status.isFetching} />
        <SettingsAction label="停止定时触发，保留已保存配置" actionLabel="卸载/暂停定时任务" disabled={disabled} onPress={() => setConfirm(true)} />
        {mutation.isPending && <SettingsRow label="正在调整系统定时任务…" />}
        {mutation.data && <>
          <Result label={mutation.data.ok ? mutation.variables?.action === "uninstall"
            ? (mutation.data.backend === "none" ? "已卸载定时任务" : "仍检测到定时任务")
            : (mutation.data.schedulerOk ? "定时任务已重载" : "已安装，健康检查未通过") : "定时任务操作未完成"}
            error={mutation.data.error} />
          {mutation.data.warnings.map((warning, i) => <SettingsRow key={i} label="调度器提示" hint={warning} />)}
          {mutation.data.details.map((detail, i) => <SettingsRow key={i} label="检测结果" hint={detail} />)}
        </>}
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="定时配置">
      <SettingsCard>
        {effective
          ? <ScheduleEditor key={JSON.stringify(effective)} initial={effective} disabled={disabled} save={(schedule) => mutation.mutate({ action: "install", schedule })} />
          : <SettingsRow label={cliReady ? "等待核心返回当前定时配置" : "尚未找到独立核心"} />}
      </SettingsCard>
    </SettingsSection>
    {confirm && <Confirm title="确认卸载或暂停定时任务" note="移除系统里的进化定时任务。配置和历史会保留，可以随时重新安装。"
      busy={mutation.isPending} onClose={() => setConfirm(false)} onConfirm={() => mutation.mutate({ action: "uninstall" })} />}
  </>;
}

const statuses = { ok: "成功", warn: "警告", error: "失败", skipped: "跳过" } as const;
const duration = (ms: number) => ms >= 1000 ? (ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " 秒" : ms + " 毫秒";

function LogsPanel({ host, cliReady, theme }: { host: string; cliReady: boolean; theme: Theme }) {
  const rpc = useRpc(evolverLogsRpc);
  const [command, setCommand] = useState<RunLogEntry["command"] | "">("");
  const [status, setStatus] = useState<RunLogEntry["status"] | "">("");
  const [trigger, setTrigger] = useState<RunLogEntry["trigger"] | "">("");
  const [active, setActive] = useState<RunLogEntry | null>(null);
  const logs = useQuery({
    queryKey: [...queryRoot(host), "logs", command, status, trigger],
    queryFn: () => rpc({ limit: 50, command: command || undefined, status: status || undefined, trigger: trigger || undefined }),
    enabled: cliReady,
  });
  const colors = theme.colors;
  return <SettingsSection title="运行日志">
    <SettingsCard>
      <SettingsSelect<typeof command> label="命令" value={command} options={[{ label: "全部", value: "" }, ...choice(runCommands)]} onValueChange={setCommand} disabled={!cliReady} />
      <SettingsSelect<typeof status> label="状态" value={status} options={[{ label: "全部状态", value: "" }, ...runStatuses.map((value) => ({ label: statuses[value], value }))]} onValueChange={setStatus} disabled={!cliReady} />
      <SettingsSelect<typeof trigger> label="触发来源" value={trigger} options={[{ label: "全部来源", value: "" }, ...choice(runTriggers)]} onValueChange={setTrigger} disabled={!cliReady} />
      <SettingsAction label="从当前核心加载最新运行记录" actionLabel={logs.isFetching ? "读取中…" : "刷新"} onPress={() => { void logs.refetch(); }} disabled={!cliReady || logs.isFetching} />
      {!cliReady && <SettingsRow label="尚未找到独立核心" />}
      {(logs.data?.error || logs.error) && <SettingsRow label="未能读取运行日志" error={logs.data?.error ?? message(logs.error)} />}
      {logs.data?.ok && <SettingsRow label={logs.data.total === 0 ? "没有符合条件的记录" : "显示 " + logs.data.entries.length + " / " + logs.data.total + " 条"} />}
    </SettingsCard>
    {logs.data?.entries.map((entry) => {
      const accent = entry.status === "ok" ? colors.statusSuccess
        : entry.status === "warn" || entry.status === "error" ? colors.statusWarning : colors.foregroundMuted;
      return <Pressable key={entry.id} accessibilityRole="button" accessibilityLabel={"查看运行详情 " + entry.command + " " + entry.summary}
        onPress={() => setActive(entry)}
        style={({ pressed }) => ({ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 11, gap: 5, backgroundColor: pressed ? colors.surface1 : colors.surface0 })}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Text style={{ color: colors.foreground, fontWeight: "600" }}>{entry.command}{entry.action ? " · " + entry.action : ""}</Text>
          <Text style={{ color: accent, borderWidth: 1, borderColor: accent, borderRadius: 5, paddingHorizontal: 5, fontSize: 12 }}>{statuses[entry.status]}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{entry.trigger} · {duration(entry.durationMs)} · {formatTime(entry.startedAt)}</Text>
        </View>
        <Text style={{ color: colors.foreground }} numberOfLines={2}>{entry.summary}</Text>
      </Pressable>;
    })}
    {active && <Modal title="运行详情" open onOpenChange={(open) => { if (!open) setActive(null); }}>
      <Modal.Content>
        <SettingsCard>
          <SettingsRow label={active.command + (active.action ? " · " + active.action : "")} hint={statuses[active.status] + " · " + active.trigger + " · " + duration(active.durationMs)} />
          <SettingsRow label="开始和结束" hint={formatTime(active.startedAt) + " → " + formatTime(active.finishedAt)} />
          {active.scope && <SettingsRow label="进化范围" hint={active.scope} />}
          <SettingsRow label="版本变化" hint={(active.versionBefore ?? "—") + " → " + (active.versionAfter ?? "—")} />
          <SettingsRow label="脱敏摘要" />
          <Text selectable style={{ color: colors.foreground, padding: 12 }}>{active.summary}</Text>
          {active.error && <SettingsRow label="脱敏错误" error={active.error} />}
          {active.details && <><SettingsRow label="结构化详情" /><JsonText value={active.details} theme={theme} /></>}
        </SettingsCard>
      </Modal.Content>
    </Modal>}
  </SettingsSection>;
}

export function ScheduleLogs({ host, theme, cliReady }: { host: string; theme: Theme; cliReady: boolean }) {
  return <><SchedulerPanel host={host} cliReady={cliReady} /><LogsPanel host={host} theme={theme} cliReady={cliReady} /></>;
}
