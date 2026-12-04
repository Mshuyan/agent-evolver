import { z } from "zod";
import { evolverConfigSaveRpc, evolverCredentialsRpc, evolverHttpsCredentialWriteRpc, evolverRollbackRpc, pushCheckSchema } from "../shared/contracts.ts";
import { privateRuleUrl, rollbackPreviewSchema, rolePreviewSchema, sourcePreviewSchema } from "../shared/sync-model.ts";
import { isRecord, readLooseConfig } from "./bridge-fs.ts";
import { cliFlag, resolveDataHome, runCliJson } from "./cli-process.ts";
import { getCoreCapabilities, parsePluginConfig, saveEvolverConfig } from "./control-plane.ts";
import { cleanDetail } from "./core-lifecycle.ts";
import type { EvolverBridgeOptions } from "./types.ts";

type ConfigInput = z.input<typeof evolverConfigSaveRpc.input>;
type ConfigResult = z.output<typeof evolverConfigSaveRpc.output>;
type RollbackInput = z.input<typeof evolverRollbackRpc.input>;
type RollbackResult = z.output<typeof evolverRollbackRpc.output>;
type CredentialsInput = z.input<typeof evolverCredentialsRpc.input>;
type CredentialsResult = z.output<typeof evolverCredentialsRpc.output>;
type HttpsInput = z.input<typeof evolverHttpsCredentialWriteRpc.input>;

const upgrade = "当前核心不支持规则仓库同步配置，请先升级核心。";
const detail = (error: unknown) => cleanDetail(error instanceof Error ? error.message : String(error));
const object = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error("核心未返回预期结果");
  return value;
};
const loadV2 = async (opts: EvolverBridgeOptions) => {
  const config = parsePluginConfig(await runCliJson(["config", "--sync-model"], opts));
  if (config.schemaVersion !== 2 || !config.syncModel) throw new Error("核心未返回新版同步设置");
  return config;
};
const rebaseTimeout = (opts: EvolverBridgeOptions) => ({ ...opts, timeoutMs: opts.timeoutMs ?? 15 * 60_000 });
const credentialMode = z.strictObject({ mode: z.enum(["system", "managed"]) });
const credentialPatch = z.strictObject({ https: credentialMode.optional(), ssh: credentialMode.optional() });
const bindSource = (source: string) => {
  if (privateRuleUrl(source)) throw new Error("仓库地址不能包含凭据或查询参数。");
  return cliFlag("--expect-source", source);
};

async function editRuleSource(input: Extract<ConfigInput, { source: unknown }>, opts: EvolverBridgeOptions): Promise<ConfigResult> {
  const { remoteUrl, branch } = input.source;
  if (!branch.trim() || branch.startsWith("-") || remoteUrl?.startsWith("-") || remoteUrl && privateRuleUrl(remoteUrl)) {
    throw new Error("请输入不含凭据或查询参数的仓库地址和有效分支名。访问令牌请在凭据区填写。");
  }
  let confirmation = input.confirmation;
  if (!confirmation) {
    const current = await loadV2(opts);
    if (current.pack.remoteUrl === remoteUrl && current.pack.branch === branch) return { ok: true, config: current, error: null };
    if (!current.syncModel?.pull.enabled) {
      return saveEvolverConfig({ patch: { syncModel: {}, pack: { remoteUrl, branch } } }, opts);
    }
  }
  if (!remoteUrl) throw new Error("请先关闭拉取，再清除仓库地址。");
  const args = ["subscribe", cliFlag("--branch", branch)];
  if (!confirmation) {
    const preview = sourcePreviewSchema.parse(await runCliJson([...args, "--preview", "--", remoteUrl], opts));
    if (preview.confirmRequired) return { ok: true, config: null, preview, error: null };
    confirmation = preview.confirmation;
  }
  const raw = object(await runCliJson([...args, cliFlag("--confirm", confirmation), "--", remoteUrl], rebaseTimeout(opts)));
  const sourceStatus = raw.status;
  if (sourceStatus !== "connected" && sourceStatus !== "waiting-for-initialization" && sourceStatus !== "pending-conflict") {
    throw new Error("核心未确认规则来源已切换");
  }
  const recoveryId = typeof raw.recoveryId === "string" ? raw.recoveryId : undefined;
  if (sourceStatus === "pending-conflict") return { ok: false, config: null, sourceStatus, recoveryId,
    error: "规则存在冲突，核心将继续尝试合并。当前仓库设置尚未切换。" };
  return { ok: true, config: null, sourceStatus, recoveryId, error: null };
}

export async function saveEvolverPluginConfig(input: ConfigInput, opts: EvolverBridgeOptions = {}): Promise<ConfigResult> {
  try {
    const v2 = (await getCoreCapabilities(opts))?.syncModel === 1;
    if ("source" in input) {
      if (!v2) throw new Error(upgrade);
      return await editRuleSource(input, opts);
    }
    const { patch } = input;
    const pack = isRecord(patch.pack) ? patch.pack : undefined;
    const publish = isRecord(patch.publish) ? patch.publish : undefined;
    const targets = isRecord(patch.targets) ? patch.targets : undefined;
    const schedule = isRecord(patch.schedule) ? patch.schedule : undefined;
    if (input.verifyPush !== undefined || ("pack" in patch && (!pack || Object.keys(pack).some(key => key !== "credentials"))) ||
        (publish && ("autoGitPush" in publish || "autoGitCommitTag" in publish)) || (targets && "syncHooks" in targets)) {
      throw new Error("规则来源、同步角色和仓库凭据必须使用核心页的对应设置。");
    }
    if (pack && !credentialPatch.safeParse(pack.credentials).success) throw new Error("仓库认证配置只接受系统或托管模式，不接受凭据内容。");
    if (!v2) {
      const stored = readLooseConfig(resolveDataHome(opts.evolverHome));
      if (stored.corrupt || (stored.config?.schemaVersion ?? 1) !== 1 || "syncModel" in patch || pack || (schedule && "syncCron" in schedule) ||
          input.rolePreview || input.confirmation || input.roleChoice) throw new Error(upgrade);
      return await saveEvolverConfig(input, opts);
    }
    if (input.reloadScheduler && (schedule && "syncCron" in schedule)) {
      // A v2 frequency change already refreshes the existing task without enabling missing or disabled tasks.
      throw new Error("请通过规则同步设置修改拉取频率。");
    }
    const modelPatch = isRecord(patch.syncModel) ? patch.syncModel : null;
    const requested = { ...patch, syncModel: patch.syncModel ?? {} };
    const args = ["config", "--patch", JSON.stringify(requested)];
    const checkingRole = isRecord(modelPatch?.evolve) && modelPatch.evolve.enabled === false &&
      (!isRecord(modelPatch.pull) || modelPatch.pull.enabled !== false);
    if (Boolean(input.roleChoice) !== Boolean(input.confirmation) || input.rolePreview && input.confirmation) {
      throw new Error("仅拉取确认必须使用核心给出的预览和明确选择。");
    }
    if (!input.confirmation && (input.rolePreview || checkingRole)) {
      const raw = object(await runCliJson([...args, "--preview"], opts));
      if (raw.status !== "role-preview" || typeof raw.confirmRequired !== "boolean") throw new Error("核心未返回角色预览");
      if (raw.confirmRequired) {
        const generation = object(raw.localGeneration);
        const preview = rolePreviewSchema.parse({ ...raw, localGeneration: {
          commits: Array.isArray(generation.commits) ? generation.commits.length : undefined,
          pendingPublication: typeof generation.pendingPublication === "string",
          reviews: Array.isArray(generation.reviews) ? generation.reviews.length : undefined,
          worktree: generation.worktree,
        } });
        return { ok: true, config: null, preview, error: null };
      }
    }
    if (input.roleChoice && input.confirmation) args.push(cliFlag("--role-choice", input.roleChoice), cliFlag("--confirm", input.confirmation));
    if (input.reloadScheduler) args.push("--reload-scheduler");
    return { ok: true, config: parsePluginConfig(await runCliJson(args, rebaseTimeout(opts))), error: null };
  } catch (error) {
    return { ok: false, config: null, error: detail(error) };
  }
}

export async function runEvolverReleaseRollback(input: RollbackInput, opts: EvolverBridgeOptions = {}): Promise<RollbackResult> {
  try {
    if ((await getCoreCapabilities(opts))?.syncModel !== 1) throw new Error(upgrade);
    const args = input.projectId ? ["project", "rollback", cliFlag("--project", input.projectId)] : ["rollback"];
    args.push(input.operation === "revert" ? cliFlag("--revert", input.revertTag) : cliFlag("--to", input.toTag));
    if (input.operation === "preview") {
      const preview = rollbackPreviewSchema.parse(await runCliJson([...args, "--preview"], opts));
      if (!(input.projectId ? preview.current : preview.head)) throw new Error("核心未返回预览绑定的当前版本");
      return { ok: true, summary: "已列出受影响的发布", preview, error: null };
    }
    args.push(cliFlag("--reason", input.reason));
    if (input.operation === "restore") {
      if (!input.projectId) {
        if (!input.expectedHead) throw new Error("整体恢复必须使用已确认的本机提交预览。");
        args.push(cliFlag("--expect-head", input.expectedHead));
      }
      args.push(cliFlag("--expect-preview", input.confirmation));
    }
    const raw = object(await runCliJson(args, rebaseTimeout(opts)));
    if (raw.pending === true) return { ok: false, summary: "撤销冲突待自动重试", error: "尚未完成撤销或部署。" };
    const rollback = input.projectId ? raw : object(raw.rollback);
    const synced = input.projectId ? {} : object(raw.synced);
    const rolledBackTo = input.projectId ? rollback.restoredFromVersion : rollback.restoredFromTag;
    if (typeof rolledBackTo !== "string") throw new Error("核心未返回撤销的发布");
    const warnings = Array.isArray(synced.warnings) ? synced.warnings.filter((item): item is string => typeof item === "string").map(item => cleanDetail(item)) : [];
    const publication = isRecord(raw.push) ? raw.push : null;
    if (Array.isArray(publication?.warnings)) warnings.push(...publication.warnings.filter((item): item is string => typeof item === "string").map(item => cleanDetail(item)));
    const incomplete = Array.isArray(synced.incompleteTargets) ? synced.incompleteTargets.length : 0;
    const ok = incomplete === 0 && !(publication && raw.pushed !== true && warnings.length);
    const summary = (input.operation === "revert" ? "已在本机撤销 " : "已在本机恢复到 ") + rolledBackTo +
      (raw.pushed === true ? " · 已推送" : "") + (typeof rollback.newVersion === "string" ? " · 新版本 " + rollback.newVersion : "");
    return { ok, rolledBackTo, summary, warnings, error: incomplete ? "已产生撤销提交，但部分部署未完成。" : ok ? null : "本机已应用，但推送尚未确认。" };
  } catch (error) {
    return { ok: false, summary: "撤销未确认完成", error: detail(error) };
  }
}

export async function writeEvolverHttpsCredential(input: HttpsInput, opts: EvolverBridgeOptions = {}) {
  try {
    if ((await getCoreCapabilities(opts))?.syncModel !== 1) return { ok: false, error: upgrade };
    const result = object(await runCliJson(["credentials", "https", "store", bindSource(input.source)], {
      ...opts, sensitiveStdin: JSON.stringify({ username: input.username, token: input.token }),
    }));
    return result.configured === true ? { ok: true, error: null } : { ok: false, error: "核心未确认凭据已保存。" };
  } catch {
    // Never echo raw child errors, RPC input validation details, or stdout on the secret-bearing route.
    return { ok: false, error: "未能保存 HTTPS 凭据。请核对仓库地址、认证模式和本机凭据助手。" };
  }
}

export async function manageEvolverCredentials(input: CredentialsInput, opts: EvolverBridgeOptions = {}): Promise<CredentialsResult> {
  try {
    if ((await getCoreCapabilities(opts))?.syncModel !== 1) throw new Error(upgrade);
    const args = ["credentials", ...(input.action === "test" ? ["test"]
      : input.action.startsWith("https-") ? ["https", input.action.slice(6)] : ["ssh", input.action.slice(4)])];
    if ("source" in input) args.push(bindSource(input.source));
    if (input.action === "ssh-select") args.push("--", input.publicKeyPath);
    if (input.action === "ssh-trust-host" && input.fingerprint) args.push(input.fingerprint);
    const raw = object(await runCliJson(args, { ...opts, allowNonZeroJson: input.action === "test" }));
    let result: CredentialsResult;
    if (input.action === "test") {
      const pushCheck = pushCheckSchema.safeParse(raw).data;
      const ok = raw.ok === true;
      result = { ok, pushCheck, testStatus: typeof raw.status === "string" ? raw.status : undefined,
        error: ok ? null : pushCheck?.detail ?? "仓库访问检测未通过。" };
    } else if (input.action === "ssh-inspect-host") {
      result = { ok: true, host: raw as CredentialsResult["host"], error: null };
    } else {
      result = { ok: true, status: { ...raw, configured: raw.configured === true || typeof raw.publicKey === "string" ||
        input.action === "ssh-trust-host" }, error: null };
    }
    return evolverCredentialsRpc.output.parse(result);
  } catch (error) {
    return { ok: false, error: detail(error) };
  }
}
