import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import {
  evolverDoctorRpc, evolverEvolveDryRunRpc, evolverEvolveRpc, evolverRollbackRpc, evolverSyncRpc,
  type EvolverStatusResult,
} from "../../shared/contracts.ts";
import { choice, Confirm, formatTime, JsonText, message, queryRoot, Result, useAction, type Theme } from "./common.tsx";

const scopes = [
  { value: "global", label: "全局" }, { value: "project", label: "单个项目" }, { value: "all", label: "全局与项目" },
] as const;

export function Overview({ host, status, theme, loading, error, refresh, openPlugin }: {
  host: string; status?: EvolverStatusResult; theme: Theme; loading: boolean; error?: string;
  refresh(): void; openPlugin(): void;
}) {
  const [mode, setMode] = useState<"daily" | "weekly">("daily");
  const [scopeOverride, setScope] = useState<"global" | "project" | "all">();
  const scope = scopeOverride ?? (status?.defaultScope === "project" || status?.defaultScope === "all" ? status.defaultScope : "global");
  const [projectDir, setProject] = useState("");
  const [dryRun, setDryRun] = useState(true);
  const [force, setForce] = useState(false);
  const [tag, setTag] = useState("");
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [inspectEvolution, setInspectEvolution] = useState(false);

  const sync = useAction(useRpc(evolverSyncRpc), { host });
  const preview = useAction(useRpc(evolverEvolveDryRunRpc));
  const doctor = useAction(useRpc(evolverDoctorRpc));
  const evolveRpc = useRpc(evolverEvolveRpc);
  const cache = useQueryClient();
  const cliReady = Boolean(status?.cliPath);
  const evolveKey = [...queryRoot(host), "evolution"];
  const evolution = useQuery({
    queryKey: evolveKey,
    queryFn: () => evolveRpc({ operation: "status" }),
    enabled: cliReady,
    refetchInterval: (query) => query.state.data?.pending ? 2_000 : false,
  });
  const evolve = useAction(evolveRpc, {
    after: (result) => {
      if (result.runId) cache.setQueryData(evolveKey, result);
      void evolution.refetch();
    },
  });
  const activeRun = evolution.data;
  const completedRunId = activeRun?.pending === false ? activeRun.runId : undefined;
  useEffect(() => {
    if (!completedRunId) return;
    for (const section of ["status", "projects", "logs"]) {
      void cache.invalidateQueries({ queryKey: [...queryRoot(host), section] });
    }
  }, [cache, completedRunId, host]);
  const rollback = useAction(useRpc(evolverRollbackRpc), { host, after: (data) => { if (data.ok) setConfirm(false); } });

  const evolving = evolve.isPending || activeRun?.pending === true;
  const busy = sync.isPending || preview.isPending || doctor.isPending || evolving || rollback.isPending;
  const disabled = busy || !cliReady;
  const projects = (status?.projects ?? []).filter((item) => item.enabled);
  const selectedProject = projects.some((item) => item.rootPath === projectDir) ? projectDir : "";
  const tags = status?.rollbackTags ?? [];
  const selectedTag = tags.includes(tag) ? tag : "";
  const manualTag = tags.length ? selectedTag : tag.trim();
  const score = status?.latestScorecard;

  return <>
    <SettingsSection title="核心状态">
      <SettingsCard>
        <SettingsRow label={cliReady ? "已找到独立核心" : loading ? "正在查找独立核心…" : "未找到独立核心"}
          hint={status?.cliPath ?? "请在守护进程机器上初始化核心，或在插件设置中指定 CLI 路径。"}
          error={error ?? status?.error} />
        {!cliReady && <SettingsAction label="更改查找路径" actionLabel="打开插件设置" onPress={openPlugin} />}
        {cliReady && !status?.installed && <SettingsRow label="尚未初始化" hint="可在核心配置里订阅方法论包，保存本机核心配置。" />}
        <SettingsAction label="重新读取本机状态" actionLabel="刷新" onPress={refresh} disabled={loading} />
        <SettingsRow label="方法论版本" hint={status?.packVersion ?? "尚未同步"} />
        <SettingsRow label="订阅来源" hint={status?.remoteUrl ?? "尚未订阅"} />
        <SettingsRow label="默认进化范围" hint={scopes.find((item) => item.value === status?.defaultScope)?.label ?? "全局"} />
        <SettingsRow label="已注册项目" hint={String(status?.projectsCount ?? 0)} />
        <SettingsRow label="上次同步" hint={formatTime(status?.lastSyncedAt)} />
        <SettingsRow label="已部署目标" hint={status?.deployedTargets.join("、") || "暂无记录"} />
        <SettingsRow label="最新评分卡" hint={score ? score.date + " · " + score.totalIncidents + " 条失误 · " + (score.rollbackDecision.shouldRollback ? "建议回滚" : "无需回滚") : "暂无评分卡"} />
        <SettingsRow label="固化建议与运行记录" hint={(status?.hardenSuggestionsCount ?? 0) + " 条建议 · " + (status?.recentRunCount ?? 0) + " 次运行"} />
        {status?.recentRetros.map((retro) => <SettingsRow key={retro.date} label={"复盘 · " + retro.date} hint={retro.summary} />)}
      </SettingsCard>
    </SettingsSection>

    <SettingsSection title="快捷操作">
      <SettingsCard>
        <SettingsAction label="同步方法论到启用的目标" actionLabel={sync.isPending ? "同步中…" : "立即同步"} disabled={disabled} onPress={() => sync.mutate({})} />
        <SettingsAction label="绕过去重并重新部署" actionLabel="强制同步" disabled={disabled} onPress={() => sync.mutate({ force: true })} />
        <SettingsAction label="只预览会话和失误数，不写入数据" actionLabel={preview.isPending ? "正在预览…" : "预览采集"} disabled={disabled} onPress={() => preview.mutate({})} />
        <SettingsAction label="检查核心、订阅包、部署及定时任务" actionLabel={doctor.isPending ? "体检中…" : "运行体检 (Doctor)"} disabled={disabled} onPress={() => doctor.mutate({})} />
        {sync.data && <View>
          <Result label="同步结果" hint={sync.data.skipped ? "已跳过 · " + (sync.data.reason ?? "无需同步") : [sync.data.version, ...sync.data.syncedTargets].filter(Boolean).join(" · ")} error={sync.data.error} />
          {sync.data.warnings.map((warning, i) => <SettingsRow key={i} label="同步提示" hint={warning} />)}
          {sync.data.hostReport?.note && <SettingsRow label="在线宿主派发" hint={sync.data.hostReport.note} />}
          {sync.data.hostReport?.hosts.map((item, i) => <SettingsRow key={item.serverId ?? i} label={item.label} hint={item.detail ?? item.status} />)}
        </View>}
        {preview.data && <Result label="采集预览结果" hint={preview.data.ok ? preview.data.sessionsCollected + " 个会话 · " + preview.data.arcsStitched + " 个任务链 · " + preview.data.incidentsCreated + " 条失误" : undefined} error={preview.data.error} />}
        {doctor.data && <View>
          <Result label={doctor.data.ok ? doctor.data.reportOk ? "体检通过" : "体检发现问题" : "体检未完成"} error={doctor.data.error} />
          {doctor.data.checks.map((check, i) => <SettingsRow key={i} label={check.name} hint={check.detail}>
            <Text style={{ color: check.status === "fail" || check.status === "warn" ? theme.colors.statusWarning : theme.colors.foreground }}>{check.status}</Text>
          </SettingsRow>)}
        </View>}
      </SettingsCard>
    </SettingsSection>

    <SettingsSection title="手动进化">
      <SettingsCard>
        <SettingsSelect<typeof mode> label="运行模式" value={mode} options={[{ label: "日常", value: "daily" }, { label: "每周", value: "weekly" }]} onValueChange={setMode} disabled={busy} />
        <SettingsSelect<typeof scope> label="进化范围" value={scope} options={scopes} onValueChange={setScope} disabled={busy} />
        {scope !== "global" && <SettingsSelect label="目标项目" value={selectedProject} options={[
          { value: "", label: scope === "all" ? "所有已启用项目" : "选择已启用项目" },
          ...projects.map((item) => ({ value: item.rootPath, label: item.name })),
        ]} onValueChange={setProject} disabled={busy || !projects.length} />}
        <SettingsSwitch label="试运行" hint="不发布进化结果。模型执行仍可能耗时并产生费用。" value={dryRun} onValueChange={setDryRun} disabled={busy} />
        <SettingsSwitch label="强制运行" hint="绕过核心的部分跳过条件。" value={force} onValueChange={setForce} disabled={busy} />
        <SettingsAction label="由选定核心运行进化" hint="进化可能需要数分钟。" actionLabel={evolving ? "进化中…" : "开始进化"}
          disabled={disabled || (scope === "project" && !selectedProject)}
          onPress={() => evolve.mutate({ mode, scope, ...(scope !== "global" && selectedProject ? { projectDir: selectedProject } : {}), dryRun, force, background: true })} />
        {activeRun?.runId && <Result label={activeRun.pending ? "进化运行中" : "进化结果"} hint={activeRun.summary} error={activeRun.error} />}
        {evolution.error && <Result label="暂时无法查询进化状态" error={message(evolution.error)} />}
        {activeRun?.raw && <SettingsAction label="查看核心返回的结构化结果" actionLabel="查看结果" onPress={() => setInspectEvolution(true)} />}
      </SettingsCard>
    </SettingsSection>

    <SettingsSection title="全局版本回滚">
      <SettingsCard>
        {tags.length ? <SettingsSelect label="恢复标签" value={selectedTag} options={[{ label: "由核心选择上一稳定版本", value: "" }, ...choice(tags)]} onValueChange={setTag} disabled={busy} />
          : <SettingsInput label="恢复标签" initialValue={tag} hint="可留空，由核心选择上一稳定版本。" onChangeText={setTag} disabled={busy} />}
        <SettingsInput label="回滚原因" initialValue={reason} onChangeText={setReason} disabled={busy} />
        <SettingsAction label="恢复历史方法论并同步" actionLabel="回滚全局版本" disabled={disabled || !reason.trim()} onPress={() => setConfirm(true)} />
        {rollback.data && <Result label="全局回滚结果" hint={rollback.data.summary} error={rollback.data.error} />}
      </SettingsCard>
    </SettingsSection>
    {confirm && <Confirm title="确认回滚全局版本" note={"将恢复 " + (manualTag || "上一稳定版本") + " 的内容，并同步到启用目标。原因：" + reason.trim()}
      busy={rollback.isPending} onClose={() => setConfirm(false)} onConfirm={() => rollback.mutate({ toTag: manualTag || undefined, reason: reason.trim() })} />}
    {inspectEvolution && <Modal title="进化结果详情" open onOpenChange={setInspectEvolution}>
      <Modal.Content><JsonText value={activeRun?.raw} theme={theme} /></Modal.Content>
    </Modal>}
  </>;
}
