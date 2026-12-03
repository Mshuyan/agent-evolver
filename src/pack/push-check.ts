import fs from "node:fs";
import { expandTilde, type EvolverPaths } from "../paths.js";
import type { EvolverConfig } from "../types.js";
import {
  gitHasCommits,
  gitHasRemote,
  isGitRepo,
  nonInteractivePushEnv,
  resolveGitRemote,
  runGit,
} from "../utils/git.js";

export const DEFAULT_PUSH_PROBE_TIMEOUT_MS = 12_000;

export type PushRemoteProtocol = "https" | "ssh" | "local" | "other";

export type PushReadinessCode =
  | "ok"
  | "ok_behind"
  | "no_remote"
  | "no_repo"
  | "no_commits"
  | "auth_required"
  | "permission_denied"
  | "host_key"
  | "network"
  | "timeout"
  | "error";

export interface PushReadinessResult {
  ok: boolean;
  code: PushReadinessCode;
  protocol: PushRemoteProtocol;
  remoteDisplay: string | null;
  branch: string;
  detail: string;
  guidance: string | null;
}

export interface PushReadinessOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  runPushDryRun?: (args: {
    repoDir: string;
    destination: string;
    refspec: string;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
  }) => void;
}

/** Strip embedded URL credentials, Bearer headers, and common VCS tokens before surfacing messages. */
export function redactRemoteText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s?#]+)@/gi, "$1***@")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)[?#]\S*/gi, "$1")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***")
    .replace(/\b(?:(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]+|glpat-[A-Za-z0-9._-]+)\b/g, "***");
}

const scpRemote = /^(?:[^/\\:\s@]+@)?(\[[^\]\s]+\]|[^/\\:\s@]+):[^:].*$/;

export function detectRemoteProtocol(remote: string): PushRemoteProtocol {
  const trimmed = remote.trim();
  if (/^https?:\/\//i.test(trimmed)) return "https";
  if (/^ssh:\/\//i.test(trimmed)) return "ssh";
  if (/^file:\/\//i.test(trimmed) || /^(?:[a-z]:[\\/]|[\\/]{1,2}|\.\.?[\\/])/i.test(trimmed) || fs.existsSync(trimmed)) {
    return "local";
  }
  return !trimmed.includes("://") && scpRemote.test(trimmed) ? "ssh" : "other";
}

function extractHost(remote: string): string | null {
  const trimmed = remote.trim();
  if (/^(?:https?|ssh):\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname || null;
    } catch {
      return null;
    }
  }
  return scpRemote.exec(trimmed)?.[1] ?? null;
}

function asErrorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function refExists(repoDir: string, ref: string): boolean {
  if (!ref.startsWith("refs/")) return false;
  try {
    runGit(["rev-parse", "--verify", ref], { cwd: repoDir });
    return true;
  } catch {
    return false;
  }
}

function remoteDisplayUrl(repoDir: string, destination: string): string {
  if (/[/:\\]/.test(destination)) return destination;
  try {
    const url = runGit(["remote", "get-url", "--push", "--", destination], { cwd: repoDir });
    return url || destination;
  } catch {
    return destination;
  }
}

function classifyPushError(
  error: unknown,
  ctx: {
    protocol: PushRemoteProtocol;
    remoteDisplay: string;
    branch: string;
    host: string | null;
    timeoutMs: number;
  }
): PushReadinessResult {
  const err = error as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
  };
  const { protocol, remoteDisplay, branch, host, timeoutMs } = ctx;
  const verifyCmd = "agent-evolver config --check-push";

  if (err?.code === "ETIMEDOUT" || (err?.killed === true && (err?.signal === "SIGTERM" || err?.signal === "SIGKILL"))) {
    return {
      ok: false,
      code: "timeout",
      protocol,
      remoteDisplay,
      branch,
      detail: `非交互推送校验超时（${timeoutMs}ms，${remoteDisplay}）`,
      guidance: `请检查本机到 ${host ?? "远端仓库"} 的网络连接、代理或 SSH 连接配置后，运行 ${verifyCmd} 验证。`,
    };
  }

  const rawText = [
    asErrorText(err?.stderr),
    asErrorText(err?.stdout),
    error instanceof Error ? error.message : String(error),
  ]
    .filter(Boolean)
    .join("\n");
  // Decode Git diagnostics internally; never copy raw subprocess output into the result.
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(rawText)) {
    return {
      ok: false,
      code: "host_key",
      protocol,
      remoteDisplay,
      branch,
      detail: `SSH 主机指纹校验失败（${remoteDisplay}）`,
      guidance: `本机尚未信任 ${host ?? "远端主机"} 的 SSH 主机指纹。请确认指纹并将主机公钥写入 ~/.ssh/known_hosts，随后运行 ${verifyCmd} 验证。`,
    };
  }

  if (
    /could not read Username|could not read Password|terminal prompts disabled|Authentication failed|Invalid username or (?:password|token)|HTTP Basic:\s*Access denied|Permission denied \(publickey|No more authentication methods|anonymous access|returned error:\s*401|Logon failed|Prompting disabled/i.test(
      rawText
    )
  ) {
    const guidance =
      protocol === "ssh"
        ? `当前仓库缺少可用的非交互 SSH 认证。请在 ${host ?? "远端 Git 平台"} 配置本机 SSH 公钥（或为该仓库添加有写入权限的 Deploy Key），并确保非交互 SSH 可直接使用（如 ssh-agent、~/.ssh/config 或免密专用密钥）。完成后请运行 ${verifyCmd} 验证。`
        : `当前仓库缺少无交互 Git 推送凭据。请在 ${host ?? "Git 托管平台"}（支持 GitHub、GitLab、Gitea 及自建 Git）创建仅授权该规则仓库读写权限的访问令牌，并通过 git credential.helper 保存（或改用 SSH 仓库地址与密钥）。完成后请运行 ${verifyCmd} 验证。`;
    return {
      ok: false,
      code: "auth_required",
      protocol,
      remoteDisplay,
      branch,
      detail: `无交互 Git 推送认证未就绪（${remoteDisplay}）`,
      guidance,
    };
  }

  if (
    /Permission to .+ denied|not allowed to push|returned error:\s*403|Repository not found|does not appear to be a git repository|Could not read from remote repository|access denied or repository not exported/i.test(
      rawText
    )
  ) {
    return {
      ok: false,
      code: "permission_denied",
      protocol,
      remoteDisplay,
      branch,
      detail: `远端仓库拒绝写入或不存在（${remoteDisplay}）`,
      guidance: `已连接远端但没有写权限或仓库地址不可达。请检查仓库地址并确认当前 Git 凭据或 SSH 密钥具备写入权限，然后运行 ${verifyCmd} 验证。`,
    };
  }

  if (/\[rejected\].*\((?:non-fast-forward|fetch first)\)/i.test(rawText)) {
    return {
      ok: true,
      code: "ok_behind",
      protocol,
      remoteDisplay,
      branch,
      detail: `dry-run 连通与认证校验通过，远端分支已有新提交（${remoteDisplay} -> ${branch}）。未更新远端，实际推送仍受服务端规则限制。`,
      guidance: null,
    };
  }

  if (
    /Could not resolve host|Connection refused|Connection timed out|Network is unreachable|Failed to connect to|SSL certificate problem|unable to access|Connection reset|Connection closed by/i.test(
      rawText
    )
  ) {
    return {
      ok: false,
      code: "network",
      protocol,
      remoteDisplay,
      branch,
      detail: `无法连接到远端 Git 仓库（${remoteDisplay}）`,
      guidance: `请检查网络连接、DNS、代理或 TLS 证书设置后，运行 ${verifyCmd} 验证。`,
    };
  }

  return {
    ok: false,
    code: "error",
    protocol,
    remoteDisplay,
    branch,
    detail: `Git 返回了无法分类的推送校验错误（${remoteDisplay}）`,
    guidance: "请检查规则仓库及远端配置，也可在本机规则仓库用 git push --dry-run --no-verify 查看 Git 原始诊断。",
  };
}

/** Verify with Git dry-run that non-interactive push works for the configured pack remote. */
export function checkPackPushReadiness(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: PushReadinessOptions
): PushReadinessResult {
  const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
  const branch = config.pack.branch?.trim() || "main";
  const configured = config.pack.remoteUrl?.trim() || "";
  const repoExists = isGitRepo(packDir);
  const hasOrigin = repoExists && gitHasRemote(packDir, "origin");

  if (!configured && !hasOrigin) {
    return {
      ok: false,
      code: "no_remote",
      protocol: "other",
      remoteDisplay: null,
      branch,
      detail: "尚未配置远端规则仓库（remoteUrl / origin）",
      guidance: "请先在「规则来源」配置远端 Git 仓库地址（支持 GitHub、GitLab、Gitea 或自建 Git），再开启推送。",
    };
  }

  if (!repoExists) {
    const resolved = configured ? resolveGitRemote(configured) : "";
    return {
      ok: false,
      code: "no_repo",
      protocol: configured ? detectRemoteProtocol(configured) : "other",
      remoteDisplay: resolved ? redactRemoteText(resolved) : null,
      branch,
      detail: `本地规则仓库尚未初始化：${packDir}`,
      guidance: "请先完成规则同步或初始化本地规则仓库，再开启推送。",
    };
  }

  const destination = resolveGitRemote(configured || "origin");
  if (!/[/:\\]/.test(destination) && !gitHasRemote(packDir, destination)) {
    const safeDestination = redactRemoteText(destination);
    return {
      ok: false,
      code: "no_remote",
      protocol: "other",
      remoteDisplay: safeDestination,
      branch,
      detail: `Git 远端未配置：${safeDestination}`,
      guidance: "请先在「规则来源」配置有效的远端 Git 仓库地址，再开启推送。",
    };
  }

  const remoteTarget = remoteDisplayUrl(packDir, destination);
  const protocol = detectRemoteProtocol(remoteTarget);
  const remoteDisplay = redactRemoteText(remoteTarget);
  const host = protocol === "https" || protocol === "ssh" ? extractHost(remoteDisplay) : null;

  const srcRef = refExists(packDir, `refs/heads/${branch}`)
    ? `refs/heads/${branch}`
    : gitHasCommits(packDir)
      ? "HEAD"
      : null;

  if (!srcRef) {
    return {
      ok: false,
      code: "no_commits",
      protocol,
      remoteDisplay,
      branch,
      detail: "本地规则仓库尚无任何提交，无法校验推送",
      guidance: "请先完成规则同步或至少一次提交后再测试推送。",
    };
  }

  const timeoutMs = Math.max(1, opts?.timeoutMs ?? DEFAULT_PUSH_PROBE_TIMEOUT_MS);
  // Classifiers below depend on Git's stable English transport diagnostics.
  const env = { ...nonInteractivePushEnv(opts?.env), LC_ALL: "C" };
  const refspec = `${srcRef}:refs/heads/${branch}`;

  try {
    if (opts?.runPushDryRun) {
      opts.runPushDryRun({ repoDir: packDir, destination, refspec, timeoutMs, env });
    } else {
      runGit(["push", "--dry-run", "--no-verify", "--", destination, refspec], {
        cwd: packDir,
        timeoutMs,
        env,
      });
    }
    return {
      ok: true,
      code: "ok",
      protocol,
      remoteDisplay,
      branch,
      detail: `dry-run 连通与认证校验通过（${remoteDisplay} -> ${branch}）。未更新远端，实际推送仍受服务端规则限制。`,
      guidance: null,
    };
  } catch (error) {
    return classifyPushError(error, {
      protocol,
      remoteDisplay,
      branch,
      host,
      timeoutMs,
    });
  }
}
