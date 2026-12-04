import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import {
  evolverConfigSaveRpc, evolverLogsRpc, evolverSchedulerRpc, runStatuses, runTriggers, type RunLogEntry, type Schedule,
} from "../../shared/contracts.ts";
import { ActionRow, InputRow, SelectRow, ActionButton, Confirm, describeCron, formatTime, JsonText, message, queryRoot, Result, SaveButton, useAction, type Theme } from "./common.tsx";

const backendLabels = {
  systemd: "systemd",
  cron: "cron",
  launchd: "launchd",
  "windows-task": "Windows 任务计划",
  none: "未启用",
} as const;

const commandLabels: Record<RunLogEntry["command"], string> = {
  sync: "同步",
  collect: "采集",
  eval: "评估",
  evolve: "进化",
  rollback: "回滚",
  subscribe: "更换来源",
  scheduler: "定时任务",
  project: "项目",
  review: "审批",
};

// The same action name means different things per command, e.g. scheduler uninstall pauses tasks.
const actionLabels: Partial<Record<RunLogEntry["command"], Record<string, string>>> = {
  evolve: { daily: "日常", weekly: "每周" },
  scheduler: { install: "启用", uninstall: "暂停", "refresh-existing": "刷新已有任务" },
  project: { enable: "启用", disable: "停用", apply: "审批生效", rollback: "回滚", uninstall: "卸载" },
  review: { apply: "批准生效" },
  sync: { recovery: "恢复" },
};
const runTitle = (entry: RunLogEntry) => commandLabels[entry.command] +
  (entry.action ? " · " + (actionLabels[entry.command]?.[entry.action] ?? entry.action) : "");

const triggerLabels: Record<RunLogEntry["trigger"], string> = {
  scheduler: "定时",
  paseo: "Paseo",
  cli: "命令行",
  hook: "打开会话",
};

const statusLabels = { ok: "成功", warn: "警告", error: "失败", skipped: "跳过" } as const;
const scopeLabels = { global: "全局", project: "项目", all: "全局与项目" } as const;
const duration = (ms: number) => ms >= 1000 ? (ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " 秒" : ms + " 毫秒";

type ScheduleKey = keyof Schedule;
type ScheduleField = { key: ScheduleKey; label: string; hint(value: string): string };
type ScheduleDraft = Partial<Record<ScheduleKey, string>>;

/** Evolution and synchronization retain separate task groups with a shared timezone. */
const evolveFields: readonly ScheduleField[] = [
  { key: "dailyEvolveCron", label: "每日进化", hint: describeCron },
  { key: "weeklyEvolveCron", label: "每周进化", hint: describeCron },
];
const timezoneFields: readonly ScheduleField[] = [
  { key: "timezone", label: "时区", hint: () => "例如 Asia/Shanghai，自动进化和定时同步共用" },
];

const pick = (schedule: Schedule, fields: readonly ScheduleField[]): ScheduleDraft =>
  Object.fromEntries(fields.map((field) => [field.key, schedule[field.key]])) as ScheduleDraft;

function useScheduler(host: string, cliReady: boolean) {
  const rpc = useRpc(evolverSchedulerRpc);
  const status = useQuery({
    queryKey: [...queryRoot(host), "scheduler"],
    queryFn: () => rpc({ action: "status" }),
    enabled: cliReady,
  });
  const mutation = useAction(rpc, { host });
  return { status, mutation };
}

/**
 * Saving a definition never installs, re-enables or removes tasks.
 * Core refreshes existing v2 definitions while honoring each task's enabled state.
 */
function useScheduleDraft(initial: Schedule, fields: readonly ScheduleField[], host: string, cliReady: boolean) {
  const { status, mutation } = useScheduler(host, cliReady);
  const saveConfig = useAction(useRpc(evolverConfigSaveRpc), { host, success: "已保存定时时间" });
  const [draft, setDraft] = useState(() => pick(initial, fields));
  const health = status.data;
  const installed = Boolean(health?.ok && health.available !== false && health.backend !== "none");
  const trimmed = Object.fromEntries(fields.map((field) => [field.key, (draft[field.key] ?? "").trim()])) as ScheduleDraft;
  return {
    status, mutation, health, installed, draft, trimmed,
    busy: mutation.isPending || saveConfig.isPending,
    dirty: JSON.stringify(trimmed) !== JSON.stringify(pick(initial, fields)),
    valid: Object.values(trimmed).every(Boolean),
    error: mutation.data?.error ?? saveConfig.data?.error ?? null,
    edit: (key: ScheduleKey, value: string) => setDraft((old) => ({ ...old, [key]: value })),
    save: () => saveConfig.mutate({ patch: { schedule: trimmed } }),
  };
}

/** Waits for the scheduler status (which carries the saved times) before mounting the form. */
function WithSchedule({ title, host, cliReady, theme, children }: {
  title: string; host: string; cliReady: boolean; theme: Theme; children(schedule: Schedule): ReactNode;
}) {
  const { status } = useScheduler(host, cliReady);
  const schedule = status.data?.schedule;
  if (schedule) return <>{children(schedule)}</>;
  return <SettingsSection title={title}>
    <SettingsCard>
      <SettingsRow label={status.isFetching ? "读取中…" : "无法读取定时设置"}
        error={status.data?.error ?? (status.error ? message(status.error) : null)} />
      {!status.isFetching && <ActionRow label="重新读取" actionLabel="重试" onPress={() => { void status.refetch(); }} theme={theme} />}
    </SettingsCard>
  </SettingsSection>;
}

function TimesForm({ title, fields, initial, host, cliReady, theme }: {
  title: string; fields: readonly ScheduleField[]; initial: Schedule; host: string; cliReady: boolean; theme: Theme;
}) {
  const form = useScheduleDraft(initial, fields, host, cliReady);
  return <SettingsSection title={title}
    trailing={<SaveButton dirty={form.dirty} busy={form.busy} disabled={!form.valid} theme={theme} onSave={form.save} />}>
    <SettingsCard>
      {fields.map((field) => <InputRow key={field.key} label={field.label}
        hint={field.hint(form.draft[field.key] ?? "")} initialValue={initial[field.key]} disabled={form.busy}
        inputWidth={132} onChangeText={(value) => form.edit(field.key, value)} theme={theme} />)}
      {form.health?.available === false && <SettingsRow label="本机没有可用的定时后端"
        hint={form.health.fallbackScheduler?.active ? "以上时间由 Paseo 兜底调度使用" : "可在「核心与维护 → 系统定时服务」设置 Paseo 兜底调度"} />}
      {form.health?.ok && form.health.available !== false && !form.installed && <SettingsRow label="定时任务已暂停"
        hint="以上时间暂不生效，可在「核心与维护 → 系统定时服务」启用" />}
      {form.error && <Result label="操作未完成" error={form.error} />}
    </SettingsCard>
  </SettingsSection>;
}

function scheduleSection(title: string, fields: readonly ScheduleField[]) {
  return function ScheduleSection({ host, cliReady, theme }: { host: string; cliReady: boolean; theme: Theme }) {
    return <WithSchedule title={title} host={host} cliReady={cliReady} theme={theme}>
      {(schedule) => <TimesForm key={JSON.stringify(pick(schedule, fields))} title={title} fields={fields}
        initial={schedule} host={host} cliReady={cliReady} theme={theme} />}
    </WithSchedule>;
  };
}

export const EvolveScheduleSection = scheduleSection("自动进化时间", evolveFields);

const fallbackLabels = { sync: "同步", daily: "每日进化", weekly: "每周进化" };
type FallbackControls = { enabled?: boolean; saving: boolean; save(enabled: boolean): void };
function backendGuide(platform?: string): string {
  if (platform === "linux") return "可安装 cron，或启用 systemd 用户会话。若需注销后仍运行，请开启 linger。";
  if (platform === "darwin") return "确认已登录桌面用户会话，且 launchd 可访问。也可检查本机的 cron。";
  if (platform === "win32") return "在 Windows 中检查任务计划程序服务和当前账户权限。";
  return "可检查守护进程所在主机的系统调度工具和当前账户权限。";
}

function SchedulerForm({ initial, host, cliReady, theme, fallback }: {
  initial: Schedule; host: string; cliReady: boolean; theme: Theme; fallback: FallbackControls;
}) {
  const form = useScheduleDraft(initial, timezoneFields, host, cliReady);
  const [confirmPause, setConfirmPause] = useState(false);
  const { health, status, mutation, busy } = form;
  const unavailable = health?.ok && health.available === false;
  const fallbackState = health?.fallbackScheduler;
  const stateText = !health?.ok ? (status.isFetching ? "检测中…" : "未知")
    : unavailable ? "本机没有可用的定时后端"
    : health.backend === "none" ? "已暂停，自动进化和定时同步都不会运行"
    : backendLabels[health.backend] + (health.schedulerOk ? " · 运行正常" : " · 需要检查");

  return <SettingsSection title="系统定时服务"
    trailing={<SaveButton dirty={form.dirty} busy={busy} disabled={!form.valid} theme={theme} onSave={form.save} />}>
    <SettingsCard>
      <SettingsRow label="状态" hint={stateText} error={health?.error ?? (status.error ? message(status.error) : null)} />
      {timezoneFields.map((field) => <InputRow key={field.key} label={field.label}
        hint={field.hint(form.draft[field.key] ?? "")} initialValue={initial[field.key]} disabled={form.busy}
        inputWidth={148} onChangeText={(value) => form.edit(field.key, value)} theme={theme} />)}
      {unavailable ? <SettingsRow label="开启方式" hint={backendGuide(health?.platform)} error={health?.unavailableReason} /> : form.installed
        ? <ActionRow label="暂停全部定时任务" hint="移除系统定时任务，时间设置保留" actionLabel="暂停"
            disabled={busy} onPress={() => setConfirmPause(true)} theme={theme} />
        : <ActionRow label="启用定时任务" hint="按已保存的角色和时间运行"
            actionLabel={busy ? "启用中…" : "启用"} disabled={busy || form.dirty || !health?.ok}
            onPress={() => mutation.mutate({ action: "install" })} theme={theme} />}
      {(unavailable || fallback.enabled) && <SettingsSwitch label="Paseo 兜底调度"
        hint="仅在没有可用系统后端时运行。Paseo 离线期间错过的任务不会补跑。"
        value={fallback.enabled ?? false} disabled={fallback.enabled === undefined || fallback.saving}
        onValueChange={fallback.save} />}
      {fallbackState?.reason && <SettingsRow label="兜底状态" hint={fallbackState.reason} />}
      {fallbackState?.enabled && fallbackState.jobs.map(({ task, nextAt, last }) =>
        <SettingsRow key={task} label={fallbackLabels[task]}
          hint={["下次 " + (nextAt ? formatTime(nextAt) : "未安排"),
            last ? "上次 " + formatTime(last.at) + " · " + last.message : ""].filter(Boolean).join(" · ")} />)}
      {fallbackState?.enabled && <ActionRow label="兜底运行记录" actionLabel="刷新"
        theme={theme} disabled={status.isFetching} onPress={() => { void status.refetch(); }} />}
      {form.error && <Result label="操作未完成" error={form.error} />}
      {mutation.data?.warnings.map((warning, i) => <SettingsRow key={i} label="提示" hint={warning} />)}
      {health?.ok && !health.schedulerOk && health.details.map((detail, i) => <SettingsRow key={i} label="检测" hint={detail} />)}
    </SettingsCard>
    {confirmPause && <Confirm
      title="暂停全部定时任务"
      note="将移除系统里的自动进化和定时同步任务，时间设置和历史保留，之后可随时重新启用。"
      confirmLabel="暂停"
      danger
      theme={theme}
      busy={busy}
      onClose={() => setConfirmPause(false)}
      onConfirm={() => mutation.mutate({ action: "uninstall" }, { onSuccess: (data) => { if (data.ok) setConfirmPause(false); } })} />}
  </SettingsSection>;
}

/** 核心与维护：the shared on/off switch and timezone for every scheduled task. */
export function SchedulerSection({ host, cliReady, theme, fallback }: {
  host: string; cliReady: boolean; theme: Theme; fallback: FallbackControls;
}) {
  return <WithSchedule title="系统定时服务" host={host} cliReady={cliReady} theme={theme}>
    {(schedule) => <SchedulerForm key={schedule.timezone} initial={schedule} host={host} cliReady={cliReady} theme={theme} fallback={fallback} />}
  </WithSchedule>;
}

function useRuns(host: string, commands: readonly RunLogEntry["command"][], filters: {
  limit: number; command?: RunLogEntry["command"]; status?: RunLogEntry["status"]; trigger?: RunLogEntry["trigger"];
}, enabled: boolean) {
  const rpc = useRpc(evolverLogsRpc);
  return useQuery({
    queryKey: [...queryRoot(host), "logs", commands.join(","), filters.limit, filters.command ?? "", filters.status ?? "", filters.trigger ?? ""],
    queryFn: () => rpc({
      limit: filters.limit,
      command: filters.command ?? (commands.length === 1 ? commands[0] : undefined),
      commands: !filters.command && commands.length > 1 ? [...commands] : undefined,
      status: filters.status,
      trigger: filters.trigger,
    }),
    enabled,
  });
}

function RunRow({ entry, onOpen, theme }: { entry: RunLogEntry; onOpen(): void; theme: Theme }) {
  return <ActionRow
    label={runTitle(entry) + " · " + statusLabels[entry.status]}
    hint={formatTime(entry.startedAt) + " · " + triggerLabels[entry.trigger] + " · " + entry.summary}
    actionLabel="详情"
    onPress={onOpen} theme={theme} />;
}

function RunDetail({ entry, theme, onClose }: { entry: RunLogEntry; theme: Theme; onClose(): void }) {
  return <Modal title="运行详情" open onOpenChange={(open) => { if (!open) onClose(); }}>
    <Modal.Content>
      <SettingsCard>
        <SettingsRow label={runTitle(entry)}
          hint={statusLabels[entry.status] + " · " + triggerLabels[entry.trigger] + " · " + duration(entry.durationMs)} />
        <SettingsRow label="时间" hint={formatTime(entry.startedAt) + " → " + formatTime(entry.finishedAt)} />
        {entry.scope && <SettingsRow label="范围" hint={scopeLabels[entry.scope]} />}
        <SettingsRow label="版本" hint={(entry.versionBefore ?? "—") + " → " + (entry.versionAfter ?? "—")} />
        <SettingsRow label="摘要" hint={entry.summary} />
        {entry.error && <SettingsRow label="错误" error={entry.error} />}
      </SettingsCard>
      {entry.details && <SettingsCard><JsonText value={entry.details} theme={theme} /></SettingsCard>}
      {entry.runnerFailure && <SettingsCard><JsonText value={entry.runnerFailure} theme={theme} /></SettingsCard>}
    </Modal.Content>
  </Modal>;
}

type CommandFilter = RunLogEntry["command"] | "";
type StatusFilter = RunLogEntry["status"] | "";
type TriggerFilter = RunLogEntry["trigger"] | "";

function AllRuns({ host, commands, theme, onClose }: {
  host: string; commands: readonly RunLogEntry["command"][]; theme: Theme; onClose(): void;
}) {
  const [command, setCommand] = useState<CommandFilter>("");
  const [status, setStatus] = useState<StatusFilter>("");
  const [trigger, setTrigger] = useState<TriggerFilter>("");
  const [active, setActive] = useState<RunLogEntry | null>(null);
  const logs = useRuns(host, commands, {
    limit: 50, command: command || undefined, status: status || undefined, trigger: trigger || undefined,
  }, true);

  return <Modal title="运行记录" open onOpenChange={(open) => { if (!open) onClose(); }}>
    <Modal.Content>
      <SettingsCard>
        {commands.length > 1 && <SelectRow<CommandFilter> label="类型" value={command}
          options={[{ label: "全部", value: "" }, ...commands.map((value) => ({ label: commandLabels[value], value }))]}
          onValueChange={setCommand} theme={theme} />}
        <SelectRow<StatusFilter> label="结果" value={status}
          options={[{ label: "全部", value: "" }, ...runStatuses.map((value) => ({ label: statusLabels[value], value }))]}
          onValueChange={setStatus} theme={theme} />
        <SelectRow<TriggerFilter> label="触发方式" value={trigger}
          options={[{ label: "全部", value: "" }, ...runTriggers.map((value) => ({ label: triggerLabels[value], value }))]}
          onValueChange={setTrigger} theme={theme} />
      </SettingsCard>
      <SettingsCard>
        {logs.isFetching && <SettingsRow label="读取中…" />}
        {(logs.data?.error || logs.error) && <SettingsRow label="读取失败" error={logs.data?.error ?? message(logs.error)} />}
        {logs.data?.ok && logs.data.total === 0 && <SettingsRow label="没有符合条件的记录" />}
        {logs.data?.entries.map((entry) => <RunRow key={entry.id} entry={entry} onOpen={() => setActive(entry)} theme={theme} />)}
        {logs.data?.ok && logs.data.total > logs.data.entries.length &&
          <SettingsRow label={"仅显示最近 " + logs.data.entries.length + " 条，共 " + logs.data.total + " 条"} />}
      </SettingsCard>
      {active && <RunDetail entry={active} theme={theme} onClose={() => setActive(null)} />}
    </Modal.Content>
  </Modal>;
}

/** The last few runs of one stage, with the full filterable history one tap away. */
export function RecentRuns({ host, cliReady, commands, theme }: {
  host: string; cliReady: boolean; commands: readonly RunLogEntry["command"][]; theme: Theme;
}) {
  const [all, setAll] = useState(false);
  const [active, setActive] = useState<RunLogEntry | null>(null);
  const logs = useRuns(host, commands, { limit: 5 }, cliReady);
  if (!cliReady) return null;

  return <SettingsSection title="最近运行"
    trailing={<ActionButton size="sm" label="全部记录" onPress={() => setAll(true)} theme={theme} />}>
    <SettingsCard>
      {logs.isFetching && !logs.data && <SettingsRow label="读取中…" />}
      {(logs.data?.error || logs.error) && <SettingsRow label="读取失败" error={logs.data?.error ?? message(logs.error)} />}
      {logs.data?.ok && logs.data.total === 0 && <SettingsRow label="还没有运行记录" />}
      {logs.data?.entries.map((entry) => <RunRow key={entry.id} entry={entry} onOpen={() => setActive(entry)} theme={theme} />)}
    </SettingsCard>
    {active && <RunDetail entry={active} theme={theme} onClose={() => setActive(null)} />}
    {all && <AllRuns host={host} commands={commands} theme={theme} onClose={() => setAll(false)} />}
  </SettingsSection>;
}
