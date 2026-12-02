import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import {
  evolverConfigSaveRpc, evolverSubscribeRpc, runnerAdapterSchema, sourceNames, targetNames,
  type EvolverConfig, type ProviderCatalog,
} from "../../shared/contracts.ts";
import { choice, Result, useAction } from "./common.tsx";

type Runner = EvolverConfig["runner"]["primary"];
type Adapter = Runner["adapter"];
type RunnerDraft = { adapter: Adapter; model: string; timeoutSeconds: string; effort: string };

const adapters = choice(runnerAdapterSchema.options);
const manualModel = (adapter: Adapter) => adapter === "openai-compatible" || adapter === "mock";
const runnerDraft = (runner: Runner): RunnerDraft => ({
  adapter: runner.adapter, model: runner.model, timeoutSeconds: String(runner.timeoutSeconds), effort: runner.effort ?? "",
});
const runnerPatch = (draft: RunnerDraft | null) => draft ? {
  adapter: draft.adapter, model: draft.model.trim(), timeoutSeconds: Number(draft.timeoutSeconds),
  effort: draft.effort.trim() || null,
} : null;

const customModelOption = "__custom__";
const automaticEffort = { value: "", label: "自动 / 不指定" };
const standardEfforts = choice(["low", "medium", "high", "xhigh", "max"]);
type RunnerFieldsProps = {
  label: string; value: RunnerDraft; optional?: boolean; disabled?: boolean;
  providerCatalog: ProviderCatalog; onChange(value: RunnerDraft): void;
};

function RunnerFields({ label, value, optional, disabled, providerCatalog, onChange }: RunnerFieldsProps) {
  const [editingCustom, setEditingCustom] = useState(false);
  const models = manualModel(value.adapter) ? [] : providerCatalog[value.adapter]?.models ?? [];
  const modelById = new Map(models.map((model) => [model.id, model]));
  const currentModel = value.model === "default"
    ? modelById.get("default") ?? models.find((model) => model.isDefault)
    : modelById.get(value.model);
  const custom = editingCustom || (value.model !== "default" && !modelById.has(value.model));
  const thinkingOptions = currentModel?.thinkingOptions ?? [];
  const efforts = thinkingOptions.length ? thinkingOptions
    .filter(({ id }) => id !== "")
    .map(({ id, label }) => ({ value: id, label })) : standardEfforts;
  const defaultEffort = efforts.find((option) => option.value === currentModel?.defaultThinkingOptionId)?.label;
  const unknownEffort = value.effort !== "" && !efforts.some((option) => option.value === value.effort);
  const modelLabel = label + "模型";
  const effortLabel = label + "推理强度";

  return <>
    {models.length > 0 && <SettingsSelect label={modelLabel} value={custom ? customModelOption : value.model}
      disabled={disabled} options={[
        { value: "default", label: "默认 (default)" },
        ...[...modelById.values()].filter(({ id }) => id !== "default" && id !== customModelOption)
          .map((model) => ({ value: model.id, label: model.label + (model.isDefault ? " (默认)" : "") })),
        { value: customModelOption, label: "自定义模型…" },
      ]} onValueChange={(model) => {
        if (model === customModelOption) {
          setEditingCustom(true);
          if (!custom) onChange({ ...value, model: "", effort: "" });
        } else {
          setEditingCustom(false);
          if (model !== value.model) onChange({ ...value, model, effort: "" });
        }
      }} />}
    {(!models.length || custom) && <SettingsInput label={models.length ? label + "自定义模型名称" : modelLabel}
      initialValue={value.model} onChangeText={(model) => {
        if (models.length) setEditingCustom(true);
        onChange({ ...value, model });
      }} disabled={disabled} />}
    {value.adapter === "dsh-cli" ? <SettingsRow label={effortLabel}
      hint="dsh CLI 的 headless 模式暂不透传模型或推理档位，实际使用 dsh 自身配置。" />
      : value.adapter === "mock" ? <SettingsRow label={effortLabel} hint="模拟执行器不使用推理档位。" />
      : <>
        <SettingsSelect label={effortLabel} value={unknownEffort ? "" : value.effort}
          options={[automaticEffort, ...efforts]} disabled={disabled}
          hint={unknownEffort ? "当前已保存档位不在可选列表中，未更改时会保留。" : defaultEffort ? "目录中的默认档位为 " + defaultEffort : undefined}
          onValueChange={(effort) => onChange({ ...value, effort })} />
        {unknownEffort && <SettingsAction label={"已保存档位 · " + value.effort} actionLabel="清除档位"
          disabled={disabled} onPress={() => onChange({ ...value, effort: "" })} />}
      </>}
    {!optional && <SettingsInput label="主执行器超时（秒）" initialValue={value.timeoutSeconds}
      onChangeText={(timeoutSeconds) => onChange({ ...value, timeoutSeconds })} disabled={disabled} />}
  </>;
}

function RunnerEditor({ label, value, optional, disabled, providerCatalog, onChange }: {
  label: string; value: RunnerDraft | null; optional?: boolean; disabled?: boolean;
  providerCatalog: ProviderCatalog; onChange(value: RunnerDraft | null): void;
}) {
  return <>
    <SettingsSelect label={label + "适配器"} value={value?.adapter ?? ""} disabled={disabled}
      options={optional ? [{ value: "", label: "无" }, ...adapters] : adapters}
      onValueChange={(adapter) => {
        if (!adapter) onChange(null);
        else if (adapter !== value?.adapter) onChange({
          adapter, model: adapter === "openai-compatible" ? "" : "default", effort: "",
          timeoutSeconds: value?.timeoutSeconds ?? "600",
        });
      }} />
    {value && <RunnerFields key={value.adapter} label={label} value={value} optional={optional} disabled={disabled}
      providerCatalog={providerCatalog} onChange={onChange} />}
  </>;
}

function Subscription({ current, host }: { current: string | null; host: string }) {
  const [remoteUrl, setUrl] = useState(current ?? "");
  useEffect(() => setUrl(current ?? ""), [current]);
  const [installScheduler, setInstall] = useState(false);
  const subscribe = useAction(useRpc(evolverSubscribeRpc), { host, success: "订阅请求已完成" });
  const result = subscribe.data?.result;
  return <SettingsSection title="方法论包订阅">
    <SettingsCard>
      <SettingsInput key={current ?? ""} label="订阅地址或本机目录" hint="填写守护进程可以访问的仓库地址或目录。" initialValue={current ?? ""} onChangeText={setUrl} disabled={subscribe.isPending} />
      <SettingsSwitch label="订阅后安装定时任务" value={installScheduler} onValueChange={setInstall} disabled={subscribe.isPending} />
      <SettingsAction label="更新订阅并同步目标" actionLabel={subscribe.isPending ? "同步中…" : "重新订阅并同步"} disabled={subscribe.isPending || !remoteUrl.trim()}
        onPress={() => subscribe.mutate({ remoteUrl: remoteUrl.trim(), installScheduler })} />
      {subscribe.data && <Result label="订阅结果" hint={result
        ? result.skipped ? "已跳过 · " + (result.reason ?? "无需同步") : (result.version ?? "未返回版本") + " · " + (result.syncedTargets.join("、") || "无同步目标")
        : undefined} error={subscribe.data.error} />}
      {result?.warnings?.map((warning, i) => <SettingsRow key={i} label="同步提示" hint={warning} />)}
      {result && typeof result.scheduler === "object" && Array.isArray(result.scheduler.warnings) &&
        result.scheduler.warnings.filter((item): item is string => typeof item === "string").map((item, i) => <SettingsRow key={i} label="定时任务提示" hint={item} />)}
    </SettingsCard>
  </SettingsSection>;
}

function parsePatterns(value: string): string[] | null {
  const raw = value.trim();
  if (raw.startsWith("[")) {
    try {
      const patterns: unknown = JSON.parse(raw);
      if (Array.isArray(patterns) && patterns.every((item) => typeof item === "string")) return patterns;
    } catch { /* show inline JSON validation */ }
    return null;
  }
  return raw.split(/[,\r\n]/).map((item) => item.trim()).filter(Boolean);
}

function ConfigForm({ config, host, providerCatalog }: { config: EvolverConfig; host: string; providerCatalog: ProviderCatalog }) {
  const [primary, setPrimary] = useState(() => runnerDraft(config.runner.primary));
  const [fallback, setFallback] = useState(() => config.runner.fallback ? runnerDraft(config.runner.fallback) : null);
  const [reviewer, setReviewer] = useState(() => config.runner.reviewer ? runnerDraft(config.runner.reviewer) : null);
  const [sources, setSources] = useState(config.sources.enabled);
  const [targets, setTargets] = useState(config.targets.enabled);
  const [targetOptions, setTargetOptions] = useState({ claudeMode: config.targets.claudeMode, syncHooks: config.targets.syncHooks });
  const [publish, setPublish] = useState({
    mode: config.publish.mode, autoGitCommitTag: config.publish.autoGitCommitTag, autoGitPush: config.publish.autoGitPush,
  });
  const [defaultScope, setDefaultScope] = useState(config.projects.defaultScope);
  const initialPatterns = config.redaction.denylistPatterns.length ? JSON.stringify(config.redaction.denylistPatterns) : "";
  const initialGlobalPatterns = config.redaction.globalDenylistPatterns.length ? JSON.stringify(config.redaction.globalDenylistPatterns) : "";
  const [denylist, setDenylist] = useState(initialPatterns);
  const [globalDenylist, setGlobalDenylist] = useState(initialGlobalPatterns);
  const save = useAction(useRpc(evolverConfigSaveRpc), { host, success: "核心配置已保存" });
  const busy = save.isPending;
  const timeout = Number(primary.timeoutSeconds.trim());
  const denylistPatterns = parsePatterns(denylist);
  const globalDenylistPatterns = parsePatterns(globalDenylist);
  const validRunners = [primary, fallback, reviewer].every((value) => !value || value.model.trim());
  const validTimeout = Number.isFinite(timeout) && timeout > 0;
  return <>
    <SettingsSection title="进化执行器">
      <SettingsCard>
        <RunnerEditor label="主执行器" value={primary} onChange={(value) => { if (value) setPrimary(value); }} disabled={busy} providerCatalog={providerCatalog} />
        {!validTimeout && <SettingsRow label="执行器超时" error="请输入大于零的秒数。" />}
        <RunnerEditor label="备用执行器" value={fallback} onChange={setFallback} optional disabled={busy} providerCatalog={providerCatalog} />
        <RunnerEditor label="审校执行器" value={reviewer} onChange={setReviewer} optional disabled={busy} providerCatalog={providerCatalog} />
        {!validRunners && <SettingsRow label="模型名称" error="已启用的执行器必须指定模型。" />}
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="采集来源和部署目标">
      <SettingsCard>
        <SettingsRow label="采集来源" />
        {sourceNames.map((item) => <SettingsSwitch key={item} label={"采集 " + item} value={sources.includes(item)} disabled={busy}
          onValueChange={(enabled) => setSources((old) => enabled ? [...old, item] : old.filter((entry) => entry !== item))} />)}
        <SettingsRow label="部署目标" hint="共享智能体目录只用于部署，不是会话采集来源。" />
        {targetNames.map((item) => <SettingsSwitch key={item} label={"部署到 " + item} value={targets.includes(item)} disabled={busy}
          onValueChange={(enabled) => setTargets((old) => enabled ? [...old, item] : old.filter((entry) => entry !== item))} />)}
        <SettingsSelect label="Claude 部署模式" value={targetOptions.claudeMode} options={choice(["rules", "claude-md"] as const)} disabled={busy}
          onValueChange={(claudeMode) => setTargetOptions((old) => ({ ...old, claudeMode }))} />
        <SettingsSwitch label="同步会话钩子" value={targetOptions.syncHooks} disabled={busy}
          onValueChange={(syncHooks) => setTargetOptions((old) => ({ ...old, syncHooks }))} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="发布和进化范围">
      <SettingsCard>
        <SettingsSelect label="全局发布模式" value={publish.mode} options={[{ value: "auto", label: "自动发布" }, { value: "review", label: "先生成审校" }]} disabled={busy}
          onValueChange={(mode) => setPublish((old) => ({ ...old, mode }))} />
        <SettingsSwitch label="自动 Git 提交与打标签" value={publish.autoGitCommitTag} disabled={busy}
          onValueChange={(autoGitCommitTag) => setPublish((old) => ({ ...old, autoGitCommitTag }))} />
        <SettingsSwitch label="自动推送方法论包" hint="开启后，后续发布可将通过核心检查的内容推送到订阅仓库。" value={publish.autoGitPush} disabled={busy}
          onValueChange={(autoGitPush) => setPublish((old) => ({ ...old, autoGitPush }))} />
        <SettingsSelect<EvolverConfig["projects"]["defaultScope"]> label="默认进化范围" value={defaultScope} options={[{ value: "global", label: "全局" }, { value: "project", label: "仅项目（全部已启用）" }, { value: "all", label: "全局与项目" }]}
          onValueChange={setDefaultScope} disabled={busy} />
        <SettingsRow label="跨项目全局升格" hint="周度整合按通用性与工程思维质量判断，单项目深度总结中的通用原则也可升格。" />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="本机私有脱敏规则">
      <SettingsCard>
        <SettingsInput label="通用私有脱敏规则（全局 + 项目）"
          hint="保护全局和项目方法论包中的姓名、主机名和凭据。规则仅保存在所选守护进程的本机配置，不会同步。用逗号分隔，正则含逗号时请使用 JSON 字符串数组。"
          initialValue={initialPatterns} onChangeText={setDenylist} disabled={busy}
          error={denylistPatterns ? null : "请输入有效的 JSON 字符串数组。"} />
        <SettingsInput label="仅全局业务脱敏规则（不拦截项目专属词）"
          hint="阻止业务或仓库词汇进入全局 CORE.md 和全局事件记录，这组规则不会拦截项目方法论包或项目事件记录中的专属词。规则仅保存在本机。用逗号分隔，正则含逗号时请使用 JSON 字符串数组。"
          initialValue={initialGlobalPatterns} onChangeText={setGlobalDenylist} disabled={busy}
          error={globalDenylistPatterns ? null : "请输入有效的 JSON 字符串数组。"} />
        <SettingsAction label="将更改写入本机核心配置" actionLabel={busy ? "保存中…" : "保存核心配置"}
          disabled={busy || !validRunners || !validTimeout || !denylistPatterns || !globalDenylistPatterns}
          onPress={() => { if (denylistPatterns && globalDenylistPatterns) save.mutate({ patch: {
            runner: { primary: runnerPatch(primary), fallback: runnerPatch(fallback), reviewer: runnerPatch(reviewer) },
            sources: { enabled: sources }, targets: { enabled: targets, ...targetOptions }, publish,
            projects: { defaultScope }, redaction: { denylistPatterns, globalDenylistPatterns },
          } }); }} />
        {save.data?.error && <Result label="保存未完成" error={save.data.error} />}
      </SettingsCard>
    </SettingsSection>
  </>;
}

export function CoreSettings({ host, data, providerCatalog = {}, error, loading, refresh }: {
  host: string; data: EvolverConfig | null; providerCatalog?: ProviderCatalog; error: string | null; loading: boolean; refresh(): void;
}) {
  if (!data) return <SettingsSection title="核心配置">
    <SettingsCard>
      <SettingsRow label={loading ? "正在读取本机配置…" : "无法读取核心配置"} error={error} />
      <SettingsAction label="重新读取配置" actionLabel="重试" onPress={refresh} disabled={loading} />
    </SettingsCard>
  </SettingsSection>;
  const { runner, sources, targets, publish, projects, redaction } = data;
  return <>
    <Subscription current={data.pack.remoteUrl} host={host} />
    <ConfigForm key={JSON.stringify([runner, sources, targets, publish, projects.defaultScope, redaction])} config={data} host={host} providerCatalog={providerCatalog} />
  </>;
}
