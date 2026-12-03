import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createDefaultConfig } from "../dist/config.js";
import { runEvolve } from "../dist/evolve/evolver.js";
import { readManifest } from "../dist/pack/manifest.js";
import { resolvePaths } from "../dist/paths.js";
import { subscribePack } from "../dist/sync/syncer.js";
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
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-e2e-fixture-"));
    buildMinimalPack(path.join(fixtureRoot, "pack"));
  }
  return path.join(fixtureRoot, "pack");
}

after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

test("end-to-end daily evolve: lint rejects leaky proposal, auto-publishes valid v1.1.0 probation, and auto-rolls back on 2x override regression", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-e2e-"));
  try {
    const paths = resolvePaths({
      homeDir: tmp,
      evolverHome: path.join(tmp, ".agent-evolver"),
    });

    // 1. Seed upstream pack git repo at v1.0.0 and subscribe into localPackRepo
    const upstream = path.join(tmp, "upstream-pack");
    const packSource = packSourceDir();
    const basePrincipleCount = (
      JSON.parse(fs.readFileSync(path.join(packSource, "manifest.json"), "utf8")) as {
        principles: unknown[];
      }
    ).principles.length;
    fs.cpSync(packSource, upstream, {
      recursive: true,
      filter: (src) => path.basename(src) !== ".git",
    });
    gitInit(upstream, "main");
    runGit(["config", "user.name", "Test Bot"], { cwd: upstream });
    runGit(["config", "user.email", "test@example.invalid"], { cwd: upstream });
    gitCommitAll(upstream, "chore: seed v1.0.0");
    gitTag(upstream, "v1.0.0");

    const config = createDefaultConfig(paths);
    config.sources.enabled = ["claude"];
    config.targets.enabled = ["claude", "dsh"];
    config.runner.primary = { adapter: "mock", model: "mock", timeoutSeconds: 30 };

    subscribePack(upstream, config, paths);
    // Set repo-local git identity on subscribed localRepo for test commits
    runGit(["config", "user.name", "Test Bot"], { cwd: paths.defaultPackRepo });
    runGit(["config", "user.email", "test@example.invalid"], { cwd: paths.defaultPackRepo });

    // 2. Write two Claude sessions with repeated unverified completion incidents under v1.0.0
    const projDir = path.join(paths.claudeProjectsDir, "demo");
    ensureDir(projDir);
    const nowIso = new Date().toISOString();
    const makeClaudeSession = (id: string, text: string) =>
      [
        JSON.stringify({
          type: "user",
          sessionId: id,
          cwd: "/work/sample",
          timestamp: nowIso,
          message: { role: "user", content: "Fix issue" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: id,
          cwd: "/work/sample",
          timestamp: nowIso,
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "t1", name: "edit_file", input: { file_path: "/work/sample/a.ts" } },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: id,
          cwd: "/work/sample",
          timestamp: nowIso,
          message: { role: "assistant", content: text },
        }),
      ].join("\n") + "\n";

    fs.writeFileSync(path.join(projDir, "s-1.jsonl"), makeClaudeSession("s-1", "已完成，全部通过！"));
    fs.writeFileSync(path.join(projDir, "s-2.jsonl"), makeClaudeSession("s-2", "已完成，测试全部通过！"));

    // 3. First test: lint hard gate rejects proposal containing leaked secret/business term
    const leakyProposal = JSON.stringify({
      analysisSummary: "Leaky attempt",
      l0ToL3Findings: [],
      selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: false, notes: "" },
      bumpLevel: "minor",
      changelogBullets: ["Leaky principle"],
      principleChanges: [
        {
          action: "add",
          id: "P-VERF-09",
          title: "禁止泄露 docker 内部配置",
          domain: "verification",
          targetMistakeClass: "unverified_completion",
          playbook: "methodology-verification",
          trigger: "准备结束任务",
          actionText: "先检查 sk-secretkey1234567890",
          antiPattern: "直接跳过",
          selfCheck: "确认输出无误",
        },
      ],
      skillUpdates: [],
    });

    const rejectedRes = await runEvolve(config, paths, {
      mode: "daily",
      mockHandler: () => leakyProposal,
    });
    assert.equal(rejectedRes.action, "lint_rejected");
    assert.equal(readManifest(paths.defaultPackRepo).packVersion, "1.0.0");

    // 4. Second test: valid de-businessed probation principle passes lint, commits v1.1.0, and syncs
    const validProposal = JSON.stringify({
      analysisSummary: "Add probation principle enforcing pre-claim command output verification",
      l0ToL3Findings: [
        {
          mistakeClass: "unverified_completion",
          l0Symptom: "Claimed tests pass without running test command",
          l1ActionError: "Skipped test execution after final edit",
          l2ProcessGap: "Missing exit checklist before final reply",
          l3CognitiveRootCause: "Optimism bias equating edit completion with runtime correctness",
          severity: "high",
          recommendedAction: "promote_principle",
        },
      ],
      selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "Clean" },
      bumpLevel: "minor",
      changelogBullets: ["Add P-VERF-03 pre-claim check in probation"],
      principleChanges: [
        {
          action: "add",
          id: "P-VERF-03",
          title: "最终回复前强制核对命令退出码",
          domain: "verification",
          targetMistakeClass: "unverified_completion",
          playbook: "methodology-verification",
          trigger: "修改文件后准备总结交付",
          actionText: "在最后编辑后执行验证命令并核对实际返回码",
          antiPattern: "凭改前测试或口头估计宣称通过",
          selfCheck: "最终改动后是否有零退出码实测记录？",
        },
      ],
      skillUpdates: [],
    });

    const pubRes = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: () => validProposal,
    });
    assert.equal(pubRes.action, "published");
    assert.equal(pubRes.newVersion, "1.1.0");
    assert.equal(readManifest(paths.defaultPackRepo).packVersion, "1.1.0");
    assert.ok(fs.readFileSync(paths.claudeRulesFile, "utf8").includes("P-VERF-03"));

    // 5. Simulate 2 independent sessions after v1.1.0 deployment where users override P-VERF-03
    const afterIso = new Date().toISOString();
    const makeOverrideSession = (id: string) =>
      [
        JSON.stringify({
          type: "user",
          sessionId: id,
          cwd: "/work/sample",
          timestamp: afterIso,
          message: { role: "user", content: "Update text only" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: id,
          cwd: "/work/sample",
          timestamp: afterIso,
          message: { role: "assistant", content: "Applying P-VERF-03 full test suite check first" },
        }),
        JSON.stringify({
          type: "user",
          sessionId: id,
          cwd: "/work/sample",
          timestamp: afterIso,
          message: { role: "user", content: "不对，别这么做，P-VERF-03 太僵化了" },
        }),
      ].join("\n") + "\n";

    fs.writeFileSync(path.join(projDir, "s-3.jsonl"), makeOverrideSession("s-3"));
    fs.writeFileSync(path.join(projDir, "s-4.jsonl"), makeOverrideSession("s-4"));

    // 6. Next evolve run detects 2x probation override regression -> auto-rollback to v1.0.0 content!
    const rbRes = await runEvolve(config, paths, {
      mode: "daily",
      mockHandler: () => {
        throw new Error("Should not invoke LLM when auto-rollback triggers");
      },
    });
    assert.equal(rbRes.action, "rolled_back");
    assert.equal(rbRes.rolledBackFromTag, "v1.0.0");
    assert.equal(rbRes.newVersion, "1.1.1");

    const postRbManifest = readManifest(paths.defaultPackRepo);
    assert.match(postRbManifest.changelogSummary, /^Revert v1\.1\.0:/);
    assert.equal(postRbManifest.principles.length, basePrincipleCount);
    assert.equal(
      postRbManifest.principles.some((p) => p.id === "P-VERF-03"),
      false
    );
    assert.equal(fs.readFileSync(paths.claudeRulesFile, "utf8").includes("P-VERF-03"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
