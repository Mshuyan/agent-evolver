import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWindows, resolveWindowsLocalAppData } from "./utils/platform.js";
import type { RuntimeMetadata } from "./types.js";
import { writeJsonAtomic } from "./utils/fs.js";

export interface EvolverPaths {
  homeDir: string;
  evolverHome: string;
  configFile: string;
  defaultPackRepo: string;
  privateDir: string;
  runtimeFile: string;
  logsDir: string;
  runsLogFile: string;
  projectsPrivateDir: string;
  deploymentsFile: string;
  watermarksFile: string;
  evolveStateFile: string;
  syncStateFile: string;
  incidentsDir: string;
  retrosDir: string;
  incubatorDir: string;
  candidatesFile: string;
  evalsDir: string;
  reviewsDir: string;
  hardenSuggestionsFile: string;
  lockFile: string;
  syncedProjectsFile: string;
  claudeDir: string;
  claudeRulesFile: string;
  claudeMdFile: string;
  claudeSkillsDir: string;
  claudeSettingsFile: string;
  claudeProjectsDir: string;
  antigravityDir: string;
  antigravityPluginDir: string;
  antigravityBrainDir: string;
  dshDir: string;
  dshAgentsMd: string;
  dshSessionsDir: string;
  opencodeConfigDir: string;
  opencodeAgentsMd: string;
  opencodeDb: string;
  codexDir: string;
  codexAgentsMd: string;
  codexSkillsDir: string;
  codexSessionsDir: string;
  sharedAgentsDir: string;
  sharedAgentsSkillsDir: string;
  paseoDir: string;
  paseoAgentsDir: string;
}

export interface ResolvePathsOptions {
  homeDir?: string;
  evolverHome?: string;
}

export function writeRuntimeMetadata(paths: EvolverPaths, metadata: RuntimeMetadata): void {
  writeJsonAtomic(paths.runtimeFile, metadata);
}

export function resolveStatePaths(opts?: ResolvePathsOptions): Pick<EvolverPaths,
  "homeDir" | "evolverHome" | "privateDir" | "logsDir" | "runsLogFile"> {
  const homeDir = path.resolve(
    opts?.homeDir ?? process.env.AGENT_EVOLVER_TEST_HOME ?? os.homedir()
  );
  const evolverHome = path.resolve(
    opts?.evolverHome ??
      process.env.AGENT_EVOLVER_HOME ??
      path.join(homeDir, ".agent-evolver")
  );
  const privateDir = path.join(evolverHome, "private");
  const logsDir = path.join(privateDir, "logs");
  return { homeDir, evolverHome, privateDir, logsDir, runsLogFile: path.join(logsDir, "runs.jsonl") };
}

export function resolvePaths(opts?: ResolvePathsOptions): EvolverPaths {
  const state = resolveStatePaths(opts);
  const { homeDir, evolverHome, privateDir } = state;
  const claudeDir = path.join(homeDir, ".claude");
  const antigravityDir = path.join(homeDir, ".gemini", "config");
  const dshDir = path.join(homeDir, ".dsh");
  const opencodeConfigDir = path.join(homeDir, ".config", "opencode");
  let opencodeDb = path.join(homeDir, ".local", "share", "opencode", "opencode.db");
  if (isWindows() && opts?.homeDir === undefined &&
      process.env.AGENT_EVOLVER_TEST_HOME === undefined && !fs.existsSync(opencodeDb)) {
    const localAppData = resolveWindowsLocalAppData(homeDir);
    const fallback = path.join(localAppData, "opencode", "opencode.db");
    if (fs.existsSync(fallback)) opencodeDb = fallback;
  }
  const codexDir = path.join(homeDir, ".codex");
  const sharedAgentsDir = path.join(homeDir, ".agents");
  const paseoDir = path.join(homeDir, ".paseo");

  return {
    ...state,
    configFile: path.join(evolverHome, "config.json"),
    defaultPackRepo: path.join(evolverHome, "pack"),
    runtimeFile: path.join(privateDir, "runtime.json"),
    projectsPrivateDir: path.join(privateDir, "projects"),
    deploymentsFile: path.join(privateDir, "deployments.jsonl"),
    watermarksFile: path.join(privateDir, "watermarks.json"),
    evolveStateFile: path.join(privateDir, "evolve-state.json"),
    syncStateFile: path.join(privateDir, "sync-state.json"),
    incidentsDir: path.join(privateDir, "incidents"),
    retrosDir: path.join(privateDir, "retros"),
    incubatorDir: path.join(privateDir, "incubator"),
    candidatesFile: path.join(privateDir, "incubator", "candidates.yaml"),
    evalsDir: path.join(privateDir, "metrics", "version-evals"),
    reviewsDir: path.join(privateDir, "reviews"),
    hardenSuggestionsFile: path.join(privateDir, "metrics", "harden-suggestions.json"),
    lockFile: path.join(privateDir, ".lock"),
    syncedProjectsFile: path.join(privateDir, "synced-projects.json"),
    claudeDir,
    claudeRulesFile: path.join(claudeDir, "rules", "agent-methodology.md"),
    claudeMdFile: path.join(claudeDir, "CLAUDE.md"),
    claudeSkillsDir: path.join(claudeDir, "skills"),
    claudeSettingsFile: path.join(claudeDir, "settings.json"),
    claudeProjectsDir: path.join(claudeDir, "projects"),
    antigravityDir,
    antigravityPluginDir: path.join(antigravityDir, "plugins", "agent-methodology"),
    antigravityBrainDir: path.join(homeDir, ".gemini", "antigravity-cli", "brain"),
    dshDir,
    dshAgentsMd: path.join(dshDir, "AGENTS.md"),
    dshSessionsDir: path.join(dshDir, "sessions"),
    opencodeConfigDir,
    opencodeAgentsMd: path.join(opencodeConfigDir, "AGENTS.md"),
    opencodeDb,
    codexDir,
    codexAgentsMd: path.join(codexDir, "AGENTS.md"),
    codexSkillsDir: path.join(codexDir, "skills"),
    codexSessionsDir: path.join(codexDir, "sessions"),
    sharedAgentsDir,
    sharedAgentsSkillsDir: path.join(sharedAgentsDir, "skills"),
    paseoDir,
    paseoAgentsDir: path.join(paseoDir, "agents"),
  };
}

export function expandTilde(inputPath: string, homeDir: string): string {
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return path.resolve(inputPath);
}

export interface ProjectPrivatePaths {
  projectId: string;
  rootDir: string;
  deploymentsFile: string;
  incidentsDir: string;
  retrosDir: string;
  candidatesFile: string;
  evalsDir: string;
  hardenSuggestionsFile: string;
  reviewsDir: string;
  snapshotsDir: string;
  evolveStateFile: string;
  lockFile: string;
}

export interface ProjectRepoPaths {
  rootPath: string;
  agentsMdFile: string;
  evolverDir: string;
  manifestFile: string;
  claudeProjectRulesFile: string;
  projectSkillsDir: string;
}

/**
 * Deterministic, filesystem-safe project identifier derived from the
 * canonical repository root path: `<sanitized-basename>-<sha256-8hex>`.
 */
export function computeProjectId(canonicalRootPath: string): string {
  const normalized = path.resolve(canonicalRootPath);
  const baseRaw = path.basename(normalized) || "project";
  const sanitized = baseRaw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "project";
  const digest = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  return `${sanitized}-${digest}`;
}

export function resolveProjectPrivatePaths(
  paths: EvolverPaths,
  projectId: string
): ProjectPrivatePaths {
  const rootDir = path.join(paths.projectsPrivateDir, projectId);
  return {
    projectId,
    rootDir,
    deploymentsFile: path.join(rootDir, "deployments.jsonl"),
    incidentsDir: path.join(rootDir, "incidents"),
    retrosDir: path.join(rootDir, "retros"),
    candidatesFile: path.join(rootDir, "incubator", "candidates.yaml"),
    evalsDir: path.join(rootDir, "metrics", "version-evals"),
    hardenSuggestionsFile: path.join(rootDir, "metrics", "harden-suggestions.json"),
    reviewsDir: path.join(rootDir, "reviews"),
    snapshotsDir: path.join(rootDir, "snapshots"),
    evolveStateFile: path.join(rootDir, "evolve-state.json"),
    lockFile: path.join(rootDir, ".lock"),
  };
}

export function resolveProjectRepoPaths(rootPath: string): ProjectRepoPaths {
  const resolved = path.resolve(rootPath);
  const evolverDir = path.join(resolved, ".evolver");
  return {
    rootPath: resolved,
    agentsMdFile: path.join(resolved, "AGENTS.md"),
    evolverDir,
    manifestFile: path.join(evolverDir, "manifest.json"),
    claudeProjectRulesFile: path.join(resolved, ".claude", "rules", "project-evolution.md"),
    projectSkillsDir: path.join(resolved, ".agents", "skills"),
  };
}
