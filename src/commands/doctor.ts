import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { loadDeployments } from "../collect/attribution.js";
import { getGlobalDenylistPatterns, loadConfig } from "../config.js";
import { pendingRuleConflictStatus } from "../sync/conflict-state.js";
import { withPackReconcileLock } from "../sync/reconcile.js";
import { describeRunnerFailure } from "../evolve/runner-diagnostics.js";
import { lintPack } from "../pack/lint.js";
import { lintProjectPack } from "../pack/project-pack.js";
import { checkPackPushReadiness, DEFAULT_PUSH_PROBE_TIMEOUT_MS } from "../pack/push-check.js";
import type { EvolverPaths } from "../paths.js";
import { expandTilde, resolveProjectRepoPaths } from "../paths.js";
import { checkSchedulerHealth, refreshSchedulerOnDrift, type SchedulerHealthOptions } from "../sync/scheduler.js";
import { readAppliedRuleChange } from "../sync/rule-publication.js";
import type { EvolverConfig, SyncState } from "../types.js";
import { readJson } from "../utils/fs.js";
import { execCliSync, findExecutable } from "../utils/proc.js";
import { readRunLogs } from "../utils/run-log.js";

export const DEFAULT_TOOL_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_RUNNER_PROBE_TIMEOUT_MS = 15_000;

export interface DoctorOptions {
  toolTimeoutMs?: number;
  runnerTimeoutMs?: number;
  pushTimeoutMs?: number;
  skipPushCheck?: boolean;
  skipSchedulerRefresh?: boolean;
  scheduler?: SchedulerHealthOptions;
  pathEnv?: string;
}

export type CommandProbeResult =
  | { state: "ok"; executable: string; version: string | null }
  | { state: "not_found" }
  | { state: "timeout"; executable: string; timeoutMs: number }
  | { state: "error"; executable: string; reason: string };

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail" | "info";
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

function firstNonEmptyLine(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line) return line;
  }
  return null;
}

function formatProbeError(error: unknown): { timeout: boolean; reason: string } {
  const err = error as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
    status?: unknown;
    stderr?: unknown;
    message?: unknown;
  };
  if (err?.code === "ETIMEDOUT" || (err?.killed === true && (err?.signal === "SIGTERM" || err?.signal === "SIGKILL"))) {
    return { timeout: true, reason: "timed out" };
  }
  const stderrText =
    typeof err?.stderr === "string"
      ? err.stderr
      : Buffer.isBuffer(err?.stderr)
        ? err.stderr.toString("utf8")
        : "";
  const stderrLine = firstNonEmptyLine(stderrText)?.slice(0, 160);
  if (typeof err?.status === "number") {
    return {
      timeout: false,
      reason: stderrLine ? `exit ${err.status}: ${stderrLine}` : `exit ${err.status}`,
    };
  }
  if (stderrLine) return { timeout: false, reason: stderrLine };
  if (typeof err?.code === "string" && err.code.trim()) {
    return { timeout: false, reason: err.code.trim() };
  }
  const messageLine = firstNonEmptyLine(error instanceof Error ? error.message : String(error))?.slice(0, 160);
  return { timeout: false, reason: messageLine ?? "unknown error" };
}

/** Resolve a CLI executable on PATH first, then probe its version with distinct timeout/error states. */
export function probeCommand(
  cmd: string,
  opts?: { args?: string[]; timeoutMs?: number; pathEnv?: string }
): CommandProbeResult {
  const executable = findExecutable(cmd, opts?.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : undefined);
  if (!executable) return { state: "not_found" };
  const timeoutMs = Math.max(1, opts?.timeoutMs ?? DEFAULT_TOOL_PROBE_TIMEOUT_MS);
  try {
    const stdout = execCliSync(executable, opts?.args ?? ["--version"], {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { state: "ok", executable, version: firstNonEmptyLine(stdout) };
  } catch (error) {
    const formatted = formatProbeError(error);
    if (formatted.timeout) {
      return { state: "timeout", executable, timeoutMs };
    }
    return { state: "error", executable, reason: formatted.reason };
  }
}

function buildCommandCheck(
  name: string,
  probe: CommandProbeResult,
  spec: {
    cmd: string;
    subject: string;
    failStatus: DoctorCheck["status"];
    missingDetail: string;
    okDetail: (result: Extract<CommandProbeResult, { state: "ok" }>) => string;
    trailingNote?: string;
  }
): DoctorCheck {
  if (probe.state === "ok") {
    return { name, status: "ok", detail: spec.okDetail(probe) };
  }
  if (probe.state === "not_found") {
    return { name, status: spec.failStatus, detail: spec.missingDetail };
  }
  if (probe.state === "timeout") {
    const base = `${spec.subject} found at ${probe.executable}, but "${spec.cmd} --version" timed out after ${probe.timeoutMs}ms`;
    return {
      name,
      status: spec.failStatus,
      detail: spec.trailingNote ? `${base} (${spec.trailingNote})` : base,
    };
  }
  const reason = spec.trailingNote ? `${probe.reason}; ${spec.trailingNote}` : probe.reason;
  return {
    name,
    status: spec.failStatus,
    detail: `${spec.subject} found at ${probe.executable}, but "${spec.cmd} --version" failed (${reason})`,
  };
}

function hasManagedBlock(filePath: string): boolean {
  try {
    return (
      fs.existsSync(filePath) &&
      fs.readFileSync(filePath, "utf8").includes("AGENT-METHODOLOGY:BEGIN")
    );
  } catch {
    return false;
  }
}

export async function runDoctor(
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: DoctorOptions
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const toolTimeoutMs = opts?.toolTimeoutMs ?? DEFAULT_TOOL_PROBE_TIMEOUT_MS;
  const runnerTimeoutMs = opts?.runnerTimeoutMs ?? DEFAULT_RUNNER_PROBE_TIMEOUT_MS;

  // 1. Node 24 runtime & builtins
  const major = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node-runtime",
    status: major >= 24 ? "ok" : "fail",
    detail: `Node ${process.version}, zstdDecompressSync=${typeof zlib.zstdDecompressSync}`,
  });

  try {
    await import("node:sqlite");
    checks.push({
      name: "node-sqlite",
      status: "ok",
      detail: "node:sqlite built-in available",
    });
  } catch (err) {
    checks.push({
      name: "node-sqlite",
      status: "warn",
      detail: `node:sqlite unavailable: ${(err as Error).message}`,
    });
  }

  // 2. Git & CLI tools
  checks.push(
    buildCommandCheck("git", probeCommand("git", { timeoutMs: toolTimeoutMs, pathEnv: opts?.pathEnv }), {
      cmd: "git",
      subject: "git",
      failStatus: "fail",
      missingDetail: "git not found",
      okDetail: (result) => result.version ?? result.executable,
    })
  );

  checks.push(
    buildCommandCheck("zstd-fallback", probeCommand("zstd", { timeoutMs: toolTimeoutMs, pathEnv: opts?.pathEnv }), {
      cmd: "zstd",
      subject: "zstd",
      failStatus: "info",
      missingDetail: "zstd CLI missing (pure-Node multi-frame decoder active)",
      okDetail: (result) => result.version ?? result.executable,
      trailingNote: "pure-Node multi-frame decoder active",
    })
  );

  // 3. Config & pack repository
  const hasConfig = fs.existsSync(paths.configFile);
  checks.push({
    name: "config",
    status: hasConfig ? "ok" : "info",
    detail: hasConfig
      ? `Loaded ${paths.configFile}; runner=${config.runner.primary.adapter}/${config.runner.primary.model}`
      : `Not initialized yet (${paths.configFile} absent; using defaults)`,
  });

  const packRepo = expandTilde(config.pack.localRepo, paths.homeDir);
  if (fs.existsSync(packRepo)) {
    const lint = lintPack(packRepo, {
      extraDenylist: getGlobalDenylistPatterns(config),
    });
    checks.push({
      name: "pack-lint",
      status: lint.ok ? "ok" : "fail",
      detail: lint.ok
        ? `Pack valid (${lint.stats.principleCount} principles, ${lint.stats.chineseChars} Chinese chars, ${lint.stats.skillCount} skills)`
        : `${lint.issues.length} lint issue(s): ${lint.issues[0]?.message ?? ""}`,
    });
  } else {
    checks.push({
      name: "pack-repo",
      status: "info",
      detail: `No local pack repo at ${packRepo} yet`,
    });
  }

  if (config.publish.autoGitPush && !opts?.skipPushCheck) {
    const push = checkPackPushReadiness(config, paths, {
      timeoutMs: opts?.pushTimeoutMs ?? DEFAULT_PUSH_PROBE_TIMEOUT_MS,
    });
    checks.push({
      name: "pack-push",
      status: push.ok ? "ok" : "warn",
      detail: push.guidance ? `${push.detail}。${push.guidance}` : push.detail,
    });
  }

  // 4. Sync & deployment state
  const pending = pendingRuleConflictStatus(paths);
  if (pending.length) checks.push({ name: "pending-rule-conflicts", status: "warn",
    detail: "Rule conflicts pending automatic retry: " + pending.map(({ kind, recoveryId }) => kind + " (" + recoveryId + ")").join(", ") });
  const publication = readAppliedRuleChange(paths);
  if (publication) checks.push({ name: "pending-rule-publication", status: "info",
    detail: publication.release?.branchConfirmed ? "Branch confirmed; tag pending automatic retry: " + publication.release.tag
      : "Applied local rules pending publication" });
  const lastRunnerFailure = readRunLogs(paths, { limit: 1, runnerFailure: true }).entries[0];
  if (lastRunnerFailure?.runnerFailure) {
    const failure = lastRunnerFailure.runnerFailure;
    checks.push({
      name: "last-runner-failure",
      status: "info",
      detail: lastRunnerFailure.finishedAt + " " + describeRunnerFailure(failure) +
        (failure.stderrTail ? "\n" + failure.stderrTail : ""),
    });
  }

  const syncState = readJson<SyncState | null>(paths.syncStateFile, null);
  const deployments = loadDeployments(paths.deploymentsFile);
  checks.push({
    name: "sync-state",
    status: syncState ? "ok" : "info",
    detail: syncState
      ? `version=${syncState.currentVersion ?? "unknown"}, lastSyncedAt=${syncState.lastSyncedAt ?? "never"}, deployments=${deployments.length}`
      : "No sync recorded yet",
  });

  // 4b. OS scheduler health (systemd / cron / launchd / windows-task)
  if (config.schemaVersion === 2 && !opts?.skipSchedulerRefresh) {
    try {
      const drift = await withPackReconcileLock(paths, () => {
        const live = fs.existsSync(paths.configFile) ? loadConfig(paths) : config;
        return refreshSchedulerOnDrift(live, paths, opts?.scheduler);
      });
      if (drift.refreshAttempted || drift.warnings.length) checks.push({ name: "scheduler-refresh",
        status: drift.warnings.length || !drift.refreshed ? "warn" : "ok", detail: [...drift.details, ...drift.warnings].join("; ") });
    } catch { checks.push({ name: "scheduler-refresh", status: "warn", detail: "Could not check and refresh existing scheduler triggers" }); }
  }
  const schedHealth = checkSchedulerHealth(config, { ...opts?.scheduler, paths });
  checks.push({
    name: "scheduler",
    status:
      schedHealth.invalidAction ? "fail" : schedHealth.backend === "none" ? "info" : schedHealth.ok ? "ok" : "warn",
    detail: `backend=${schedHealth.backend}; ${schedHealth.details.join("; ")}`,
  });

  // 5. Duplication check on Claude target (rules vs CLAUDE.md)
  const claudeRulesExists = fs.existsSync(paths.claudeRulesFile);
  const claudeMdHasBlock = hasManagedBlock(paths.claudeMdFile);
  if (claudeRulesExists && claudeMdHasBlock) {
    checks.push({
      name: "claude-dedup",
      status: "warn",
      detail:
        "Both ~/.claude/rules/agent-methodology.md and managed block in ~/.claude/CLAUDE.md exist; remove duplicate to avoid double context injection",
    });
  } else {
    checks.push({
      name: "claude-dedup",
      status: "ok",
      detail: claudeRulesExists
        ? "Using dedicated ~/.claude/rules/agent-methodology.md"
        : claudeMdHasBlock
          ? "Using ~/.claude/CLAUDE.md managed block"
          : "No managed Claude methodology rules synced yet",
    });
  }

  // 5b. OpenCode falls back to reading ~/.claude/CLAUDE.md: managed blocks in
  // both channels would inject the charter twice.
  const opencodeHasBlock = hasManagedBlock(paths.opencodeAgentsMd);
  if (opencodeHasBlock && claudeMdHasBlock) {
    checks.push({
      name: "opencode-dedup",
      status: "warn",
      detail:
        "Managed blocks exist in both ~/.config/opencode/AGENTS.md and ~/.claude/CLAUDE.md; OpenCode also reads CLAUDE.md as fallback, causing double context injection — disable one channel",
    });
  } else {
    checks.push({
      name: "opencode-dedup",
      status: "ok",
      detail: opencodeHasBlock
        ? "Using ~/.config/opencode/AGENTS.md managed block (no CLAUDE.md fallback conflict)"
        : "No OpenCode/CLAUDE.md managed-block duplication",
    });
  }

  // 5c. DSH discovers both ~/.dsh/AGENTS.md and ~/.agents/AGENTS.md: managed
  // blocks in both would double-inject the charter.
  const sharedAgentsMd = path.join(paths.sharedAgentsDir, "AGENTS.md");
  const dshHasBlock = hasManagedBlock(paths.dshAgentsMd);
  const sharedHasBlock = hasManagedBlock(sharedAgentsMd);
  if (dshHasBlock && sharedHasBlock) {
    checks.push({
      name: "dsh-dedup",
      status: "warn",
      detail:
        "Managed blocks exist in both ~/.dsh/AGENTS.md and ~/.agents/AGENTS.md; DSH may load both, causing double context injection — keep only one",
    });
  } else {
    checks.push({
      name: "dsh-dedup",
      status: "ok",
      detail: dshHasBlock
        ? "Using ~/.dsh/AGENTS.md managed block (no ~/.agents/AGENTS.md conflict)"
        : sharedHasBlock
          ? "Using ~/.agents/AGENTS.md managed block (no ~/.dsh/AGENTS.md conflict)"
          : "No DSH/shared-agents managed-block duplication",
    });
  }

  // 6. Antigravity plugin & hook check
  const agyHooksPath = path.join(paths.antigravityPluginDir, "hooks.json");
  checks.push({
    name: "antigravity-plugin",
    status: fs.existsSync(paths.antigravityPluginDir) ? "ok" : "info",
    detail: fs.existsSync(paths.antigravityPluginDir)
      ? `Plugin synced; SessionStart hook=${fs.existsSync(agyHooksPath) ? "enabled" : "off"}`
      : "Antigravity plugin not synced yet",
  });

  // 7. Runner availability
  const runnerBinaryMap: Record<string, string> = {
    "claude-cli": "claude",
    "antigravity-cli": "agy",
    "opencode-cli": "opencode",
    "dsh-cli": "dsh",
    "codex-cli": "codex",
  };
  const bin = runnerBinaryMap[config.runner.primary.adapter];
  if (bin) {
    checks.push(
      buildCommandCheck(
        "primary-runner",
        probeCommand(bin, { timeoutMs: runnerTimeoutMs, pathEnv: opts?.pathEnv }),
        {
          cmd: bin,
          subject: `Configured primary runner "${bin}"`,
          failStatus: "warn",
          missingDetail: `Configured primary runner "${bin}" not found on PATH`,
          okDetail: (result) =>
            result.version
              ? `${config.runner.primary.adapter} (${bin}) available (${result.version})`
              : `${config.runner.primary.adapter} (${bin}) available (${result.executable})`,
        }
      )
    );
  }

  // 8. Optional Paseo enhancement probe (never blocks standalone operation)
  if (config.paseo.enabled !== "off") {
    let paseoDetail = "Not detected (standalone mode active)";
    try {
      const resp = await fetch(config.paseo.hostUrl, {
        signal: AbortSignal.timeout(400),
      });
      paseoDetail = `Reachable at ${config.paseo.hostUrl} (HTTP ${resp.status})`;
    } catch {
      if (fs.existsSync(paths.paseoDir)) {
        paseoDetail = `Metadata dir present at ${paths.paseoDir}; daemon not listening`;
      }
    }
    checks.push({
      name: "paseo-optional",
      status: "info",
      detail: paseoDetail,
    });
  }

  const registered = config.projects?.registered ?? [];
  if (registered.length === 0) {
    checks.push({
      name: "registered-projects", status: "info",
      detail: "No projects registered for project-level evolution",
    });
  } else {
    const enabled = registered.filter((entry) => entry.enabled);
    const warnings: string[] = [];
    for (const entry of enabled) {
      const label = entry.name + " (" + entry.id + ")";
      try {
        if (!fs.existsSync(entry.rootPath) || !fs.statSync(entry.rootPath).isDirectory()) {
          warnings.push(label + ": missing project directory " + entry.rootPath);
          continue;
        }
        if (!fs.existsSync(resolveProjectRepoPaths(entry.rootPath).manifestFile)) continue;
        const lint = lintProjectPack(entry.rootPath, { layout: "live", extraDenylist: config.redaction.denylistPatterns });
        if (!lint.ok) {
          warnings.push(label + ": " + lint.issues.filter((issue) => issue.severity === "error")
            .map((issue) => "[" + issue.code + "] " + issue.file + " " + issue.message).join("; "));
        }
      } catch (error) {
        warnings.push(label + ": " + (error as Error).message);
      }
    }
    const counts = "enabled=" + enabled.length + ", disabled=" + (registered.length - enabled.length);
    checks.push({
      name: "registered-projects", status: warnings.length ? "warn" : "ok",
      detail: [counts, ...warnings].join("; "),
    });
  }

  return {
    ok: checks.every((c) => c.status !== "fail"),
    checks,
  };
}
