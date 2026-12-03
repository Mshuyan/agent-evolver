import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text } from "react-native";
import { evolverConfigSaveRpc, evolverProjectRpc, projectDetailsSchema, projectListEntrySchema, type WorkspaceChoice } from "../../shared/contracts.ts";
import { ActionButton, ActionRow, ButtonRow, choice, Confirm, Divided, FieldRow, InputRow, JsonText, message, MoreOptions, Pill, queryRoot, SelectRow, useAction, type Theme } from "./common.tsx";
import type { z } from "zod";

type Entry = z.infer<
  typeof projectListEntrySchema
>;
type ReviewSelection = { path: string; digest: string };
type Dialog = { kind: "detail" | "rollback" | "uninstall"; project: Entry };
const modes = [{ value: "review", label: "我审批后生效" }, { value: "auto", label: "自动生效" }] as const;
type PublishMode = typeof modes[number]["value"];

export function Projects({ host, theme, cliReady, defaultScope, workspaces }: {
  host: string; theme: Theme; cliReady: boolean; defaultScope?: string; workspaces: WorkspaceChoice[];
}) {
  const rpc = useRpc(evolverProjectRpc);
  const saveScope = useAction(useRpc(evolverConfigSaveRpc), { host, success: "已切换为全局与项目" });
  const [addOpen, setAddOpen] = useState(false);
  const [workspaceId, setWorkspace] = useState("");
  const [dir, setDir] = useState("");
  const [name, setName] = useState("");
  const [publishMode, setMode] = useState<PublishMode>("review");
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
      setAddOpen(false);
      setConfirmReview(false);
      setReview(null);
      if (dialog?.kind !== "detail") setDialog(null);
    },
  });
  const projects = projectListEntrySchema.array().safeParse(list.data?.data);
  const work = workspaces.find((item) => item.workspaceId === workspaceId);
  const rootPath = (work?.cwd ?? dir).trim();
  const disabled = !cliReady || action.isPending;

  const openAdd = () => {
    action.reset();
    setWorkspace("");
    setDir("");
    setName("");
    setMode("review");
    setClaude(false);
    setSkills(true);
    setKeepDefaultScope(false);
    setAddOpen(true);
  };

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
  const enabledCount = projects.success ? projects.data.filter((project) => project.enabled).length : 0;

  return <SettingsSection title="项目"
    trailing={<ActionButton size="sm" label="添加项目" disabled={disabled} onPress={openAdd} theme={theme} />}>
    {Boolean((defaultScope === "global" && enabledCount > 0) || (list.isFetching && !list.data) || list.data?.error || list.error ||
      (list.data?.ok && !projects.success) || (projects.success && !projects.data.length)) && <SettingsCard>
      {defaultScope === "global" && enabledCount > 0 && <ActionRow
        label="项目规则不会自动进化"
        hint="当前进化范围是「全局规则」，点击切换为「全局与项目」"
        actionLabel="开启"
        disabled={saveScope.isPending}
        onPress={() => saveScope.mutate({ patch: { projects: { defaultScope: "all" } } })} theme={theme} />}
      {list.isFetching && !list.data && <SettingsRow label="读取中…" />}
      {(list.data?.error || list.error) && <SettingsRow label="读取失败" error={list.data?.error ?? message(list.error)} />}
      {list.data?.ok && !projects.success && <SettingsRow label="项目列表格式不支持" />}
      {projects.success && !projects.data.length && <SettingsRow label="还没有项目" hint="添加后，可为单个项目进化专属规则。" />}
    </SettingsCard>}

    {projects.success && projects.data.map((project) => (
      <SettingsCard key={project.id}>
        <FieldRow label={project.name} hint={project.rootPath} theme={theme}>
          <Pill label={project.enabled ? "启用" : "停用"} tone={project.enabled ? "success" : "muted"} theme={theme} />
        </FieldRow>
        <SettingsRow label={(project.packVersion ?? "未初始化") + " · " + project.principleCount + " 条原则"}
          hint={(project.publishMode === "auto" ? "自动生效" : "审批后生效") +
            (project.pendingReviewsCount ? " · " + project.pendingReviewsCount + " 个待审批" : "")} />
        <ButtonRow>
          <ActionButton flex size="sm" label="详情" onPress={() => open("detail", project)} disabled={disabled} theme={theme} />
          <ActionButton flex size="sm" label={project.enabled ? "停用" : "启用"}
            onPress={() => action.mutate(project.enabled ? { action: "disable", dirOrId: project.id } : { action: "enable", dir: project.rootPath })}
            disabled={disabled} theme={theme} />
          <ActionButton flex size="sm" label="回滚" onPress={() => open("rollback", project)}
            disabled={disabled || !project.snapshotCount} theme={theme} />
          <ActionButton flex size="sm" variant="danger" label="卸载" onPress={() => open("uninstall", project)}
            disabled={disabled} theme={theme} />
        </ButtonRow>
      </SettingsCard>
    ))}

    {addOpen && <Confirm
      title="添加项目"
      note="为项目建立专属规则，不会改动项目里已有的文档。"
      confirmLabel="添加"
      theme={theme}
      busy={action.isPending}
      disabled={!rootPath}
      onClose={() => setAddOpen(false)}
      onConfirm={() => action.mutate({ action: "enable", dir: rootPath, name: name.trim() || undefined, publishMode, syncClaudeProjectRules, syncSkills, keepDefaultScope })}>
      <SelectRow label="工作区" value={work?.workspaceId ?? ""}
        options={[{ value: "", label: "手动填写路径" }, ...workspaces.map((item) => ({ value: item.workspaceId, label: item.title }))]}
        onValueChange={setWorkspace} disabled={disabled} theme={theme} />
      {work ? <SettingsRow label="项目路径" hint={work.cwd} />
        : <InputRow label="项目路径" hint="本机上的项目目录" initialValue="" onChangeText={setDir} disabled={disabled} theme={theme} stacked />}
      <InputRow label="名称" hint="可选，默认用目录名" initialValue="" onChangeText={setName} disabled={disabled} theme={theme} stacked />
      <SelectRow<PublishMode> label="新规则生效方式" value={publishMode} options={modes} onValueChange={setMode} disabled={disabled} theme={theme} />
      <MoreOptions summary={"同步技能" + (syncSkills ? "开" : "关") + " · 写入 Claude 项目规则" + (syncClaudeProjectRules ? "开" : "关")} theme={theme}>
        <SettingsSwitch label="同步项目技能" value={syncSkills} onValueChange={setSkills} disabled={disabled} />
        <SettingsSwitch label="写入 Claude 项目规则" hint="在项目的 .claude 目录生成规则文件" value={syncClaudeProjectRules} onValueChange={setClaude} disabled={disabled} />
        <SettingsSwitch label="不改变进化范围" hint="默认会把进化范围改为「全局与项目」" value={keepDefaultScope} onValueChange={setKeepDefaultScope} disabled={disabled} />
      </MoreOptions>
    </Confirm>}

    {dialog?.kind === "detail" && <Modal title={dialog.project.name} open onOpenChange={(isOpen) => { if (!isOpen && !action.isPending) setDialog(null); }}>
      <Modal.Content>
        {details.isFetching && <SettingsRow label="读取中…" />}
        {(details.error || details.data?.error) && <SettingsRow label="读取失败" error={details.data?.error ?? message(details.error)} />}
        {details.data?.ok && !detail && <SettingsRow label="详情格式不支持" />}
        {detail && <>
          <SettingsSection title="待审批">
            <SettingsCard>
              {pending.length === 0 ? <SettingsRow label="没有待审批的版本" /> : <Divided theme={theme}>
                <SelectRow label="版本" value={selectedReview?.path ?? ""} options={[
                  { value: "", label: "请选择" },
                  ...pending.filter((item) => item.contentSha256).map((item) => ({ value: item.path, label: labelPath(item.path) })),
                ]} onValueChange={(file) => {
                  const chosen = pending.find((item) => item.path === file);
                  setReview(chosen?.contentSha256 ? { path: file, digest: chosen.contentSha256 } : null);
                  setConfirmReview(false);
                }} disabled={action.isPending || details.isFetching || confirmReview} theme={theme} />
                {pending.some((item) => !item.contentSha256) && <SettingsRow label="部分版本缺少校验信息" hint="请用新版核心重新生成。" />}
                {selectedReview && <SettingsRow label="摘要" hint={selectedReview.summary ?? "无"} />}
                {selectedReview && selectedReview.principles.map((item, i) => <SettingsRow key={i} label={item.id + " · " + item.action} hint={item.title} />)}
                <ActionRow label="应用到项目" actionLabel={action.isPending ? "应用中…" : "审批"}
                  onPress={() => setConfirmReview(true)} disabled={!selectedReview || action.isPending || details.isFetching || Boolean(details.error)} theme={theme} />
              </Divided>}
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="项目章程">
            <SettingsCard>
              <SettingsRow label="版本" hint={detail.packVersion ?? "未初始化"} />
              {detail.charter
                ? <Text selectable style={{ color: theme.colors.foreground, padding: 14, lineHeight: 20 }}>{detail.charter}</Text>
                : <SettingsRow label="暂无章程" />}
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="历史">
            <SettingsCard>
              <SettingsRow label="快照" hint={snapshots.join("、") || "无"} />
              <SettingsRow label="评分卡" hint={detail.latestScorecard ? undefined : "暂无"} />
              {detail.latestScorecard && <JsonText value={detail.latestScorecard} theme={theme} />}
            </SettingsCard>
          </SettingsSection>
        </>}
      </Modal.Content>
    </Modal>}

    {dialog?.kind === "detail" && confirmReview && review && selectedReview && <Confirm title="审批项目版本"
      note={"将 " + (selectedReview.version ?? labelPath(review.path)) + " 应用到「" + dialog.project.name + "」。"}
      confirmLabel="应用"
      theme={theme}
      busy={action.isPending} disabled={details.isFetching || Boolean(details.error)}
      onClose={() => setConfirmReview(false)}
      onConfirm={() => action.mutate({ action: "apply", dirOrId: dialog.project.id, reviewPath: review.path, expectedDigest: review.digest })} />}
    {dialog?.kind === "rollback" && <Confirm title="回滚项目规则" note={"把「" + dialog.project.name + "」恢复到历史快照。"}
      confirmLabel="回滚"
      danger
      theme={theme}
      busy={action.isPending} disabled={details.isFetching || !snapshots.length} onClose={() => setDialog(null)}
      onConfirm={() => action.mutate({ action: "rollback", dirOrId: dialog.project.id, toVersion: currentSnapshot || undefined, reason: reason.trim() || undefined })}>
      <SelectRow label="回滚到" value={currentSnapshot} options={[{ label: "上一个版本", value: "" }, ...choice([...snapshots].reverse())]}
        onValueChange={setSnapshot} disabled={action.isPending} theme={theme} />
      {details.isFetching && <SettingsRow label="读取快照中…" />}
      {(details.data?.error || details.error) && <SettingsRow label="读取快照失败" error={details.data?.error ?? message(details.error)} />}
      <InputRow label="原因" hint="可选" initialValue="" onChangeText={setReason} disabled={action.isPending} theme={theme} stacked />
    </Confirm>}
    {dialog?.kind === "uninstall" && <Confirm title="卸载项目" note={"移除「" + dialog.project.name + "」里由本工具生成的规则和技能。"}
      confirmLabel="卸载"
      danger
      theme={theme}
      busy={action.isPending} onClose={() => setDialog(null)}
      onConfirm={() => action.mutate({ action: "uninstall", dirOrId: dialog.project.id, keepConfig, removePrivate })}>
      <SettingsSwitch label="保留项目设置" hint="重新添加时沿用" value={keepConfig} onValueChange={setKeep} disabled={action.isPending} />
      <SettingsSwitch label="删除项目历史" hint="含审批记录和快照，无法恢复" value={removePrivate} onValueChange={setRemove} disabled={action.isPending} />
    </Confirm>}
  </SettingsSection>;
}
