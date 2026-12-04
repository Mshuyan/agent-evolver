import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  evolverCoreInstallRpc, evolverEvolveRpc, evolverInspectRpc, evolverReviewApplyRpc, evolverSyncRpc,
  type EvolverStatusResult, type PendingGlobalReview,
} from "../../shared/contracts.ts";
import { CoreInstallPrompt, useCoreLifecycleBusy, useCoreLifecycleMutation } from "./core-lifecycle.tsx";
import {
  ActionRow, SelectRow, ActionButton, ButtonRow, Confirm, formatTime, JsonText, message, MoreOptions, queryRoot, Result, useAction,
  type Theme, type TopTab,
} from "./common.tsx";
import { toolLabels } from "./core-settings.tsx";
import { MethodologyModal } from "./methodology-modal.tsx";
import { LatestReport } from "./reports.tsx";
import type { SyncModel } from "../../shared/sync-model.ts";
import { syncFeedback } from "../sync-navigation.ts";

const scopes = [
  { value: "global", label: "全局规则" }, { value: "project", label: "仅项目规则" }, { value: "all", label: "全局与项目" },
] as const;
type RunMode = "daily" | "weekly";
type RunScope = typeof scopes[number]["value"];

const reviewActions = {
  add: "新增", update: "更新", merge: "合并", demote: "下沉", deprecate: "弃用", promote: "转正",
};

const targetName = (target: string) => toolLabels[target as keyof typeof toolLabels] ?? target;

export function Overview({ host, active, status, theme, loading, error, refresh, openTab, openReport, syncModel }: {
  host: string; active: boolean; status?: EvolverStatusResult; theme: Theme; loading: boolean; error?: string;
  syncModel?: SyncModel;
  refresh(): void; openTab(tab: TopTab): void; openReport(id: string): void;
}) {
  const [mode, setMode] = useState<RunMode>("daily");
  const [scopeOverride, setScope] = useState<RunScope>();
  const scope = scopeOverride ?? (status?.defaultScope === "project" || status?.defaultScope === "all" ? status.defaultScope : "global");
  const [projectDir, setProject] = useState("");
  const [dryRun, setDryRun] = useState(false);
  const [force, setForce] = useState(false);
  const [evolveOpen, setEvolveOpen] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [showMethodology, setShowMethodology] = useState(false);
  const [selectedReview, selectReview] = useState<PendingGlobalReview | null>(null);

  const sync = useAction(useRpc(evolverSyncRpc), {
    host,
    success: (data) => syncFeedback(data).message,
  });
  const evolveRpc = useRpc(evolverEvolveRpc);
  const cache = useQueryClient();
  const cliReady = Boolean(status?.cliPath);
  const lifecycleBusy = useCoreLifecycleBusy(host);
  const retryUpgrade = useCoreLifecycleMutation(host, useRpc(evolverCoreInstallRpc));
  const upgrade = status?.coreAutoUpgrade;
  const inspectRpc = useRpc(evolverInspectRpc);
  const inspect = useQuery({
    queryKey: [...queryRoot(host), "inspect"],
    queryFn: () => inspectRpc({}),
    enabled: cliReady && active,
  });
  const approve = useAction(useRpc(evolverReviewApplyRpc), {
    host,
    success: (result) => result.summary || "已在本机生效",
    after: (result) => { if (result.ok) selectReview(null); },
  });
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
  const run = evolution.data;
  const completedRunId = run?.pending === false ? run.runId : undefined;
  useEffect(() => {
    if (!completedRunId) return;
    for (const section of ["status", "inspect", "projects", "logs", "reports"]) {
      void cache.invalidateQueries({ queryKey: [...queryRoot(host), section] });
    }
  }, [cache, completedRunId, host]);

  const evolving = evolve.isPending || run?.pending === true;
  const disabled = sync.isPending || evolving || approve.isPending || lifecycleBusy || !cliReady;
  const projects = (status?.projects ?? []).filter((item) => item.enabled);
  const selectedProject = projects.some((item) => item.rootPath === projectDir) ? projectDir : "";
  const score = status?.latestScorecard;
  const scopeLabel = scopes.find((item) => item.value === status?.defaultScope)?.label ?? "全局规则";
  const pendingReviews = inspect.data?.ok ? inspect.data.pendingReviews : [];
  const reviewCurrent = Boolean(selectedReview?.contentSha256 && pendingReviews.some((review) =>
    review.reviewArtifactPath === selectedReview.reviewArtifactPath && review.contentSha256 === selectedReview.contentSha256));
  useEffect(() => {
    if (selectedReview && !reviewCurrent) selectReview(null);
  }, [selectedReview, reviewCurrent]);
  const openMethodology = () => { setShowMethodology(true); if (!inspect.isFetching) void inspect.refetch(); };

  if (!cliReady) {
    return <SettingsSection title="开始使用">
      <SettingsCard>
        <SettingsRow label={loading ? "正在查找核心…" : "安装核心后即可使用"}
          hint="自带一套默认规则，装好就能用。" error={error ?? status?.error} />
        <CoreInstallPrompt host={host} status={status} disabled={!status?.ok} theme={theme} />
        <ActionRow label="已经装过？" hint="在「核心与维护」里指定安装路径" actionLabel="前往" onPress={() => openTab("maintenance")} theme={theme} />
      </SettingsCard>
    </SettingsSection>;
  }

  return <>
    <LatestReport title="最新进化报告" host={host} active={active} coreVersion={status?.coreVersion} theme={theme} open={openReport} />
    {pendingReviews.length > 0 && <SettingsSection title="待审批">
      {pendingReviews.map((review) => <SettingsCard key={review.reviewArtifactPath}>
        <SettingsRow label={"新版本 " + review.version} hint={review.date + " · " + review.summary} />
        {review.proposal.principleChanges.map((change, index) => <SettingsRow key={change.id + ":" + index}
          label={reviewActions[change.action] + " " + change.id + (change.title ? " · " + change.title : "")}
          hint={change.actionText || undefined} />)}
        {!review.contentSha256 && <SettingsRow label="缺少校验信息" hint="请用新版核心重新生成后再审批。" />}
        <ButtonRow fill={false}>
          <ActionButton variant="primary" label="批准在本机生效" theme={theme}
            disabled={disabled || inspect.isFetching || Boolean(inspect.error) || !review.contentSha256}
            onPress={() => { approve.reset(); selectReview(review); }} />
        </ButtonRow>
      </SettingsCard>)}
    </SettingsSection>}

    {(upgrade?.state === "running" || upgrade?.state === "failed") && <SettingsSection title="核心升级">
      <SettingsCard>
        {upgrade.state === "running" ? <SettingsRow label={"正在把核心升级到 " + upgrade.to} />
          : <ActionRow label="核心自动升级失败" error={upgrade.error} actionLabel="重试升级" theme={theme}
            disabled={lifecycleBusy} onPress={() => retryUpgrade.mutate({ retryAutoUpgrade: true })} />}
      </SettingsCard>
    </SettingsSection>}

    {!status?.installed && <SettingsSection title="还差一步">
      <SettingsCard>
        <ActionRow label="还没有获取规则" hint="可以到「核心与维护」配置规则仓库" actionLabel="去设置" onPress={() => openTab("maintenance")} theme={theme} />
      </SettingsCard>
    </SettingsSection>}

    <SettingsSection title="状态"
      trailing={<ActionButton size="sm" label={loading || inspect.isFetching ? "刷新中…" : "刷新"}
        disabled={loading || inspect.isFetching} onPress={() => { refresh(); void inspect.refetch(); }} theme={theme} />}>
      <SettingsCard>
        <SettingsRow label="规则版本" error={error ?? status?.error}
          hint={(status?.packVersion ?? "尚未获取") +
            (status?.principleCount || status?.skillCount ? " · " + status.principleCount + " 条原则 · " + status.skillCount + " 个技能" : "")} />
        <ActionRow label="来源" hint={status?.remoteUrl ?? "内置默认规则"} actionLabel="前往核心"
          theme={theme} onPress={() => openTab("maintenance")} />
        {syncModel && <SettingsRow label="本机规则状态" hint={[["生成", syncModel.evolve.enabled], ["推送", syncModel.push.enabled],
          ["订阅", syncModel.pull.enabled]].filter(([, enabled]) => enabled).map(([label]) => label).join(" · ") || "全关"} />}
        <SettingsRow label="上次远端检查" hint={formatTime(status?.lastCheckedAt)} />
        <SettingsRow label="上次拉取" hint={formatTime(status?.lastPulledAt)} />
        <SettingsRow label="上次完整部署" hint={formatTime(status?.lastSyncedAt) +
          (status?.deployedTargets.length ? " · " + status.deployedTargets.map(targetName).join("、") : "")} />
        <SettingsRow label="进化范围" hint={scopeLabel + (status?.projectsCount ? " · " + projects.length + "/" + status.projectsCount + " 个项目启用" : "")} />
        <SettingsRow label="最近评分" hint={score ? score.date + " · " + score.totalIncidents + " 个失误 · " +
          (score.rollbackDecision.shouldRollback ? "建议回滚" : "正常") : "暂无"} />
      </SettingsCard>
    </SettingsSection>

    <SettingsSection title="常用操作">
      <SettingsCard>
        <ButtonRow>
          <ActionButton flex variant="primary" label={evolving ? "进化中…" : "运行进化"} disabled={disabled || syncModel?.evolve.enabled === false}
            onPress={() => { setMode("daily"); setScope(undefined); setProject(""); setDryRun(false); setForce(false); setEvolveOpen(true); }} theme={theme} />
          <ActionButton flex label={sync.isPending ? "检查中…" : "检查更新"} disabled={disabled || syncModel?.pull.enabled !== true}
            onPress={() => sync.mutate({})} theme={theme} />
          <ActionButton flex label="查看规则" onPress={openMethodology} theme={theme} />
        </ButtonRow>
        {run?.runId && <Result label={run.pending ? "正在进化…" : run.ok ? "进化完成" : "进化未全部完成"} hint={run.summary} error={run.error} />}
        {run?.raw && !run.pending && <ActionRow label="进化详情" actionLabel="查看" onPress={() => setShowRaw(true)} theme={theme} />}
        {evolution.error && <Result label="无法读取进化状态" error={message(evolution.error)} />}
        {sync.data?.error && <Result label="更新失败" error={sync.data.error} />}
        {sync.data?.warnings.map((warning, i) => <SettingsRow key={i} label="提示" hint={warning} />)}
      </SettingsCard>
    </SettingsSection>


    {evolveOpen && <Confirm
      title="运行进化"
      note="分析近期会话并提炼规则，通常需要几分钟，可以关闭此页。"
      confirmLabel="开始"
      theme={theme}
      busy={evolve.isPending}
      disabled={disabled || (scope === "project" && !selectedProject)}
      onClose={() => setEvolveOpen(false)}
      onConfirm={() => {
        evolve.mutate({ mode, scope, ...(scope !== "global" && selectedProject ? { projectDir: selectedProject } : {}), dryRun, force, background: true });
        setEvolveOpen(false);
      }}>
      <SelectRow<RunMode> label="类型" value={mode} options={[{ label: "日常（近一天）", value: "daily" }, { label: "每周（近一周）", value: "weekly" }]}
        onValueChange={setMode} theme={theme} />
      <SelectRow<RunScope> label="范围" value={scope} options={scopes} onValueChange={setScope} theme={theme} />
      {scope !== "global" && <SelectRow label="项目" value={selectedProject} options={[
        { value: "", label: scope === "all" ? "全部启用的项目" : "请选择" },
        ...projects.map((item) => ({ value: item.rootPath, label: item.name })),
      ]} onValueChange={setProject} disabled={!projects.length} theme={theme} />}
      <SettingsSwitch label="只试运行" hint="只分析，不发布" value={dryRun} onValueChange={setDryRun} />
      <MoreOptions summary={force ? "跳过前置检查：开" : "跳过前置检查：关"} theme={theme}>
        <SettingsSwitch label="跳过前置检查" hint="证据不足时也强制运行" value={force} onValueChange={setForce} />
      </MoreOptions>
    </Confirm>}

    {selectedReview && <Confirm title="批准在本机生效"
      note={"应用 " + selectedReview.version + " 并部署到本机。只有推送开启时才会同步到规则仓库。"}
      confirmLabel="批准并应用"
      theme={theme}
      busy={approve.isPending}
      onClose={() => selectReview(null)}
      disabled={disabled || inspect.isFetching || Boolean(inspect.error) || !reviewCurrent}
      onConfirm={() => {
        if (!reviewCurrent || !selectedReview.contentSha256) return;
        approve.mutate({ reviewPath: selectedReview.reviewArtifactPath, expectedDigest: selectedReview.contentSha256 });
      }}>
      {(approve.data?.error || approve.error) && <Result label="发布失败" error={approve.data?.error ?? message(approve.error)} />}
    </Confirm>}

    {showRaw && <Modal title="进化详情" open onOpenChange={setShowRaw}>
      <Modal.Content><SettingsCard><JsonText value={run?.raw} theme={theme} /></SettingsCard></Modal.Content>
    </Modal>}
    {showMethodology && <MethodologyModal data={inspect.data} loading={inspect.isFetching}
      error={inspect.error ? message(inspect.error) : undefined} theme={theme}
      onClose={() => setShowMethodology(false)} refresh={() => { void inspect.refetch(); }} />}
  </>;
}
