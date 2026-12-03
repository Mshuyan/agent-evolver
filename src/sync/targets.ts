import fs from "node:fs";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import { fingerprintPackTree } from "../pack/review-content.js";
import { readManifest } from "../pack/manifest.js";
import type { EvolverConfig, TargetName } from "../types.js";
import {
  copyDirAtomic,
  removeManagedBlock,
  upsertManagedBlock,
  writeFileAtomic,
  writeJsonAtomic,
} from "../utils/fs.js";
import { assertRealSkillsDirectory, installedSkillMatches, managedSkillsLedgerPath, readManagedSkills, removeOwnedSkill, writeManagedSkills } from "../utils/managed-skills.js";
import {
  installAntigravityHooks,
  installClaudeHook,
  removeAntigravityHooks,
  removeClaudeHook,
  removeClaudeHookScript,
} from "./hooks.js";

const MANAGED_SKILL_PREFIX = "methodology-";

export interface SyncTargetsOptions {
  projectDir?: string;
  cliEntryPath?: string;
  legacyInstalledSkills?: { fingerprints: ReadonlyMap<string, string>; targets: readonly TargetName[] };
}

export interface SyncTargetsResult {
  version: string;
  syncedTargets: TargetName[];
  incompleteTargets: TargetName[];
  syncedSkillCount: number;
  projectUpdated: boolean;
  /** Targets skipped by design or blocked by an unmanaged skill. */
  skippedTargets: Array<{ target: TargetName; reason: string }>;
  /** Non-fatal problems (e.g. corrupt user hook configs left untouched). */
  warnings: string[];
}

function defaultCliEntryPath(): string {
  return path.resolve(import.meta.dirname, "..", "cli.js");
}

function packSkillNames(packDir: string): string[] {
  const root = path.join(packDir, "skills");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(MANAGED_SKILL_PREFIX))
    .map((entry) => entry.name);
}

/** Evidence from the previously deployed local pack before a pull replaces it. */
export function snapshotManagedPackSkills(packDir: string): ReadonlyMap<string, string> {
  return new Map(packSkillNames(packDir).map((name) =>
    [name, fingerprintPackTree(path.join(packDir, "skills", name), { includeGit: true })]));
}

function syncManagedSkillsDir(
  packDir: string, destSkillsDir: string, warnings: string[], prior?: ReadonlyMap<string, string>,
): { installedCount: number; blockedSkills: string[] } {
  assertRealSkillsDirectory(destSkillsDir);
  const desired = new Set(packSkillNames(packDir));
  const source = (name: string) => path.join(packDir, "skills", name);
  const dest = (name: string) => path.join(destSkillsDir, name);
  const file = managedSkillsLedgerPath(destSkillsDir);
  const managed = readManagedSkills(file, () => {
    const proven = new Set([...desired].filter((name) => installedSkillMatches(source(name), dest(name))));
    for (const [name, digest] of prior ?? []) {
      const dir = dest(name);
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
          fingerprintPackTree(dir, { includeGit: true }) === digest) proven.add(name);
    }
    return proven;
  });
  const installed = new Set<string>();
  const blockedSkills: string[] = [];
  for (const name of desired) {
    const existing = fs.lstatSync(dest(name), { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || !managed.has(name))) {
      warnings.push("Leaving unmanaged skill untouched: " + dest(name));
      blockedSkills.push(name);
      continue;
    }
    if (!installedSkillMatches(source(name), dest(name))) copyDirAtomic(source(name), dest(name));
    installed.add(name);
  }
  for (const name of managed) {
    if (!desired.has(name)) removeOwnedSkill(destSkillsDir, name);
  }
  writeManagedSkills(file, installed);
  return { installedCount: installed.size, blockedSkills };
}

export function targetSkillsPresent(packDir: string, target: TargetName, paths: EvolverPaths): boolean {
  const dest = target === "claude" ? paths.claudeSkillsDir
    : target === "codex" ? paths.codexSkillsDir
    : target === "shared-agents" ? paths.sharedAgentsSkillsDir
    : target === "antigravity" ? path.join(paths.antigravityPluginDir, "skills") : undefined;
  if (!dest) return true;
  try {
    assertRealSkillsDirectory(dest);
    const file = managedSkillsLedgerPath(dest);
    if (!fs.existsSync(file)) return false;
    const ledger = readManagedSkills(file);
    const names = packSkillNames(packDir);
    return ledger.size === names.length && names.every((name) => ledger.has(name) &&
      installedSkillMatches(path.join(packDir, "skills", name), path.join(dest, name)));
  } catch {
    return false;
  }
}

function removeManagedSkillsDir(destSkillsDir: string): string[] {
  assertRealSkillsDirectory(destSkillsDir);
  const file = managedSkillsLedgerPath(destSkillsDir);
  const names = readManagedSkills(file);
  const removed: string[] = [];
  for (const name of names) {
    const target = removeOwnedSkill(destSkillsDir, name);
    if (target) removed.push(target);
  }
  if (fs.existsSync(file)) {
    fs.unlinkSync(file);
    removed.push(file);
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
  const cliEntryPath = opts?.cliEntryPath ?? defaultCliEntryPath();
  const version = manifest.packVersion;

  const syncedTargets: TargetName[] = [];
  const incompleteTargets: TargetName[] = [];
  const skippedTargets: Array<{ target: TargetName; reason: string }> = [];
  const warnings: string[] = [];
  let maxSkillCount = 0;
  const legacy = (target: TargetName) => opts?.legacyInstalledSkills?.targets.includes(target)
    ? opts.legacyInstalledSkills.fingerprints : undefined;

  function syncSkills(target: TargetName, destination: string): void {
    const { installedCount, blockedSkills } = syncManagedSkillsDir(packDir, destination, warnings, legacy(target));
    maxSkillCount = Math.max(maxSkillCount, installedCount);
    if (!blockedSkills.length) syncedTargets.push(target);
    else {
      incompleteTargets.push(target);
      skippedTargets.push({ target, reason: "Unmanaged skills block deployment: " + blockedSkills.join(", ") });
    }
  }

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
      syncSkills("claude", paths.claudeSkillsDir);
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
    } else if (target === "antigravity") {
      const pluginDir = paths.antigravityPluginDir;
      assertRealSkillsDirectory(pluginDir);
      assertRealSkillsDirectory(path.join(pluginDir, "rules"));
      assertRealSkillsDirectory(path.join(pluginDir, "skills"));
      writeJsonAtomic(path.join(pluginDir, "plugin.json"), {
        name: "agent-methodology",
        displayName: "Agent Methodology",
        description: `Universal engineering methodology charter and playbooks (v${version})`,
      });
      writeFileAtomic(path.join(pluginDir, "rules", "AGENTS.md"),
        `<!-- Managed by agent-evolver (v${version}) -->\n\n${coreBody}\n`);
      syncSkills("antigravity", path.join(pluginDir, "skills"));
      let hookInstalled = false;
      if (config.targets.syncHooks) {
        try {
          installAntigravityHooks({
            pluginDir,
            cliEntryPath,
            syncStateFile: paths.syncStateFile,
            ttlHours: config.pack.syncTtlHours,
            evolverHome: paths.evolverHome,
            homeDir: paths.homeDir,
          });
          hookInstalled = true;
        } catch (err) {
          warnings.push(`Antigravity session hook skipped (existing hooks.json left untouched): ${(err as Error).message}`);
        }
      }
      if (!hookInstalled) fs.rmSync(path.join(pluginDir, "session-start-sync.mjs"), { force: true });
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
      syncSkills("codex", paths.codexSkillsDir);
    } else if (target === "shared-agents") {
      syncSkills("shared-agents", paths.sharedAgentsSkillsDir);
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
    incompleteTargets,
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
    const script = removeClaudeHookScript(paths.evolverHome, paths.syncStateFile);
    if (script) removedPaths.push(script);
  } catch {
    // Corrupt user settings: leave them untouched rather than fail uninstall.
  }

  assertRealSkillsDirectory(paths.antigravityPluginDir);
  if (fs.existsSync(paths.antigravityPluginDir)) {
    const rules = path.join(paths.antigravityPluginDir, "rules");
    assertRealSkillsDirectory(rules);
    removedPaths.push(...removeManagedSkillsDir(path.join(paths.antigravityPluginDir, "skills")));
    for (const file of [path.join(paths.antigravityPluginDir, "plugin.json"), path.join(rules, "AGENTS.md")]) {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      fs.unlinkSync(file);
      removedPaths.push(file);
    }
    try {
      if (removeAntigravityHooks(paths.antigravityPluginDir)) cleanedFiles.push(path.join(paths.antigravityPluginDir, "hooks.json"));
    } catch {
      // Corrupt user hooks: preserve the file.
    }
    for (const dir of [rules, path.join(paths.antigravityPluginDir, "skills"), paths.antigravityPluginDir]) {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    }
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
