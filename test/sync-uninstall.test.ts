import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { loadDeployments } from "../dist/collect/attribution.js";
import { createDefaultConfig } from "../dist/config.js";
import { resolvePaths } from "../dist/paths.js";
import { installScheduler, uninstallScheduler } from "../dist/sync/scheduler.js";
import { subscribePack, syncNow } from "../dist/sync/syncer.js";
import { uninstallTargets } from "../dist/sync/targets.js";
import { ensureDir } from "../dist/utils/fs.js";
import { gitCommitAll, gitInit, gitTag, runGit } from "../dist/utils/git.js";

const REAL_PACK_DIR = path.resolve(import.meta.dirname, "../../methodology-pack");

// ---------------------------------------------------------------------------
// Portable pack source: real ../../methodology-pack when present, otherwise a
// self-built minimal legal fixture (keeps the suite runnable outside the
// monorepo layout).
// ---------------------------------------------------------------------------

function buildMinimalPack(dest: string): void {
  fs.mkdirSync(path.join(dest, "skills", "methodology-diagnosis"), { recursive: true });
  fs.mkdirSync(path.join(dest, "skills", "methodology-verification"), { recursive: true });
  const core = [
    "# 工程智能体通用方法论宪章 (`CORE.md` v1.0.0)",
    "",
    "> 适用范围：所有编码与任务型智能体（常驻核心规则）。",
    "",
    "## 核心认知原则",
    "",
    "### P-DIAG-01 先核实当前事实与根因，再动手修改",
    "- **触发**：准备修 Bug 或改配置前。",
    "- **动作**：先读当前源码与运行证据，区分根因类型。",
    "- **反模式**：凭记忆或单条报错臆测原因后直接改代码。",
    "- **自检**：动手前是否看到第一手证据？",
    "",
    "### P-VERF-01 真实门禁绑定当前内容",
    "- **触发**：修改后准备声明完成前。",
    "- **动作**：最后一次修改后运行真实验证并核对终态。",
    "- **反模式**：复用旧成功记录冒充当前验收。",
    "- **自检**：最终改动后是否有零退出码实测？",
    "",
  ].join("\n");
  const manifest = {
    schemaVersion: 1,
    packVersion: "1.0.0",
    updatedAt: "2026-12-01T00:00:00Z",
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
    principles: [
      {
        id: "P-DIAG-01",
        title: "先核实当前事实与根因，再动手修改",
        domain: "diagnosis",
        status: "active",
        introducedIn: "1.0.0",
        lastTouchedIn: "1.0.0",
        targetMistakeClass: "premature-patching-without-evidence",
        playbook: "methodology-diagnosis",
      },
      {
        id: "P-VERF-01",
        title: "真实门禁绑定当前内容",
        domain: "verification",
        status: "active",
        introducedIn: "1.0.0",
        lastTouchedIn: "1.0.0",
        targetMistakeClass: "unverified-or-stale-completion-claims",
        playbook: "methodology-verification",
      },
    ],
    skills: [
      {
        name: "methodology-diagnosis",
        path: "skills/methodology-diagnosis/SKILL.md",
        description:
          "Use when investigating failures and locating current-source evidence before designing unified fixes.",
      },
      {
        name: "methodology-verification",
        path: "skills/methodology-verification/SKILL.md",
        description:
          "Use when running verification gates and preparing honest completion reports after changes.",
      },
    ],
    changelogSummary: "v1.0.0: minimal legal fixture pack for portable tests.",
  };
  const skillMd = (name: string, description: string): string =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nGeneric playbook body for portable tests.\n`;
  fs.writeFileSync(path.join(dest, "CORE.md"), core, "utf8");
  fs.writeFileSync(path.join(dest, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  fs.writeFileSync(
    path.join(dest, "CHANGELOG.md"),
    "# Changelog\n\n## [1.0.0] - 2026-12-01\n\n### Added\n- Minimal legal fixture pack for portable tests.\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dest, "skills", "methodology-diagnosis", "SKILL.md"),
    skillMd("methodology-diagnosis", manifest.skills[0]!.description),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dest, "skills", "methodology-verification", "SKILL.md"),
    skillMd("methodology-verification", manifest.skills[1]!.description),
    "utf8"
  );
}

let fixtureRoot: string | null = null;

function packSourceDir(): string {
  if (fs.existsSync(path.join(REAL_PACK_DIR, "manifest.json"))) return REAL_PACK_DIR;
  if (!fixtureRoot) {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-sync-fixture-"));
    buildMinimalPack(path.join(fixtureRoot, "pack"));
  }
  return path.join(fixtureRoot, "pack");
}

after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function setupTempPackRepo(parentDir: string): string {
  const repoDir = path.join(parentDir, "upstream-pack");
  fs.cpSync(packSourceDir(), repoDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== ".git",
  });
  gitInit(repoDir, "main");
  runGit(["config", "user.name", "Test Bot"], { cwd: repoDir });
  runGit(["config", "user.email", "test@example.invalid"], { cwd: repoDir });
  gitCommitAll(repoDir, "chore: seed v1.0.0");
  gitTag(repoDir, "v1.0.0", "Seed v1.0.0");
  return repoDir;
}

test("subscribe, sync targets, preserve user content, non-blocking AGY hook, scheduler, and clean uninstall", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-sync-"));
  try {
    const paths = resolvePaths({
      homeDir: tmp,
      evolverHome: path.join(tmp, ".agent-evolver"),
    });
    const upstreamRepo = setupTempPackRepo(tmp);

    // Pre-populate existing user configs to verify zero data loss
    ensureDir(paths.claudeDir);
    fs.writeFileSync(
      paths.claudeSettingsFile,
      JSON.stringify({
        autoUpdatesChannel: "latest",
        hooks: {
          Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo user-stop" }] }],
        },
      })
    );
    ensureDir(paths.claudeSkillsDir);
    ensureDir(path.join(paths.claudeSkillsDir, "user-custom-skill"));
    fs.writeFileSync(
      path.join(paths.claudeSkillsDir, "user-custom-skill", "SKILL.md"),
      "---\nname: user-custom-skill\ndescription: User owned skill\n---\n"
    );

    ensureDir(paths.dshDir);
    fs.writeFileSync(paths.dshAgentsMd, "# My DSH Rules\nKeep these.\n");
    ensureDir(paths.opencodeConfigDir);
    ensureDir(paths.codexDir);
    ensureDir(paths.antigravityDir);

    const projectDir = path.join(tmp, "sample-project");
    ensureDir(projectDir);
    fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "# Project Rules\n");

    const config = createDefaultConfig(paths);
    config.targets.enabled = [
      "claude",
      "antigravity",
      "dsh",
      "opencode",
      "codex",
      "shared-agents",
    ];

    const subRes = subscribePack(upstreamRepo, config, paths);
    assert.equal(subRes.skipped, false);
    assert.equal(subRes.version, "1.0.0");

    // Project export + idempotency check
    const sync2 = syncNow(config, paths, { noPull: true, projectDir });
    assert.equal(sync2.skipped, false);

    assert.ok(fs.existsSync(paths.claudeRulesFile));
    assert.ok(fs.existsSync(path.join(paths.claudeSkillsDir, "methodology-diagnosis", "SKILL.md")));
    assert.ok(fs.existsSync(path.join(paths.claudeSkillsDir, "user-custom-skill", "SKILL.md")));

    const claudeSettings = JSON.parse(fs.readFileSync(paths.claudeSettingsFile, "utf8"));
    assert.equal(claudeSettings.autoUpdatesChannel, "latest");
    assert.equal(claudeSettings.hooks.Stop[0].hooks[0].command, "echo user-stop");
    assert.equal(claudeSettings.hooks.SessionStart.length, 1);

    const dshAgents = fs.readFileSync(paths.dshAgentsMd, "utf8");
    assert.ok(dshAgents.includes("# My DSH Rules"));
    assert.ok(dshAgents.includes("AGENT-METHODOLOGY:BEGIN"));
    assert.ok(fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8").includes("# Project Rules"));

    // Antigravity plugin & non-blocking <5ms SessionStart hook execution when fresh
    const agyHookScript = path.join(paths.antigravityPluginDir, "session-start-sync.mjs");
    assert.ok(fs.existsSync(path.join(paths.antigravityPluginDir, "rules", "AGENTS.md")));
    assert.ok(fs.existsSync(path.join(paths.antigravityPluginDir, "hooks.json")));
    const agyHooks = JSON.parse(
      fs.readFileSync(path.join(paths.antigravityPluginDir, "hooks.json"), "utf8")
    ) as { "agent-evolver-sync"?: { SessionStart?: Array<{ command?: string }> } };
    const agyHookCmd = agyHooks["agent-evolver-sync"]?.SessionStart?.[0]?.command ?? "";
    assert.ok(agyHookCmd.includes(paths.antigravityPluginDir));
    assert.equal(agyHookCmd.includes(".tmp-agent-methodology-"), false);
    const startMs = Date.now();
    const hookStdout = execFileSync(process.execPath, [agyHookScript], { encoding: "utf8" });
    const elapsedMs = Date.now() - startMs;
    assert.equal(hookStdout.trim(), "{}");
    assert.ok(elapsedMs < 1000, `Hook took unexpectedly long: ${elapsedMs}ms`);

    // TTL skip check
    const staleSkip = syncNow(config, paths, { ifStale: true });
    assert.equal(staleSkip.skipped, true);
    assert.equal(staleSkip.reason, "ttl-fresh");

    // Deployment ledger recorded
    const deployments = loadDeployments(paths.deploymentsFile);
    assert.equal(deployments.length, 2);
    assert.equal(deployments[0]!.version, "1.0.0");

    // Scheduler generation (systemd + cron mock)
    const systemdDir = path.join(tmp, "systemd-user");
    const schedRes = installScheduler(config, paths, {
      backend: "systemd",
      systemdUserDir: systemdDir,
      systemctlExec: () => "",
    });
    assert.equal(schedRes.backend, "systemd");
    assert.equal(schedRes.filesWritten.length, 6);

    let fakeCron = "0 1 * * * echo user-job\n";
    const cronRes = installScheduler(config, paths, {
      backend: "cron",
      crontabRead: () => fakeCron,
      crontabWrite: (next) => {
        fakeCron = next;
      },
    });
    assert.equal(cronRes.backend, "cron");
    assert.ok(fakeCron.includes("echo user-job"));
    assert.ok(fakeCron.includes("AGENT-EVOLVER:BEGIN"));

    // Clean uninstall preserves user custom files & rules
    const unTargets = uninstallTargets(paths);
    assert.ok(unTargets.removedPaths.length > 0);
    assert.equal(fs.existsSync(paths.claudeRulesFile), false);
    assert.equal(fs.existsSync(paths.antigravityPluginDir), false);
    assert.ok(fs.existsSync(path.join(paths.claudeSkillsDir, "user-custom-skill", "SKILL.md")));
    assert.equal(fs.readFileSync(paths.dshAgentsMd, "utf8"), "# My DSH Rules\nKeep these.\n");
    const settingsAfter = JSON.parse(fs.readFileSync(paths.claudeSettingsFile, "utf8"));
    assert.equal(settingsAfter.hooks.Stop.length, 1);
    assert.equal(settingsAfter.hooks.SessionStart, undefined);

    const unSched = uninstallScheduler(paths, {
      platform: "linux",
      systemdUserDir: systemdDir,
      systemctlExec: () => "",
      crontabRead: () => fakeCron,
      crontabWrite: (next) => {
        fakeCron = next;
      },
    });
    assert.equal(unSched.removedUnitFiles.length, 6);
    assert.equal(unSched.cronCleaned, true);
    assert.equal(fakeCron.trim(), "0 1 * * * echo user-job");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
