import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import {
  evolverConfigSaveRpc, evolverEvolveDryRunRpc, evolverPushCheckRpc, evolverRollbackRpc, evolverSubscribeRpc, evolverSyncRpc,
  runnerAdapterSchema, sourceNames, targetNames,
  type EvolverConfig, type EvolverStatusResult, type ProviderCatalog,
} from "../../shared/contracts.ts";
import {
  ActionButton, ActionRow, ButtonRow, choice, Confirm, Divided, formatTime, InputRow, MoreOptions, Result, SaveButton, SelectRow, useAction, type Theme,
} from "./common.tsx";

type Runner = EvolverConfig["runner"]["primary"];
type Adapter = Runner["adapter"];
type RunnerDraft = { adapter: Adapter; model: string; timeoutSeconds: string; effort: string };
type EvolutionScope = EvolverConfig["projects"]["defaultScope"];
type ClaudeMode = EvolverConfig["targets"]["claudeMode"];

const adapterLabels: Record<Adapter, string> = {
  "claude-cli": "Claude Code",
  "antigravity-cli": "Antigravity",
  "opencode-cli": "OpenCode",
  "dsh-cli": "DSH",
  "codex-cli": "Codex",
  "openai-compatible": "OpenAI 兼容接口",
  mock: "模拟（测试用）",
};
const adapters = runnerAdapterSchema.options.map((value) => ({ value, label: adapterLabels[value] }));
const manualModel = (adapter: Adapter) => adapter === "openai-compatible" || adapter === "mock";
const runnerDraft = (runner: Runner): RunnerDraft => ({
  adapter: runner.adapter, model: runner.model, timeoutSeconds: String(runner.timeoutSeconds), effort: runner.effort ?? "",
});
const normalizeRunner = (runner: Runner | null) => runner ? {
  adapter: runner.adapter, model: runner.model.trim(), timeoutSeconds: runner.timeoutSeconds, effort: runner.effort?.trim() || null,
} : null;
const runnerPatch = (draft: RunnerDraft | null) => draft ? {
  adapter: draft.adapter, model: draft.model.trim(), timeoutSeconds: Number(draft.timeoutSeconds.trim()),
  effort: draft.effort.trim() || null,
} : null;

export const toolLabels: Record<(typeof targetNames)[number], string> = {
  claude: "Claude Code",
  antigravity: "Antigravity",
  dsh: "DSH",
  opencode: "OpenCode",
  codex: "Codex",
  "shared-agents": "共享智能体目录",
};

const scopeOptions = [
  { value: "global", label: "全局规则" },
  { value: "project", label: "仅项目规则" },
  { value: "all", label: "全局与项目" },
] as const;

const customModelOption = "__custom__";
const automaticEffort = { value: "", label: "自动" };
const standardEfforts = choice(["low", "medium", "high", "xhigh", "max"]);
const canonicalOrder = <Value extends string>(selected: readonly Value[], order: readonly Value[]) =>
  order.filter((item) => selected.includes(item));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function RunnerFields({ prefix, value, showTimeout, disabled, providerCatalog, onChange, theme }: {
  prefix: string; value: RunnerDraft; showTimeout?: boolean; disabled?: boolean; theme: Theme;
  providerCatalog: ProviderCatalog; onChange(value: RunnerDraft): void;
}) {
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

  return <Divided theme={theme}>
    {models.length > 0 && <SelectRow label={prefix + "模型"} value={custom ? customModelOption : value.model}
      disabled={disabled} options={[
        { value: "default", label: "默认" },
        ...[...modelById.values()].filter(({ id }) => id !== "default" && id !== customModelOption)
          .map((model) => ({ value: model.id, label: model.label + (model.isDefault ? "（默认）" : "") })),
        { value: customModelOption, label: "自定义…" },
      ]} onValueChange={(model) => {
        if (model === customModelOption) {
          setEditingCustom(true);
          if (!custom) onChange({ ...value, model: "", effort: "" });
        } else {
          setEditingCustom(false);
          if (model !== value.model) onChange({ ...value, model, effort: "" });
        }
      }} theme={theme} />}
    {(!models.length || custom) && <InputRow label={models.length ? prefix + "模型名称" : prefix + "模型"}
      initialValue={value.model} error={value.model.trim() ? null : "请填写模型"} onChangeText={(model) => {
        if (models.length) setEditingCustom(true);
        onChange({ ...value, model });
      }} disabled={disabled} theme={theme} stacked />}
    {value.adapter !== "dsh-cli" && value.adapter !== "mock" && <>
      <SelectRow label={prefix + "推理强度"} value={unknownEffort ? "" : value.effort}
        options={[automaticEffort, ...efforts]} disabled={disabled}
        hint={unknownEffort ? "已保存的 " + value.effort + " 不在列表中，不改动会保留" : defaultEffort ? "自动 = " + defaultEffort : undefined}
        onValueChange={(effort) => onChange({ ...value, effort })} theme={theme} />
    </>}
    {showTimeout && <InputRow label={prefix + "超时（秒）"} initialValue={value.timeoutSeconds}
      onChangeText={(timeoutSeconds) => onChange({ ...value, timeoutSeconds })} disabled={disabled} theme={theme} inputWidth={92} />}
  </Divided>;
}

function RunnerEditor({ prefix, value, optional, showTimeout, disabled, providerCatalog, onChange, theme }: {
  prefix: string; value: RunnerDraft | null; optional?: boolean; showTimeout?: boolean; disabled?: boolean; theme: Theme;
  providerCatalog: ProviderCatalog; onChange(value: RunnerDraft | null): void;
}) {
  return <Divided theme={theme}>
    <SelectRow label={prefix + "提供方"} value={value?.adapter ?? ""} disabled={disabled}
      options={optional ? [{ value: "", label: "不使用" }, ...adapters] : adapters}
      onValueChange={(adapter) => {
        if (!adapter) onChange(null);
        else if (adapter !== value?.adapter) onChange({
          adapter, model: adapter === "openai-compatible" ? "" : "default", effort: "",
          timeoutSeconds: value?.timeoutSeconds ?? "600",
        });
      }} theme={theme} />
    {value && <RunnerFields key={value.adapter} prefix={prefix} value={value} showTimeout={showTimeout}
      disabled={disabled} providerCatalog={providerCatalog} onChange={onChange} theme={theme} />}
  </Divided>;
}

export function ConfigUnavailable({ title, loading, error, refresh, theme }: {
  title: string; loading: boolean; error: string | null; refresh(): void; theme: Theme;
}) {
  return <SettingsSection title={title}>
    <SettingsCard>
      <SettingsRow label={loading ? "读取设置中…" : "无法读取设置"} error={error} />
      {!loading && <ActionRow label="重新读取" actionLabel="重试" onPress={refresh} theme={theme} />}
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

const patternText = (patterns: string[]) => patterns.length ? JSON.stringify(patterns) : "";

function CollectForm({ config, host, theme }: { config: EvolverConfig; host: string; theme: Theme }) {
  const initialSources = canonicalOrder(config.sources.enabled, sourceNames);
  const [sources, setSources] = useState(initialSources);
  const [scope, setScope] = useState(config.projects.defaultScope);
  const [denylist, setDenylist] = useState(patternText(config.redaction.denylistPatterns));
  const [globalDenylist, setGlobalDenylist] = useState(patternText(config.redaction.globalDenylistPatterns));
  const save = useAction(useRpc(evolverConfigSaveRpc), { host, success: "已保存" });
  const preview = useAction(useRpc(evolverEvolveDryRunRpc));
  const busy = save.isPending;
  const denylistPatterns = parsePatterns(denylist);
  const globalDenylistPatterns = parsePatterns(globalDenylist);
  const valid = Boolean(denylistPatterns && globalDenylistPatterns);
  const dirty = !same(sources, initialSources) || scope !== config.projects.defaultScope || !valid ||
    !same(denylistPatterns, config.redaction.denylistPatterns) ||
    !same(globalDenylistPatterns, config.redaction.globalDenylistPatterns);
  const ruleCount = config.redaction.denylistPatterns.length + config.redaction.globalDenylistPatterns.length;

  return <SettingsSection title="采集"
    trailing={<SaveButton dirty={dirty} busy={busy} disabled={!valid} theme={theme} onSave={() => {
      if (!denylistPatterns || !globalDenylistPatterns) return;
      save.mutate({ patch: {
        sources: { enabled: sources },
        projects: { defaultScope: scope },
        redaction: { denylistPatterns, globalDenylistPatterns },
      } });
    }} />}>
    <SettingsCard>
      {sourceNames.map((item) => <SettingsSwitch
        key={item}
        label={toolLabels[item]}
        value={sources.includes(item)}
        disabled={busy}
        onValueChange={(enabled) => setSources((old) => sourceNames.filter((entry) => entry === item ? enabled : old.includes(entry)))} />)}
      <SelectRow<EvolutionScope> label="进化范围" value={scope}
        options={scopeOptions} onValueChange={setScope} disabled={busy} theme={theme} />
      <MoreOptions title="脱敏词" summary={ruleCount ? ruleCount + " 条，仅存本机" : "未设置"} defaultOpen={!valid} theme={theme}>
        <InputRow label="通用脱敏词" hint="全局和项目都过滤，如姓名、主机名；用逗号分隔"
          initialValue={denylist} onChangeText={setDenylist} disabled={busy}
          error={denylistPatterns ? null : "格式错误：需为字符串数组"} theme={theme} stacked />
        <InputRow label="全局脱敏词" hint="只过滤全局规则，如公司业务词；用逗号分隔"
          initialValue={globalDenylist} onChangeText={setGlobalDenylist} disabled={busy}
          error={globalDenylistPatterns ? null : "格式错误：需为字符串数组"} theme={theme} stacked />
      </MoreOptions>
      <ActionRow label="预览可采集的会话" hint="只统计，不写入" actionLabel={preview.isPending ? "统计中…" : "预览"}
        disabled={preview.isPending} onPress={() => preview.mutate({})} theme={theme} />
      {preview.data && <Result label="可采集"
        hint={preview.data.ok ? preview.data.sessionsCollected + " 个会话 · " + preview.data.arcsStitched + " 条任务链 · " + preview.data.incidentsCreated + " 个失误" : undefined}
        error={preview.data.error} />}
      {save.data?.error && <Result label="保存失败" error={save.data.error} />}
    </SettingsCard>
  </SettingsSection>;
}

export function CollectSection({ config, host, theme }: { config: EvolverConfig; host: string; theme: Theme }) {
  return <CollectForm key={JSON.stringify([config.sources, config.projects.defaultScope, config.redaction])}
    config={config} host={host} theme={theme} />;
}

function ModelForm({ config, host, providerCatalog, theme }: {
  config: EvolverConfig; host: string; providerCatalog: ProviderCatalog; theme: Theme;
}) {
  const [primary, setPrimary] = useState(() => runnerDraft(config.runner.primary));
  const [fallback, setFallback] = useState(() => config.runner.fallback ? runnerDraft(config.runner.fallback) : null);
  const [reviewer, setReviewer] = useState(() => config.runner.reviewer ? runnerDraft(config.runner.reviewer) : null);
  const save = useAction(useRpc(evolverConfigSaveRpc), { host, success: "已保存" });
  const busy = save.isPending;
  const timeout = Number(primary.timeoutSeconds.trim());
  const valid = [primary, fallback, reviewer].every((value) => !value || value.model.trim()) && Number.isFinite(timeout) && timeout > 0;
  const runner = { primary: runnerPatch(primary), fallback: runnerPatch(fallback), reviewer: runnerPatch(reviewer) };
  const dirty = !same(runner, {
    primary: normalizeRunner(config.runner.primary),
    fallback: normalizeRunner(config.runner.fallback),
    reviewer: normalizeRunner(config.runner.reviewer),
  });
  const summary = "超时 " + (primary.timeoutSeconds.trim() || "?") + " 秒 · 备用" + (fallback ? adapterLabels[fallback.adapter] : "无") +
    " · 复核" + (reviewer ? adapterLabels[reviewer.adapter] : "无");

  return <SettingsSection title="分析模型"
    trailing={<SaveButton dirty={dirty} busy={busy} disabled={!valid} theme={theme} onSave={() => save.mutate({ patch: { runner } })} />}>
    <SettingsCard>
      <RunnerEditor prefix="" value={primary} disabled={busy} providerCatalog={providerCatalog}
        onChange={(value) => { if (value) setPrimary(value); }} theme={theme} />
      <MoreOptions summary={summary} defaultOpen={!(Number.isFinite(timeout) && timeout > 0)} theme={theme}>
        <InputRow label="超时（秒）" initialValue={primary.timeoutSeconds} disabled={busy}
          error={Number.isFinite(timeout) && timeout > 0 ? null : "请输入大于 0 的数字"}
          onChangeText={(timeoutSeconds) => setPrimary((old) => ({ ...old, timeoutSeconds }))} theme={theme} inputWidth={92} />
        <RunnerEditor prefix="备用" value={fallback} optional disabled={busy} providerCatalog={providerCatalog} onChange={setFallback} theme={theme} />
        <RunnerEditor prefix="复核" value={reviewer} optional disabled={busy} providerCatalog={providerCatalog} onChange={setReviewer} theme={theme} />
      </MoreOptions>
      {save.data?.error && <Result label="保存失败" error={save.data.error} />}
    </SettingsCard>
  </SettingsSection>;
}

export function ModelSection({ config, host, providerCatalog, theme }: {
  config: EvolverConfig; host: string; providerCatalog: ProviderCatalog; theme: Theme;
}) {
  return <ModelForm key={JSON.stringify(config.runner)} config={config} host={host} providerCatalog={providerCatalog} theme={theme} />;
}

function PublishForm({ config, host, theme }: { config: EvolverConfig; host: string; theme: Theme }) {
  const initial = { mode: config.publish.mode, autoGitCommitTag: config.publish.autoGitCommitTag, autoGitPush: config.publish.autoGitPush };
  const [publish, setPublish] = useState(initial);
  const save = useAction(useRpc(evolverConfigSaveRpc), { host, success: "已保存" });
  const pushCheck = useAction(useRpc(evolverPushCheckRpc));
  const busy = save.isPending || pushCheck.isPending;
  const dirty = !same(publish, initial);
  const enablingPush = publish.autoGitPush && !config.publish.autoGitPush;
  const pushResult = pushCheck.data?.result;

  return <SettingsSection title="发布"
    trailing={<SaveButton dirty={dirty} busy={save.isPending} disabled={pushCheck.isPending} theme={theme}
      onSave={() => save.mutate(enablingPush ? { patch: { publish }, verifyPush: true } : { patch: { publish } })} />}>
    <SettingsCard>
      <Divided theme={theme}>
        <SelectRow label="新规则生效方式" value={publish.mode} disabled={busy}
          options={[{ value: "auto", label: "自动生效" }, { value: "review", label: "我审批后生效" }]}
          onValueChange={(mode) => setPublish((old) => ({ ...old, mode }))} theme={theme} />
        <SettingsSwitch label="推送到规则仓库"
          hint="其他设备从仓库获取新规则（支持 GitHub、GitLab、自建 Git；开启前会用 git 校验推送权限）"
          value={publish.autoGitPush} disabled={busy}
          onValueChange={(autoGitPush) => setPublish((old) => ({ ...old, autoGitPush, autoGitCommitTag: autoGitPush || old.autoGitCommitTag }))} />
        <SettingsSwitch label="记录版本" hint="每次发布生成版本号，可回滚；推送需要开启"
          value={publish.autoGitCommitTag} disabled={busy}
          onValueChange={(autoGitCommitTag) => setPublish((old) => ({ ...old, autoGitCommitTag, autoGitPush: autoGitCommitTag && old.autoGitPush }))} />
        {(Boolean(config.pack.remoteUrl) || publish.autoGitPush) && <>
          <ActionRow label="推送权限校验" hint="只测试 Git 连通与认证，不更新远端仓库"
            actionLabel={pushCheck.isPending ? "正在测试" : "测试推送"} onPress={() => pushCheck.mutate({})}
            disabled={busy} theme={theme} />
          {pushCheck.data && <Result label={pushResult?.ok ? "推送校验通过" : "推送校验未通过"}
            hint={pushResult?.ok ? pushResult.detail : pushResult?.guidance ?? undefined}
            error={pushCheck.data.error} />}
        </>}
        {save.data?.error && <Result label={enablingPush ? "无法开启自动推送" : "保存失败"} error={save.data.error} />}
      </Divided>
    </SettingsCard>
  </SettingsSection>;
}

export function PublishSection({ config, host, theme }: { config: EvolverConfig; host: string; theme: Theme }) {
  return <PublishForm key={JSON.stringify(config.publish)} config={config} host={host} theme={theme} />;
}

/** Where rules come from, which version is live, and the update actions. */
export function SourceSection({ config, status, host, disabled, theme }: {
  config: EvolverConfig; status?: EvolverStatusResult; host: string; disabled: boolean; theme: Theme;
}) {
  const current = config.pack.remoteUrl;
  const [changeOpen, setChangeOpen] = useState(false);
  const [remoteUrl, setUrl] = useState("");
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [tag, setTag] = useState("");
  const [reason, setReason] = useState("");
  const sync = useAction(useRpc(evolverSyncRpc), {
    host,
    success: (data) => data.skipped ? "已是最新" + (data.version ? " " + data.version : "")
      : "已更新到 " + (data.version ?? "最新版本") + "，部署到 " + data.syncedTargets.length + " 个工具",
  });
  const subscribe = useAction(useRpc(evolverSubscribeRpc), {
    host, success: "已更换来源并完成更新", after: (data) => { if (data.ok) setChangeOpen(false); },
  });
  const rollback = useAction(useRpc(evolverRollbackRpc), {
    host, success: (data) => data.summary || "已回滚", after: (data) => { if (data.ok) setRollbackOpen(false); },
  });
  const busy = disabled || sync.isPending || subscribe.isPending || rollback.isPending;
  const tags = status?.rollbackTags ?? [];
  const selectedTag = tags.includes(tag) ? tag : "";
  const target = tags.length ? selectedTag : tag.trim();
  const version = status?.packVersion
    ? status.packVersion + (status.principleCount || status.skillCount ? " · " + status.principleCount + " 条原则 · " + status.skillCount + " 个技能" : "")
    : "尚未获取";

  return <SettingsSection title="规则来源">
    <SettingsCard>
      <ActionRow label="来源" hint={current ?? "内置默认规则"} actionLabel="更换" disabled={busy}
        onPress={() => { subscribe.reset(); setUrl(current ?? ""); setChangeOpen(true); }} theme={theme} />
      <SettingsRow label="当前版本" hint={version} />
      <SettingsRow label="上次更新" hint={formatTime(status?.lastSyncedAt)} />
      <ButtonRow>
        <ActionButton flex variant="primary" label={sync.isPending ? "检查中…" : "检查更新"} disabled={busy}
          onPress={() => sync.mutate({})} theme={theme} />
        <ActionButton flex label="重新部署" disabled={busy} onPress={() => sync.mutate({ force: true })} theme={theme} />
        <ActionButton flex variant="danger" label="回滚" disabled={busy}
          onPress={() => { rollback.reset(); setTag(""); setReason(""); setRollbackOpen(true); }} theme={theme} />
      </ButtonRow>
      {sync.data?.error && <Result label="更新失败" error={sync.data.error} />}
      {sync.data?.warnings.map((warning, i) => <SettingsRow key={i} label="提示" hint={warning} />)}
    </SettingsCard>

    {changeOpen && <Confirm
      title="更换规则来源"
      note="填写 Git 仓库地址或本机目录。保存后立即从新来源更新。"
      confirmLabel="更换并更新"
      theme={theme}
      busy={subscribe.isPending}
      disabled={!remoteUrl.trim()}
      onClose={() => setChangeOpen(false)}
      onConfirm={() => subscribe.mutate({ remoteUrl: remoteUrl.trim(), installScheduler: false })}>
      <InputRow label="仓库地址或目录" initialValue={current ?? ""} onChangeText={setUrl} disabled={subscribe.isPending} theme={theme} stacked />
      {subscribe.data?.error && <Result label="更换失败" error={subscribe.data.error} />}
    </Confirm>}

    {rollbackOpen && <Confirm
      title="回滚规则版本"
      note={"恢复到 " + (target || "上一个稳定版本") + "，并部署到本机" + (config.publish.autoGitPush ? "，同时推送到规则仓库。" : "。")}
      confirmLabel="回滚"
      danger
      theme={theme}
      busy={rollback.isPending}
      disabled={!reason.trim()}
      onClose={() => setRollbackOpen(false)}
      onConfirm={() => rollback.mutate({ toTag: target || undefined, reason: reason.trim() })}>
      {tags.length
        ? <SelectRow label="回滚到" value={selectedTag} options={[{ label: "上一个稳定版本", value: "" }, ...choice(tags)]}
          onValueChange={setTag} disabled={rollback.isPending} theme={theme} />
        : <InputRow label="回滚到" hint="留空则选上一个稳定版本" initialValue="" onChangeText={setTag} disabled={rollback.isPending} theme={theme} stacked />}
      <InputRow label="原因" hint="必填，会写入版本记录" initialValue="" onChangeText={setReason} disabled={rollback.isPending} theme={theme} stacked />
      {(rollback.data?.error || rollback.error) && <Result label="回滚失败" error={rollback.data?.error ?? String(rollback.error)} />}
    </Confirm>}
  </SettingsSection>;
}

function DeployForm({ config, host, theme }: { config: EvolverConfig; host: string; theme: Theme }) {
  const initialTargets = canonicalOrder(config.targets.enabled, targetNames);
  const [targets, setTargets] = useState(initialTargets);
  const [claudeMode, setClaudeMode] = useState(config.targets.claudeMode);
  const [syncHooks, setSyncHooks] = useState(config.targets.syncHooks);
  const save = useAction(useRpc(evolverConfigSaveRpc), { host, success: "已保存" });
  const busy = save.isPending;
  const dirty = !same(targets, initialTargets) || claudeMode !== config.targets.claudeMode || syncHooks !== config.targets.syncHooks;

  return <SettingsSection title="部署到"
    trailing={<SaveButton dirty={dirty} busy={busy} theme={theme}
      onSave={() => save.mutate({ patch: { targets: { enabled: targets, claudeMode, syncHooks } } })} />}>
    <SettingsCard>
      {targetNames.map((item) => <SettingsSwitch
        key={item}
        label={toolLabels[item]}
        hint={item === "shared-agents" ? "供其他智能体读取的通用目录" : undefined}
        value={targets.includes(item)}
        disabled={busy}
        onValueChange={(enabled) => setTargets((old) => targetNames.filter((entry) => entry === item ? enabled : old.includes(entry)))} />)}
      {targets.includes("claude") && <SelectRow<ClaudeMode> label="Claude Code 写入位置" hint="推荐独立规则文件，避免改写 CLAUDE.md"
        value={claudeMode} disabled={busy}
        options={[{ value: "rules", label: "独立规则文件" }, { value: "claude-md", label: "合并进 CLAUDE.md" }]}
        onValueChange={setClaudeMode} theme={theme} />}
      <SettingsSwitch label="打开软件时检查更新"
        hint={"Paseo、Claude Code、Antigravity 启动时在后台检查，最多每 " + config.pack.syncTtlHours + " 小时一次"}
        value={syncHooks} disabled={busy} onValueChange={setSyncHooks} />
      {save.data?.error && <Result label="保存失败" error={save.data.error} />}
    </SettingsCard>
  </SettingsSection>;
}

export function DeploySection({ config, host, theme }: { config: EvolverConfig; host: string; theme: Theme }) {
  return <DeployForm key={JSON.stringify(config.targets)} config={config} host={host} theme={theme} />;
}
