import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text } from "react-native";
import { evolverConfigSaveRpc, evolverProjectRpc, projectDetailsSchema, projectListEntrySchema, type WorkspaceChoice } from "../../shared/contracts.ts";
import { choice, Confirm, JsonText, message, queryRoot, useAction, type Theme } from "./common.tsx";
import type { z } from "zod";

type Entry = z.infer<typeof projectListEntrySchema>;
type ReviewSelection = { path: string; digest: string };
type Dialog = { kind: "detail" | "rollback" | "uninstall"; project: Entry };
const modes = [{ value: "review", label: "审校后应用" }, { value: "auto", label: "自动应用" }] as const;

export function Projects({ host, theme, cliReady, defaultScope, workspaces }: {
  host: string; theme: Theme; cliReady: boolean; defaultScope?: string; workspaces: WorkspaceChoice[];
}) {
  const rpc = useRpc(evolverProjectRpc);
  const saveScope = useAction(useRpc(evolverConfigSaveRpc), { host, success: "默认进化范围已切换为全局与项目 (all)" });
  const [workspaceId, setWorkspace] = useState("");
  const [dir, setDir] = useState("");
  const [name, setName] = useState("");
  const [publishMode, setMode] = useState<"review" | "auto">("review");
  const [syncClaudeProjectRules, setClaude] = useState(false);
  const [syncSkills, setSkills] = useState(true);
  const [keepDefaultScope, setKeepDefaultScope] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [review, setReview] = useState<ReviewSelection | null>(null);
  const [confirmReview, setConfirmReview] = useState(false);
  const [snapshot, setSnapshot] = useState("");
  const [reason, setReason] = useState("");
  const [keepConfig, setKeep] = useState(false);
  const [removePrivate, setRemove] = useState(false);
  const key = queryRoot(host);

  const list = useQuery({ queryKey: [...key, "projects"], queryFn: () => rpc({ action: "list" }), enabled: cliReady });
  const selected = dialog?.project;
  const details = useQuery({
    queryKey: [...key, "project", selected?.id, "details"],
    enabled: Boolean(cliReady && selected && dialog?.kind !== "uninstall"),
    queryFn: () => rpc({ action: "status", dirOrId: selected?.id }),
  });
  const result = projectDetailsSchema.safeParse(details.data?.data);
  const detail = result.success ? result.data : null;
  const pending = detail?.reviewSummaries ?? [];
  const snapshots = detail?.snapshots ?? [];
  const selectedReview = review && pending.find((item) => item.path === review.path && item.contentSha256 === review.digest);
  useEffect(() => {
    if (review && !selectedReview) {
      setReview(null);
      setConfirmReview(false);
    }
  }, [review, selectedReview]);
  const currentSnapshot = snapshots.includes(snapshot) ? snapshot : "";
  const action = useAction(rpc, {
    host,
    success: (data) => data.message,
    after: (data) => {
      if (!data.ok) return;
      setConfirmReview(false);
      setReview(null);
      if (dialog?.kind !== "detail") setDialog(null);
    },
  });
  const projects = projectListEntrySchema.array().safeParse(list.data?.data);
  const work = workspaces.find((item) => item.workspaceId === workspaceId);
  const rootPath = (work?.cwd ?? dir).trim();
  const disabled = !cliReady || action.isPending;

  const open = (kind: Dialog["kind"], project: Entry) => {
    setReview(null);
    setConfirmReview(false);
    setSnapshot("");
    setReason("");
    setKeep(false);
    setRemove(false);
    setDialog({ kind, project });
  };
  const labelPath = (value: string) => value.split(/[\\/]/).at(-1) ?? value;

  return <>
    <SettingsSection title="添加或启用项目">
      <SettingsCard>
        <SettingsSelect label="Paseo 工作区" hint="工作区路径以选中的守护进程为准。" value={work?.workspaceId ?? ""}
          options={[{ value: "", label: "手动填写路径" }, ...workspaces.map((item) => ({ value: item.workspaceId, label: item.title + " · " + item.cwd }))]}
          onValueChange={setWorkspace} disabled={disabled} />
        {work ? <SettingsRow label="项目路径" hint={work.cwd} />
          : <SettingsInput label="项目路径" initialValue={dir} onChangeText={setDir} disabled={disabled} />}
        <SettingsInput label="显示名称（可选）" initialValue={name} onChangeText={setName} disabled={disabled} />
        <SettingsSelect<typeof publishMode> label="发布模式" value={publishMode} options={modes} onValueChange={setMode} disabled={disabled} />
        <SettingsSwitch label="同步 Claude 项目规则" value={syncClaudeProjectRules} onValueChange={setClaude} disabled={disabled} />
        <SettingsSwitch label="同步项目技能" value={syncSkills} onValueChange={setSkills} disabled={disabled} />
        <SettingsSwitch label="保留当前默认进化范围" value={keepDefaultScope} onValueChange={setKeepDefaultScope} disabled={disabled} />
        <SettingsAction label="注册项目并初始化独立方法论" actionLabel={action.isPending ? "处理中…" : "启用项目"}
          onPress={() => action.mutate({ action: "enable", dir: rootPath, name: name.trim() || undefined, publishMode, syncClaudeProjectRules, syncSkills, keepDefaultScope })}
          disabled={disabled || !rootPath} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="已注册项目">
      {defaultScope === "global" && projects.success && projects.data.some((project) => project.enabled) && <SettingsCard>
        <SettingsRow label="定时任务不会进化已启用的项目"
          hint="默认进化范围为全局 (global)，每日和每周定时任务都会跳过项目进化。切换后，后续定时任务会包含全局和已启用的项目。" />
        <SettingsAction label="更改默认进化范围" actionLabel="切换为全局与项目 (all)"
          disabled={saveScope.isPending} onPress={() => saveScope.mutate({ patch: { projects: { defaultScope: "all" } } })} />
        {saveScope.data?.error && <SettingsRow label="切换未完成" error={saveScope.data.error} />}
      </SettingsCard>}
      <SettingsCard>
        <SettingsAction label="重新读取项目列表" actionLabel="刷新" onPress={() => { void list.refetch(); }} disabled={disabled || list.isFetching} />
        {!cliReady && <SettingsRow label="尚未找到独立核心" hint="请在插件设置里检查 CLI 路径。" />}
        {cliReady && list.isFetching && <SettingsRow label="正在读取项目…" />}
        {list.data?.error && <SettingsRow label="项目列表读取失败" error={list.data.error} />}
        {list.error && <SettingsRow label="项目请求失败" error={message(list.error)} />}
        {list.data?.ok && !projects.success && <SettingsRow label="核心返回的项目列表格式不受支持" />}
        {projects.success && !projects.data.length && <SettingsRow label="还没有注册项目" />}
      </SettingsCard>
      {projects.success && projects.data.map((project) => (
        <SettingsCard key={project.id}>
          <SettingsRow label={project.name} hint={project.rootPath}>
            <Text style={{ color: project.enabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted }}>{project.enabled ? "已启用" : "已停用"}</Text>
          </SettingsRow>
          <SettingsRow label="发布模式与当前版本" hint={(project.publishMode === "auto" ? "自动" : "审校") + " · " + (project.packVersion ?? "未初始化") + " · " + project.principleCount + " 条原则 · " + project.pendingReviewsCount + " 项待审校"} />
          <SettingsAction label="查阅章程、审校、评分卡和快照" actionLabel="查看详情与待审校" onPress={() => open("detail", project)} disabled={disabled} />
          <SettingsAction label={project.enabled ? "停止该项目的采集与进化" : "恢复该项目的采集与进化"} actionLabel={project.enabled ? "停用" : "启用"}
            onPress={() => action.mutate(project.enabled ? { action: "disable", dirOrId: project.id } : { action: "enable", dir: project.rootPath })} disabled={disabled} />
          <SettingsAction label="恢复该项目的历史快照" actionLabel="回滚项目版本" onPress={() => open("rollback", project)} disabled={disabled || !project.snapshotCount} />
          <SettingsAction label="移除该项目的托管内容" actionLabel="卸载托管" onPress={() => open("uninstall", project)} disabled={disabled} />
        </SettingsCard>
      ))}
    </SettingsSection>

    {dialog?.kind === "detail" && <Modal title={dialog.project.name + " · 项目详情"} open onOpenChange={(open) => { if (!open && !action.isPending) setDialog(null); }}>
      <Modal.Content>
        {details.isFetching && <SettingsRow label="正在读取项目详情…" />}
        {details.error && <SettingsRow label="读取失败" error={message(details.error)} />}
        {details.data?.error && <SettingsRow label="读取失败" error={details.data.error} />}
        {details.data?.ok && !detail && <SettingsRow label="核心返回的项目详情格式不受支持" />}
        {detail && <>
          <SettingsSection title="项目章程">
            <SettingsCard>
              <SettingsRow label="当前版本" hint={detail.packVersion ?? "未初始化"} />
              {detail.charter
                ? <Text selectable style={{ color: theme.colors.foreground, padding: 12, lineHeight: 20 }}>{detail.charter}</Text>
                : <SettingsRow label="未读取到托管章程" />}
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="待审校">
            <SettingsCard>
              {pending.length === 0 ? <SettingsRow label="暂无待审校记录" /> : <>
                <SettingsSelect label="待审校版本" value={selectedReview?.path ?? ""} options={[
                  { value: "", label: "请选择评审" },
                  ...pending.filter((item) => item.contentSha256).map((item) => ({ value: item.path, label: labelPath(item.path) })),
                ]} onValueChange={(file) => {
                  const chosen = pending.find((item) => item.path === file);
                  setReview(chosen?.contentSha256 ? { path: file, digest: chosen.contentSha256 } : null);
                  setConfirmReview(false);
                }} disabled={action.isPending || details.isFetching || confirmReview} />
                {pending.some((item) => !item.contentSha256) && <SettingsRow label="部分评审缺少内容摘要" hint="请用新版核心重新生成评审。" />}
                {selectedReview && <SettingsRow label="审校摘要" hint={selectedReview.summary ?? "该记录未提供摘要。"} />}
                {selectedReview && selectedReview.principles.map((item, i) => <SettingsRow key={i} label={item.id + " · " + item.action} hint={item.title} />)}
                <SettingsAction label="应用所选审校结果到项目" actionLabel={action.isPending ? "应用中…" : "审批应用 (Apply)"}
                  onPress={() => setConfirmReview(true)} disabled={!selectedReview || action.isPending || details.isFetching || Boolean(details.error)} />
              </>}
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="评分卡与快照">
            <SettingsCard>
              <SettingsRow label="历史快照" hint={snapshots.join("、") || "暂无快照"} />
              <SettingsRow label="最新评分卡" hint={detail.latestScorecard ? undefined : "暂无评分卡"} />
              {detail.latestScorecard && <JsonText value={detail.latestScorecard} theme={theme} />}
            </SettingsCard>
          </SettingsSection>
        </>}
      </Modal.Content>
    </Modal>}

    {dialog?.kind === "detail" && confirmReview && review && selectedReview && <Confirm title="确认审批应用项目版本"
      note={"将把 " + (selectedReview.version ?? labelPath(review.path)) + " 应用到「" + dialog.project.name + "」。"}
      busy={action.isPending} disabled={details.isFetching || Boolean(details.error)}
      onClose={() => setConfirmReview(false)}
      onConfirm={() => action.mutate({ action: "apply", dirOrId: dialog.project.id, reviewPath: review.path, expectedDigest: review.digest })} />}
    {dialog?.kind === "rollback" && <Confirm title="确认回滚项目版本" note={"将恢复「" + dialog.project.name + "」的历史快照。"}
      busy={action.isPending} disabled={details.isFetching || !snapshots.length} onClose={() => setDialog(null)}
      onConfirm={() => action.mutate({ action: "rollback", dirOrId: dialog.project.id, toVersion: currentSnapshot || undefined, reason: reason.trim() || undefined })}>
      <SettingsSelect label="恢复快照" value={currentSnapshot} options={[{ label: "由核心选择上一版本", value: "" }, ...choice([...snapshots].reverse())]} onValueChange={setSnapshot} disabled={action.isPending} />
      {details.isFetching && <SettingsRow label="正在读取快照…" />}
      {(details.data?.error || details.error) && <SettingsRow label="无法读取快照" error={details.data?.error ?? message(details.error)} />}
      <SettingsInput label="回滚原因（可选）" initialValue="" onChangeText={setReason} disabled={action.isPending} />
    </Confirm>}
    {dialog?.kind === "uninstall" && <Confirm title="确认卸载项目托管" note={"将移除「" + dialog.project.name + "」的托管规则和技能。默认保留私有历史。"}
      busy={action.isPending} onClose={() => setDialog(null)}
      onConfirm={() => action.mutate({ action: "uninstall", dirOrId: dialog.project.id, keepConfig, removePrivate })}>
      <SettingsSwitch label="保留项目注册配置" value={keepConfig} onValueChange={setKeep} disabled={action.isPending} />
      <SettingsSwitch label="同时删除项目私有历史" hint="包括评审及快照，删除后不能从此界面恢复。" value={removePrivate} onValueChange={setRemove} disabled={action.isPending} />
    </Confirm>}
  </>;
}
