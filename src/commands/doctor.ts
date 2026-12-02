import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { loadDeployments } from "../collect/attribution.js";
import { getGlobalDenylistPatterns } from "../config.js";
import { lintPack } from "../pack/lint.js";
import { lintProjectPack } from "../pack/project-pack.js";
import type { EvolverPaths } from "../paths.js";
import { expandTilde, resolveProjectRepoPaths } from "../paths.js";
import { checkSchedulerHealth } from "../sync/scheduler.js";
import type { EvolverConfig, SyncState } from "../types.js";
import { readJson } from "../utils/fs.js";
import { execCliSync } from "../utils/proc.js";

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail" | "info";
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

function cmdVersion(cmd: string, args = ["--version"]): string | null {
  try {
    return execCliSync(cmd, args, {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .trim()
      .split("\n")[0] ?? null;
  } catch {
    return null;
  }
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
  paths: EvolverPaths
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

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
  const gitVer = cmdVersion("git");
  checks.push({
    name: "git",
    status: gitVer ? "ok" : "fail",
    detail: gitVer ?? "git not found",
  });

  const zstdVer = cmdVersion("zstd");
  checks.push({
    name: "zstd-fallback",
    status: zstdVer ? "ok" : "info",
    detail: zstdVer ?? "zstd CLI missing (pure-Node multi-frame decoder active)",
  });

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

  // 4. Sync & deployment state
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
  const schedHealth = checkSchedulerHealth(config, { paths });
  checks.push({
    name: "scheduler",
    status:
      schedHealth.backend === "none" ? "info" : schedHealth.ok ? "ok" : "warn",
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
    const ver = cmdVersion(bin);
    checks.push({
      name: "primary-runner",
      status: ver ? "ok" : "warn",
      detail: ver
        ? `${config.runner.primary.adapter} (${bin}) available`
        : `Configured primary runner "${bin}" not found on PATH`,
    });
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
