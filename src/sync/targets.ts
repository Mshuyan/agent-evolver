import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import { readManifest } from "../pack/manifest.js";
import type { EvolverConfig, TargetName } from "../types.js";
import {
  copyDirAtomic,
  ensureDir,
  removeManagedBlock,
  upsertManagedBlock,
  writeFileAtomic,
  writeJsonAtomic,
} from "../utils/fs.js";
import {
  installAntigravityHooks,
  installClaudeHook,
  removeAntigravityHooks,
  removeClaudeHook,
} from "./hooks.js";

const MANAGED_SKILL_PREFIX = "methodology-";

export interface SyncTargetsOptions {
  projectDir?: string;
  cliEntryPath?: string;
}

export interface SyncTargetsResult {
  version: string;
  syncedTargets: TargetName[];
  syncedSkillCount: number;
  projectUpdated: boolean;
  /** Targets intentionally not synced (e.g. codex without ~/.codex installed). */
  skippedTargets: Array<{ target: TargetName; reason: string }>;
  /** Non-fatal problems (e.g. corrupt user hook configs left untouched). */
  warnings: string[];
}

function defaultCliEntryPath(): string {
  return path.resolve(import.meta.dirname, "..", "cli.js");
}

function syncManagedSkillsDir(packSkillsDir: string, destSkillsDir: string): number {
  ensureDir(destSkillsDir);
  const packSkillNames = new Set<string>();

  if (fs.existsSync(packSkillsDir)) {
    for (const ent of fs.readdirSync(packSkillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.startsWith(MANAGED_SKILL_PREFIX)) continue;
      packSkillNames.add(ent.name);
      copyDirAtomic(
        path.join(packSkillsDir, ent.name),
        path.join(destSkillsDir, ent.name)
      );
    }
  }

  for (const ent of fs.readdirSync(destSkillsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (ent.name.startsWith(MANAGED_SKILL_PREFIX) && !packSkillNames.has(ent.name)) {
      fs.rmSync(path.join(destSkillsDir, ent.name), { recursive: true, force: true });
    }
  }

  return packSkillNames.size;
}

function removeManagedSkillsDir(destSkillsDir: string): string[] {
  const removed: string[] = [];
  if (!fs.existsSync(destSkillsDir)) return removed;
  for (const ent of fs.readdirSync(destSkillsDir, { withFileTypes: true })) {
    if (ent.isDirectory() && ent.name.startsWith(MANAGED_SKILL_PREFIX)) {
      const full = path.join(destSkillsDir, ent.name);
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(full);
    }
  }
  return removed;
}

function upsertManagedFile(filePath: string, version: string, coreBody: string): void {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const updated = upsertManagedBlock(existing, version, coreBody);
  writeFileAtomic(filePath, updated);
}

function removeManagedFileBlock(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const existing = fs.readFileSync(filePath, "utf8");
  const res = removeManagedBlock(existing);
  if (!res.changed) return false;
  if (res.isEmpty) {
    fs.rmSync(filePath, { force: true });
  } else {
    writeFileAtomic(filePath, res.content);
  }
  return true;
}

export function syncTargets(
  packDir: string,
  config: EvolverConfig,
  paths: EvolverPaths,
  opts?: SyncTargetsOptions
): SyncTargetsResult {
  const manifest = readManifest(packDir);
  const coreBody = fs.readFileSync(path.join(packDir, "CORE.md"), "utf8").trim();
  const packSkillsDir = path.join(packDir, "skills");
  const cliEntryPath = opts?.cliEntryPath ?? defaultCliEntryPath();
  const version = manifest.packVersion;

  const syncedTargets: TargetName[] = [];
  const skippedTargets: Array<{ target: TargetName; reason: string }> = [];
  const warnings: string[] = [];
  let maxSkillCount = 0;

  // syncHooks disabled: actively remove previously installed hooks so they
  // cannot keep triggering background syncs behind the user's back.
  if (!config.targets.syncHooks) {
    try {
      removeClaudeHook(paths.claudeSettingsFile);
    } catch (err) {
      warnings.push(
        `Could not remove Claude session hook (settings left untouched): ${(err as Error).message}`
      );
    }
    try {
      removeAntigravityHooks(paths.antigravityPluginDir);
    } catch (err) {
      warnings.push(
        `Could not remove Antigravity session hooks: ${(err as Error).message}`
      );
    }
  }

  for (const target of config.targets.enabled) {
    if (target === "claude") {
      if (config.targets.claudeMode === "claude-md") {
        upsertManagedFile(paths.claudeMdFile, version, coreBody);
        // Mode switched away from dedicated rules: remove the stale managed
        // rules file so the charter is not injected twice.
        if (fs.existsSync(paths.claudeRulesFile)) {
          fs.rmSync(paths.claudeRulesFile, { force: true });
        }
      } else {
        const header = `<!-- Managed by agent-evolver (v${version}). Do not edit manually. -->\n\n`;
        writeFileAtomic(paths.claudeRulesFile, `${header}${coreBody}\n`);
        // Mode switched away from CLAUDE.md: strip only our managed block,
        // preserving any user content in ~/.claude/CLAUDE.md.
        removeManagedFileBlock(paths.claudeMdFile);
      }
      maxSkillCount = Math.max(
        maxSkillCount,
        syncManagedSkillsDir(packSkillsDir, paths.claudeSkillsDir)
      );
      if (config.targets.syncHooks) {
        try {
          installClaudeHook(paths.claudeSettingsFile, {
            cliEntryPath,
            evolverHome: paths.evolverHome,
            syncStateFile: paths.syncStateFile,
            ttlHours: config.pack.syncTtlHours,
            homeDir: paths.homeDir,
          });
        } catch (err) {
          warnings.push(
            `Claude session hook skipped (settings left untouched): ${(err as Error).message}`
          );
        }
      }
      syncedTargets.push("claude");
    } else if (target === "antigravity") {
      const parent = path.dirname(paths.antigravityPluginDir);
      ensureDir(parent);
      const token = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      const staging = path.join(parent, `.tmp-agent-methodology-${token}`);
      ensureDir(staging);
      try {
        writeJsonAtomic(path.join(staging, "plugin.json"), {
          name: "agent-methodology",
          displayName: "Agent Methodology",
          description: `Universal engineering methodology charter and playbooks (v${version})`,
        });
        const agyHeader = `<!-- Managed by agent-evolver (v${version}) -->\n\n`;
        writeFileAtomic(
          path.join(staging, "rules", "AGENTS.md"),
          `${agyHeader}${coreBody}\n`
        );
        maxSkillCount = Math.max(
          maxSkillCount,
          syncManagedSkillsDir(packSkillsDir, path.join(staging, "skills"))
        );
        const liveHooks = path.join(paths.antigravityPluginDir, "hooks.json");
        let preserveHooks = !config.targets.syncHooks;
        if (config.targets.syncHooks) {
          try {
            installAntigravityHooks({
              pluginDir: staging,
              finalPluginDir: paths.antigravityPluginDir,
              cliEntryPath,
              syncStateFile: paths.syncStateFile,
              ttlHours: config.pack.syncTtlHours,
              evolverHome: paths.evolverHome,
              homeDir: paths.homeDir,
              existingHooksJsonPath: liveHooks,
            });
          } catch (err) {
            warnings.push(
              `Antigravity session hook skipped (existing hooks.json left untouched): ${(err as Error).message}`
            );
            preserveHooks = true;
            fs.rmSync(path.join(staging, "session-start-sync.mjs"), { force: true });
          }
        }
        if (preserveHooks && fs.existsSync(liveHooks)) fs.copyFileSync(liveHooks, path.join(staging, "hooks.json"));
        copyDirAtomic(staging, paths.antigravityPluginDir);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      syncedTargets.push("antigravity");
    } else if (target === "dsh") {
      upsertManagedFile(paths.dshAgentsMd, version, coreBody);
      syncedTargets.push("dsh");
    } else if (target === "opencode") {
      upsertManagedFile(paths.opencodeAgentsMd, version, coreBody);
      syncedTargets.push("opencode");
    } else if (target === "codex") {
      if (!fs.existsSync(paths.codexDir)) {
        // Codex is not installed: never fabricate ~/.codex just to hold our
        // managed files.
        skippedTargets.push({
          target: "codex",
          reason: `${paths.codexDir} does not exist (codex not installed); skipped`,
        });
        continue;
      }
      upsertManagedFile(paths.codexAgentsMd, version, coreBody);
      maxSkillCount = Math.max(
        maxSkillCount,
        syncManagedSkillsDir(packSkillsDir, paths.codexSkillsDir)
      );
      syncedTargets.push("codex");
    } else if (target === "shared-agents") {
      maxSkillCount = Math.max(
        maxSkillCount,
        syncManagedSkillsDir(packSkillsDir, paths.sharedAgentsSkillsDir)
      );
      syncedTargets.push("shared-agents");
    }
  }

  let projectUpdated = false;
  if (opts?.projectDir) {
    upsertManagedFile(path.join(opts.projectDir, "AGENTS.md"), version, coreBody);
    projectUpdated = true;
  }

  return {
    version,
    syncedTargets,
    syncedSkillCount: maxSkillCount,
    projectUpdated,
    skippedTargets,
    warnings,
  };
}

export interface UninstallResult {
  removedPaths: string[];
  cleanedFiles: string[];
}

export function uninstallTargets(paths: EvolverPaths): UninstallResult {
  const removedPaths: string[] = [];
  const cleanedFiles: string[] = [];

  if (fs.existsSync(paths.claudeRulesFile)) {
    fs.rmSync(paths.claudeRulesFile, { force: true });
    removedPaths.push(paths.claudeRulesFile);
  }
  if (removeManagedFileBlock(paths.claudeMdFile)) {
    cleanedFiles.push(paths.claudeMdFile);
  }
  removedPaths.push(...removeManagedSkillsDir(paths.claudeSkillsDir));
  try {
    if (removeClaudeHook(paths.claudeSettingsFile)) {
      cleanedFiles.push(paths.claudeSettingsFile);
    }
  } catch {
    // Corrupt user settings: leave them untouched rather than fail uninstall.
  }

  if (fs.existsSync(paths.antigravityPluginDir)) {
    fs.rmSync(paths.antigravityPluginDir, { recursive: true, force: true });
    removedPaths.push(paths.antigravityPluginDir);
  }

  for (const agentsMd of [paths.dshAgentsMd, paths.opencodeAgentsMd, paths.codexAgentsMd]) {
    if (removeManagedFileBlock(agentsMd)) {
      cleanedFiles.push(agentsMd);
    }
  }

  removedPaths.push(...removeManagedSkillsDir(paths.sharedAgentsSkillsDir));
  removedPaths.push(...removeManagedSkillsDir(paths.codexSkillsDir));

  return { removedPaths, cleanedFiles };
}
