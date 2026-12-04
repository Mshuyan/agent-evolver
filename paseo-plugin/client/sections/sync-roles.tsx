import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import type { z } from "zod";
import { evolverConfigGetRpc, evolverConfigSaveRpc, evolverPushCheckRpc } from "../../shared/contracts.ts";
import {
  isLegacySyncCombination, planSyncSwitch, type rolePreviewSchema, type SyncModel, type SyncSwitch, type SyncSwitchNotice,
} from "../../shared/sync-model.ts";
import { ActionRow, Confirm, configQueryKey, message, queryRoot, Result, SelectRow, useAction, type Theme } from "./common.tsx";

const notices: Record<SyncSwitchNotice, string> = {
  "evolve-off": "关闭生成会同时关闭推送，订阅保持开启，本机将改为只订阅",
  "push-on": "开启推送会同时开启订阅",
  "push-off": "生成开启时不能单独订阅，关闭推送会同时关闭订阅",
  "pull-off": "关闭订阅会同时关闭推送",
};
const repositoryHint = "先在核心与维护页填写规则仓库";
const legacyHint = "当前组合已不再支持，请开启推送或关闭订阅";
const generationHint = "生成开启时，需开启推送才能与仓库同步";

type GenerationChoice = Extract<ReturnType<typeof planSyncSwitch>, { kind: "choose-generation" }>;
type RolePreview = z.output<typeof rolePreviewSchema>;
type RoleChoice = RolePreview["choices"][number];
type Change = { model: SyncModel; notice?: SyncSwitchNotice };
type RoleSave = { change: Change; accepted?: { roleChoice: RoleChoice; confirmation: string } };

export function useSyncRoles(host: string, model: SyncModel | undefined, repository: string | null, disabled: boolean) {
  const write = useRpc(evolverConfigSaveRpc);
  const cache = useQueryClient();
  const toast = useToast();
  const writing = useRef(false);
  const [generation, setGeneration] = useState<GenerationChoice>();
  const [preview, setPreview] = useState<{ change: Change; data: RolePreview }>();
  const save = useMutation({
    mutationFn: ({ change, accepted }: RoleSave) => write({
      patch: { syncModel: {
        evolve: change.model.evolve, push: change.model.push, pull: { enabled: change.model.pull.enabled },
      } },
      ...accepted,
    }),
    onSuccess: (result, { change }) => {
      if (!result.ok) {
        toast.error(result.error ?? "规则开关未保存");
        return;
      }
      if (result.preview?.status === "role-preview") {
        setPreview({ change, data: result.preview });
        return;
      }
      setGeneration(undefined);
      setPreview(undefined);
      // Use the saved configuration returned by Core, never the requested flags.
      const saved = result.config;
      if (saved) {
        cache.setQueryData<z.output<typeof evolverConfigGetRpc.output>>(configQueryKey(host), (current) =>
          current && { ...current, config: saved, error: null });
        toast.show(change.notice ? notices[change.notice] : "已保存", { variant: "success" });
      } else toast.error("核心未返回已保存的设置，正在重新读取");
      void cache.invalidateQueries({ queryKey: queryRoot(host) });
    },
    onError: (error) => toast.error(message(error)),
  });
  const busy = disabled || save.isPending;
  const blocked = busy || Boolean(generation || preview);
  const submit = (request: RoleSave) => {
    if (disabled || writing.current) return;
    writing.current = true;
    void save.mutateAsync(request).catch(() => { /* onError reports the failure */ }).finally(() => { writing.current = false; });
  };
  const change = (key: SyncSwitch, enabled: boolean) => {
    if (!model || blocked || writing.current) return;
    const plan = planSyncSwitch(model, key, enabled, Boolean(repository));
    if (plan.kind === "save") submit({ change: plan });
    if (plan.kind === "choose-generation") setGeneration(plan);
  };
  return {
    model, repository, busy, blocked, change,
    generation, preview,
    chooseGeneration: (choice: "shared" | "local") => {
      const current = model && planSyncSwitch(model, "evolve", true, Boolean(repository));
      const next = current?.kind === "choose-generation" ? current[choice] : null;
      if (next) submit({ change: { model: next } });
      else {
        setGeneration(undefined);
        toast.error("已保存的规则设置发生变化，请重新切换生成开关");
      }
    },
    confirmPreview: (roleChoice: RoleChoice) => {
      if (preview?.data.choices.includes(roleChoice)) {
        submit({ change: preview.change, accepted: { roleChoice, confirmation: preview.data.confirmation } });
      }
    },
    dismiss: () => { setGeneration(undefined); setPreview(undefined); save.reset(); },
    error: save.data?.error,
  };
}

type Roles = ReturnType<typeof useSyncRoles>;
const labels = { evolve: "生成", pull: "订阅", push: "推送" };
const titles = { evolve: "本机生成", pull: "规则订阅", push: "共享进化" };
const hints = {
  evolve: "扫描本机新会话并生成规则。关闭不会删除历史。",
  pull: "从已配置的仓库拉取规则，通过校验后在本机应用。",
  push: "共享本机已生效的规则。推送前会先拉取并合并。",
};

export function SyncRoleControl({ role, roles, theme, openMaintenance, children }: {
  role: SyncSwitch; roles: Roles; theme: Theme; openMaintenance(): void; children?: ReactNode;
}) {
  const { model, repository } = roles;
  if (!model) return null;
  const legacy = role === "pull" && isLegacySyncCombination(model);
  const missing = role !== "evolve" && !repository;
  const next = planSyncSwitch(model, role, !model[role].enabled, Boolean(repository));
  return <SettingsSection title={titles[role]}>
    <SettingsCard>
      <SettingsSwitch label={labels[role]} value={model[role].enabled}
        hint={legacy ? legacyHint : missing ? repositoryHint
          : next.kind === "blocked" && next.reason === "requires-push" ? generationHint : hints[role]}
        disabled={roles.blocked || next.kind === "blocked"} onValueChange={(enabled) => roles.change(role, enabled)} />
      {missing && <ActionRow label={legacy ? repositoryHint : "规则仓库"} actionLabel="前往核心与维护" theme={theme}
        onPress={openMaintenance} />}
      {legacy && repository && <ActionRow label="改为共享进化" actionLabel="开启推送" disabled={roles.blocked} theme={theme}
        onPress={() => roles.change("push", true)} />}
      {children}
    </SettingsCard>
  </SettingsSection>;
}

export function PushPermissionCheck({ disabled, theme }: { disabled: boolean; theme: Theme }) {
  const check = useAction(useRpc(evolverPushCheckRpc));
  return <>
    <ActionRow label="推送权限检测" actionLabel={check.isPending ? "检测中…" : "测试权限"}
      hint="只做 Git 推送试跑，不更新远端。检测不代表服务端一定接受正式推送。"
      disabled={disabled || check.isPending} theme={theme} onPress={() => check.mutate({})} />
    {check.data && <Result label={check.data.ok ? "推送检测通过" : "推送检测未通过"}
      hint={check.data.result?.guidance ?? check.data.result?.detail} error={check.data.error} />}
  </>;
}

export function SyncRoleDialogs({ roles, theme }: { roles: Roles; theme: Theme }) {
  if (roles.preview) return <RolePreviewDialog key={roles.preview.data.confirmation} preview={roles.preview} roles={roles} theme={theme} />;
  if (roles.generation) return <GenerationDialog generation={roles.generation} roles={roles} theme={theme} />;
  return null;
}

function GenerationDialog({ generation, roles, theme }: { generation: GenerationChoice; roles: Roles; theme: Theme }) {
  const [choice, setChoice] = useState<"" | "shared" | "local">("");
  return <Confirm title="开启生成" note="当前已开启订阅。请选择共享进化，或关闭订阅后只在本机进化。" theme={theme}
    busy={roles.busy} disabled={!choice} onClose={roles.dismiss}
    onConfirm={() => { if (choice) roles.chooseGeneration(choice); }}>
    <SelectRow<"" | "shared" | "local"> label="进化方式" value={choice} theme={theme} disabled={roles.busy}
      options={[{ value: "", label: "请选择" },
        ...(generation.shared ? [{ value: "shared" as const, label: "同时开启推送（共享进化）" }] : []),
        { value: "local", label: "关闭订阅（只在本机进化）" }]} onValueChange={setChoice} />
    {roles.error && <Result label="生成未开启" error={roles.error} />}
  </Confirm>;
}

function RolePreviewDialog({ preview, roles, theme }: { preview: NonNullable<Roles["preview"]>; roles: Roles; theme: Theme }) {
  const [choice, setChoice] = useState<"" | RoleChoice>("");
  const { data, change } = preview;
  const note = (change.notice ? notices[change.notice] + "。" : "") + "核心发现这台主机生成过规则。请选择如何处理本机内容。";
  return <Confirm title="转为只订阅" note={note} theme={theme} busy={roles.busy} disabled={!choice}
    danger={choice === "overwrite"} confirmLabel={choice === "overwrite" ? "确认备份并覆盖" : "确认保留并合并"}
    onClose={roles.dismiss} onConfirm={() => { if (choice) roles.confirmPreview(choice); }}>
    <SettingsRow label="本机生成内容" hint={data.localGeneration.commits + " 个提交 · " + data.localGeneration.reviews + " 个待审核" +
      (data.localGeneration.worktree ? " · 有工作树改动" : "") + (data.localGeneration.pendingPublication ? " · 有待同步内容" : "")} />
    <SettingsRow label="远端提交" hint={data.incoming?.slice(0, 12) ?? "未取得有效提交，不能覆盖"} />
    <SelectRow<"" | RoleChoice> label="处理方式" value={choice} theme={theme} disabled={roles.busy}
      options={[{ value: "", label: "请选择" }, ...data.choices.map(value => ({ value,
        label: value === "keep" ? "保留本机内容，之后继续合并更新" : "先验证本机备份，再覆盖为预览的远端内容" }))]}
      onValueChange={setChoice} />
    {roles.error && <Result label="规则开关未保存" error={roles.error} />}
  </Confirm>;
}
