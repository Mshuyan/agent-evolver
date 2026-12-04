import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import {
  evolverConfigSaveRpc, evolverEvolveDryRunRpc,
  runnerAdapterSchema, sourceNames, targetNames,
  type EvolverConfig, type ProviderCatalog,
} from "../../shared/contracts.ts";
import {
  ActionRow, choice, Divided, InputRow, MoreOptions, Result, SaveButton, SelectRow, useAction, type Theme,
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
  const [mode, setMode] = useState(config.publish.mode);
  const save = useAction(useRpc(evolverConfigSaveRpc), { host, success: "已保存" });
  return <SettingsSection title="进化结果生效方式"
    trailing={<SaveButton dirty={mode !== config.publish.mode} busy={save.isPending} theme={theme}
      onSave={() => save.mutate({ patch: { publish: { mode } } })} />}>
    <SettingsCard>
      <SelectRow<"auto" | "review"> label="本机生效方式" value={mode} disabled={save.isPending}
        hint="只决定进化结果何时在本机生效，已生效的规则不再另行审批推送"
        options={[{ value: "auto", label: "自动生效" }, { value: "review", label: "审核后生效" }]}
        onValueChange={setMode} theme={theme} />
      {save.data?.error && <Result label="保存失败" error={save.data.error} />}
    </SettingsCard>
  </SettingsSection>;
}

export function PublishSection({ config, host, theme }: { config: EvolverConfig; host: string; theme: Theme }) {
  return <PublishForm key={config.publish.mode} config={config} host={host} theme={theme} />;
}

function DeployForm({ config, host, theme }: { config: EvolverConfig; host: string; theme: Theme }) {
  const initialTargets = canonicalOrder(config.targets.enabled, targetNames);
  const [targets, setTargets] = useState(initialTargets);
  const [claudeMode, setClaudeMode] = useState(config.targets.claudeMode);
  const save = useAction(useRpc(evolverConfigSaveRpc), { host, success: "已保存" });
  const busy = save.isPending;
  const dirty = !same(targets, initialTargets) || claudeMode !== config.targets.claudeMode;

  return <SettingsSection title="部署到工具"
    trailing={<SaveButton dirty={dirty} busy={busy} theme={theme}
      onSave={() => save.mutate({ patch: { targets: { enabled: targets, claudeMode } } })} />}>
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
      {save.data?.error && <Result label="保存失败" error={save.data.error} />}
    </SettingsCard>
  </SettingsSection>;
}

export function DeploySection({ config, host, theme }: { config: EvolverConfig; host: string; theme: Theme }) {
  return <DeployForm key={JSON.stringify(config.targets)} config={config} host={host} theme={theme} />;
}
