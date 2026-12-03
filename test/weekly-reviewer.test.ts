/**
 * Wave 2 test coverage: weekly 7-day consolidation, promote/demote lifecycle,
 * harden-suggestion persistence, parse-aware fallback, independent reviewer
 * double-gate, review-mode publishing, post-publish sync-failure auto-rollback,
 * and the dry-run zero-write guarantee.
 *
 * Constraints honored here:
 * - Every sandbox is fs.mkdtempSync(path.join(os.tmpdir(), "evolver-weekly-..."))
 *   and removed in finally; the real $HOME is never touched.
 * - git init/add/commit/tag happen ONLY inside fresh sandbox repos; no git
 *   config is ever written (dist/utils/git.js gitIdentityArgs supplies -c
 *   user.name/user.email fallbacks automatically).
 * - The pack fixture below is a minimal, lint-legal, leak-free methodology pack
 *   built from scratch; the real ../../methodology-pack is read-only reference.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDefaultConfig } from "../dist/config.js";
import { saveCandidates } from "../dist/evolve/candidates.js";
import { runEvolve } from "../dist/evolve/evolver.js";
import { parseCoreSections, readManifest } from "../dist/pack/manifest.js";
import { resolvePaths } from "../dist/paths.js";
import type { EvolverPaths } from "../dist/paths.js";
import { subscribePack } from "../dist/sync/syncer.js";
import type {
  EvolverConfig,
  HardenSuggestion,
  PackManifest,
  PrincipleMeta,
  RedactedIncident,
  VersionScorecard,
} from "../dist/types.js";
import { appendJsonl, ensureDir, writeJsonAtomic } from "../dist/utils/fs.js";
import {
  gitCommitAll,
  gitInit,
  gitListSemverTags,
  gitTag,
  runGit,
} from "../dist/utils/git.js";
import { addDaysToDateString, formatDateInTimezone } from "../dist/utils/time.js";

const TZ = "Asia/Shanghai";

// ---------------------------------------------------------------------------
// Minimal leak-free seed pack (lint-legal: card micro-structure, budgets,
// 1-to-1 CORE/manifest ids+titles, strict skill frontmatter, kebab-case dirs).
// ---------------------------------------------------------------------------

interface CardFields {
  id: string;
  title: string;
  domain: string;
  targetMistakeClass: string;
  playbook: string;
  trigger: string;
  actionText: string;
  antiPattern: string;
  selfCheck: string;
}

const DIAG01: CardFields = {
  id: "P-DIAG-01",
  title: "先证据后结论",
  domain: "diagnosis",
  targetMistakeClass: "premature-patching-without-evidence",
  playbook: "methodology-diagnosis",
  trigger: "遇到报错或异常，准备给出原因判断时。",
  actionText: "先收集日志与最小复现证据，再形成假设并验证。",
  antiPattern: "凭直觉直接下结论或盲目改动。",
  selfCheck: "结论是否有一条可复现证据支撑？",
};

const VERF01: CardFields = {
  id: "P-VERF-01",
  title: "交付前实测验证",
  domain: "verification",
  targetMistakeClass: "unverified-or-stale-completion-claims",
  playbook: "methodology-verification",
  trigger: "完成修改后准备宣称任务完成时。",
  actionText: "运行与改动相关的最小验证命令并核对退出码。",
  antiPattern: "未运行验证就宣称全部通过。",
  selfCheck: "最终改动后是否有实测通过记录？",
};

const VERF03: CardFields = {
  id: "P-VERF-03",
  title: "观察期验证清单",
  domain: "verification",
  targetMistakeClass: "observation-checklist-drift",
  playbook: "methodology-verification",
  trigger: "处于观察期的验证流程需要执行时。",
  actionText: "按清单逐项执行验证并记录结果。",
  antiPattern: "跳过清单凭印象判断。",
  selfCheck: "清单每一项是否有记录？",
};

const DEMOTED_GUIDANCE =
  "观察期验证细则：先核对输入与前置条件，再逐项运行最小验证命令，最后记录每一步的退出码与证据；任何一步失败都必须停止交付并回到诊断流程。";

const SKILLS = [
  {
    name: "methodology-diagnosis",
    path: "skills/methodology-diagnosis/SKILL.md",
    description: "通用问题诊断与根因分析操作步骤",
  },
  {
    name: "methodology-verification",
    path: "skills/methodology-verification/SKILL.md",
    description: "通用交付验证与核对操作步骤",
  },
];

function cardBlock(c: CardFields): string {
  return [
    `### ${c.id} ${c.title}`,
    `- **触发**：${c.trigger}`,
    `- **动作**：${c.actionText}`,
    `- **反模式**：${c.antiPattern}`,
    `- **自检**：${c.selfCheck}`,
  ].join("\n");
}

function coreMarkdown(version: string): string {
  const preamble = [
    `# 核心认知宪章（\`CORE.md\` v${version}）`,
    "",
    "本宪章只保留最高杠杆的通用认知原则，预算受限，禁止泄露任何私密信息。",
    "",
    "## 核心认知原则",
  ].join("\n");
  const cards = [DIAG01, VERF01, VERF03].map(cardBlock).join("\n\n");
  return `${preamble}\n\n${cards}\n`;
}

function seedPack(upstream: string): void {
  for (const s of SKILLS) {
    ensureDir(path.dirname(path.join(upstream, s.path)));
  }
  fs.writeFileSync(path.join(upstream, "CORE.md"), coreMarkdown("1.0.0"));
  const principles = [DIAG01, VERF01, VERF03].map((c, i): PrincipleMeta => ({
    id: c.id,
    title: c.title,
    domain: c.domain,
    status: i === 2 ? "probation" : "active",
    introducedIn: "1.0.0",
    lastTouchedIn: "1.0.0",
    targetMistakeClass: c.targetMistakeClass,
    playbook: c.playbook,
  }));
  const manifest: PackManifest = {
    schemaVersion: 1,
    packVersion: "1.0.0",
    updatedAt: new Date().toISOString(),
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
    principles,
    skills: SKILLS,
    changelogSummary: "Seed release",
  };
  writeJsonAtomic(path.join(upstream, "manifest.json"), manifest);
  const today = formatDateInTimezone(new Date(), TZ);
  fs.writeFileSync(
    path.join(upstream, "CHANGELOG.md"),
    [
      "# Changelog",
      "",
      "All notable changes to this pack will be documented in this file.",
      "",
      `## [1.0.0] - ${today}`,
      "",
      "### Added",
      "- Seed methodology pack.",
      "",
    ].join("\n")
  );
  for (const s of SKILLS) {
    fs.writeFileSync(
      path.join(upstream, s.path),
      [
        "---",
        `name: ${s.name}`,
        `description: ${s.description}`,
        "---",
        "",
        "# 操作步骤",
        "",
        "- 先收集证据，再形成假设。",
        "- 用最小复现验证假设。",
        "",
      ].join("\n")
    );
  }
  gitInit(upstream, "main");
  gitCommitAll(upstream, "seed");
  gitTag(upstream, "v1.0.0");
}

interface Sandbox {
  tmp: string;
  paths: EvolverPaths;
  config: EvolverConfig;
  upstream: string;
}

function createSandbox(): Sandbox {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-weekly-"));
  try {
    const paths = resolvePaths({
      homeDir: tmp,
      evolverHome: path.join(tmp, ".agent-evolver"),
    });
    const upstream = path.join(tmp, "upstream-pack");
    seedPack(upstream);
    const config = createDefaultConfig(paths);
    config.sources.enabled = ["claude"];
    config.targets.enabled = ["claude"];
    config.runner.primary = { adapter: "mock", model: "mock-primary", timeoutSeconds: 30 };
    config.publish.autoGitPush = false;
    subscribePack(upstream, config, paths);
    return { tmp, paths, config, upstream };
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Proposal helpers (schema per parseEvolutionProposal in dist/evolve/prompts.js)
// ---------------------------------------------------------------------------

function baseProposal(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    analysisSummary: "测试提案摘要",
    l0ToL3Findings: [],
    selfCritiquePass: {
      overfittingRisk: "low",
      sideEffectRisk: "low",
      leakageCheckPassed: true,
      notes: "对抗自审通过",
    },
    bumpLevel: "none",
    changelogBullets: [],
    principleChanges: [],
    skillUpdates: [],
    ...overrides,
  });
}

const ADD_CHANGE = {
  action: "add",
  id: "P-VERF-04",
  title: "变更后立即回归核对",
  domain: "verification",
  targetMistakeClass: "unverified-completion-claim",
  playbook: "methodology-verification",
  trigger: "完成变更后准备交付时。",
  actionText: "立即运行最小回归核对并记录结果。",
  antiPattern: "拖延或跳过回归核对。",
  selfCheck: "是否存在变更后的回归记录？",
};

function seedAddEvidence(paths: EvolverPaths): void {
  const now = new Date();
  const date = formatDateInTimezone(now, TZ);
  const evidence: RedactedIncident = {
    id: "fixture-incident", date, arcId: "fixture-arc", sessionIds: ["fixture-session"],
    sources: ["claude"], effectiveVersion: "1.0.0", signalType: "UNVERIFIED_COMPLETION",
    inferredMistakeClass: ADD_CHANGE.targetMistakeClass, severity: "high",
    summary: "Missing verification before completion", contextExcerpt: "The final check did not run",
    createdAt: now.toISOString(), occurredAt: now.toISOString(),
  };
  appendJsonl(path.join(paths.incidentsDir, date + ".jsonl"), evidence);
}

const ADD_PROPOSAL = baseProposal({
  analysisSummary: "新增回归核对原则",
  bumpLevel: "minor",
  changelogBullets: ["新增 P-VERF-04 回归核对原则"],
  principleChanges: [ADD_CHANGE],
});

const PROMOTE_PROPOSAL = baseProposal({
  analysisSummary: "观察期满，转正 P-VERF-03",
  bumpLevel: "patch",
  changelogBullets: ["P-VERF-03 转正为 active"],
  principleChanges: [{ action: "promote", ...VERF03 }],
});

const DEMOTE_PROPOSAL = baseProposal({
  analysisSummary: "下沉 P-VERF-03 操作细则",
  bumpLevel: "patch",
  changelogBullets: ["观察期验证细则下沉至验证技能"],
  principleChanges: [
    {
      action: "demote",
      ...VERF03,
      demoteToSkill: "methodology-verification",
      demotedGuidance: DEMOTED_GUIDANCE,
    },
  ],
});

function makeSeedScorecard(date: string, daysObserved: number): VersionScorecard {
  return {
    date,
    activeVersion: "1.0.0",
    totalSessionsScanned: 2,
    totalArcsScanned: 2,
    totalIncidents: 1,
    reach: {
      deployedTargets: ["claude"],
      sessionsAttributedToLatest: 2,
      sessionsAttributedToOlder: 0,
      sessionsUnattributed: 0,
    },
    positiveEfficacy: {
      mistakeClassCounts: { "unverified-or-stale-completion-claims": 1 },
      highSeverityCount: 0,
    },
    negativeSideEffects: { userCorrectionCount: 0, overrideFrictionByPrinciple: {} },
    verdicts: [
      {
        principleId: "P-VERF-01",
        status: "active",
        introducedIn: "1.0.0",
        daysObserved,
        relevantSessions: daysObserved + 2,
        overrideSignals: 0,
        positiveEvidenceCount: 1,
        verdict: "keep",
        rationale: "种子评分卡：无回归",
      },
      {
        principleId: "P-VERF-03",
        status: "probation",
        introducedIn: "1.0.0",
        daysObserved,
        relevantSessions: daysObserved + 2,
        overrideSignals: 0,
        positiveEvidenceCount: 1,
        verdict: "keep",
        rationale: "种子评分卡：观察中",
      },
    ],
    rollbackDecision: {
      shouldRollback: false,
      tier: "none",
      targetVersion: null,
      offendingPrincipleIds: [],
      reason: "种子评分卡：阈值内",
    },
  };
}

/** relpath -> sha256(content) snapshot of a directory tree (excluding .git). */
function treeHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (current: string, prefix: string): void => {
    for (const ent of fs.readdirSync(current, { withFileTypes: true })) {
      if (ent.name === ".git") continue;
      const full = path.join(current, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) {
        out[rel] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      }
    }
  };
  walk(dir, "");
  return out;
}

function gitState(repoDir: string): { head: string; status: string; tags: string; branches: string } {
  return {
    head: runGit(["rev-parse", "HEAD"], { cwd: repoDir }),
    status: runGit(["status", "--porcelain"], { cwd: repoDir }),
    tags: runGit(["tag", "--list"], { cwd: repoDir }),
    branches: runGit(["branch", "--list"], { cwd: repoDir }),
  };
}

// ---------------------------------------------------------------------------
// 1. Weekly 7-day aggregation
// ---------------------------------------------------------------------------

test("weekly evolve aggregates 7-day scorecards, retros, candidates and budget into the prompt", async () => {
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    const today = formatDateInTimezone(new Date(), TZ);

    // Seed the past 6 days of scorecards + retros (window = 7 days ending today).
    for (let i = 6; i >= 1; i--) {
      const d = addDaysToDateString(today, -i);
      writeJsonAtomic(path.join(paths.evalsDir, `${d}.json`), makeSeedScorecard(d, 7 - i));
      ensureDir(paths.retrosDir);
      fs.writeFileSync(
        path.join(paths.retrosDir, `${d}.md`),
        [
          `# Agent Evolution Retro (${d} / daily)`,
          "",
          "- **Action**: `no_change`",
          "",
          "## Analysis Summary",
          "",
          `周整合种子复盘 ${d}：验证信号平稳，无覆写。`,
          "",
          "## Version Efficacy Scorecard",
          "- seeded",
          "",
        ].join("\n")
      );
    }
    saveCandidates(paths.candidatesFile, [
      {
        mistakeClass: "weekly-observing-seed-class",
        severity: "normal",
        occurrences: 1,
        sessionIds: ["seed-s1"],
        firstSeen: new Date().toISOString(),
        lastSeen: new Date().toISOString(),
        status: "observing",
        proposedDomain: "diagnosis",
        summary: "周整合候选种子：观察中",
      },
    ]);

    // NO incidents today; weekly must still run (no force needed).
    let captured = "";
    const res = await runEvolve(config, paths, {
      mode: "weekly",
      mockHandler: (prompt) => {
        captured = prompt;
        return baseProposal({ analysisSummary: "周整合：维持现状" });
      },
    });

    assert.notEqual(res.action, "no_incidents");
    assert.equal(res.action, "no_change");
    assert.equal(res.scorecard.totalIncidents, 0);

    for (const marker of [
      "近 7 天评分卡汇总",
      "近 7 天复盘摘要",
      "当前 CORE.md 预算占比",
      "每周全局整合重构",
    ]) {
      assert.ok(captured.includes(marker), `weekly prompt missing marker: ${marker}`);
    }
    // 6 seeded scorecards + today's freshly persisted one; 6 seeded retros.
    assert.ok(captured.includes("近 7 天评分卡汇总（7 份"));
    assert.ok(captured.includes("近 7 天复盘摘要（6 份）"));
    // Seeded retro Analysis Summary text is injected.
    assert.ok(captured.includes("周整合种子复盘"));
    assert.ok(captured.includes(`周整合种子复盘 ${addDaysToDateString(today, -3)}`));
    // Seeded principle id appears in the 7-day trend table.
    assert.ok(captured.includes("| P-VERF-01 | active |"));
    // Candidate pool mistakeClass is injected.
    assert.ok(captured.includes("weekly-observing-seed-class"));
    // Budget utilization lines with percentages.
    assert.match(captured, /中文字符：\d+ \/ 2200（\d+%）/);
    assert.match(captured, /原则条数：\d+ \/ 15（\d+%）/);
    assert.match(captured, /字节数：\d+ \/ 12000（\d+%）/);

    // Today's retro file is written.
    const retroFile = path.join(paths.retrosDir, `${today}-weekly.md`);
    assert.ok(fs.existsSync(retroFile));
    assert.ok(fs.readFileSync(retroFile, "utf8").includes("`no_change`"));
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. promote: probation -> active, card content preserved
// ---------------------------------------------------------------------------

test("promote graduates probation P-VERF-03 to active preserving the CORE card", async () => {
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    const corePath = path.join(paths.defaultPackRepo, "CORE.md");
    const coreBefore = fs.readFileSync(corePath, "utf8");
    const cardsBefore = parseCoreSections(coreBefore).cards;
    const today = formatDateInTimezone(new Date(), config.schedule.timezone);
    const deployment = new Date(Date.now() - 3 * 86400_000).toISOString();
    appendJsonl(paths.deploymentsFile, {
      version: "1.0.0", host: os.hostname(), deployedAt: deployment, targets: [],
    });
    const now = new Date().toISOString();
    for (let i = 0; i < config.rollback.windowMinSessions; i++) {
      appendJsonl(path.join(paths.incidentsDir, today + ".jsonl"), {
        id: "clean-context-" + i, date: today, arcId: "clean-context-" + i,
        sources: ["claude"], sessionIds: ["exposed-session-" + i], effectiveVersion: "1.0.0",
        signalType: "MANUAL_RECORD", severity: "normal", inferredMistakeClass: "unrelated-mistake",
        summary: "Unrelated document issue", contextExcerpt: "Unrelated document issue",
        occurredAt: now, createdAt: now,
      } satisfies RedactedIncident);
    }

    const res = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: () => PROMOTE_PROPOSAL,
    });

    assert.equal(res.scorecard?.verdicts.find(({ principleId }) => principleId === "P-VERF-03")?.verdict, "promote");
    assert.equal(res.action, "published");
    assert.equal(res.newVersion, "1.0.1");
    const manifest = readManifest(paths.defaultPackRepo);
    assert.equal(manifest.packVersion, "1.0.1");
    const meta = manifest.principles.find((p) => p.id === "P-VERF-03");
    assert.ok(meta);
    assert.equal(meta.status, "active");
    assert.equal(meta.lastTouchedIn, "1.0.1");
    assert.equal(meta.introducedIn, "1.0.0");

    const coreAfter = fs.readFileSync(corePath, "utf8");
    assert.ok(coreAfter.includes("`CORE.md` v1.0.1"));
    // Card content (id/title/body) preserved verbatim across the graduation.
    assert.deepEqual(parseCoreSections(coreAfter).cards, cardsBefore);
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. demote sinks into SKILL.md + idempotent repeat
// ---------------------------------------------------------------------------

test("demote sinks guidance into SKILL.md and a repeat demote is idempotent", async () => {
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    const corePath = path.join(paths.defaultPackRepo, "CORE.md");
    const skillFile = path.join(
      paths.defaultPackRepo,
      "skills",
      "methodology-verification",
      "SKILL.md"
    );

    const res1 = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: () => DEMOTE_PROPOSAL,
    });
    assert.equal(res1.action, "published");
    assert.equal(res1.newVersion, "1.0.1");

    const skill1 = fs.readFileSync(skillFile, "utf8");
    assert.ok(skill1.includes("## 下沉细则（从 CORE.md 迁入）"));
    assert.ok(skill1.includes("### P-VERF-03"));
    assert.ok(skill1.includes(DEMOTED_GUIDANCE));
    assert.ok(!fs.readFileSync(corePath, "utf8").includes("P-VERF-03"));
    const manifest1 = readManifest(paths.defaultPackRepo);
    assert.ok(!manifest1.principles.some((p) => p.id === "P-VERF-03"));
    assert.ok(!JSON.stringify(manifest1).includes("P-VERF-03"));

    // Same proposal again: sink must be byte-idempotent, version still bumps.
    const res2 = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: () => DEMOTE_PROPOSAL,
    });
    assert.equal(res2.action, "published");
    assert.equal(res2.newVersion, "1.0.2");
    const skill2 = fs.readFileSync(skillFile, "utf8");
    assert.equal(skill2, skill1);
    assert.equal(skill2.split("### P-VERF-03").length - 1, 1);
    assert.equal(readManifest(paths.defaultPackRepo).packVersion, "1.0.2");
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. hardenSuggestions persistence (scorecard-derived + proposal-derived)
// ---------------------------------------------------------------------------

test("harden suggestions persist from both the scorecard verdict and the proposal", async () => {
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    const today = formatDateInTimezone(new Date(), TZ);
    const nowIso = new Date().toISOString();

    // 3 target-class incidents today across 3 independent sessions -> the
    // ACTIVE P-VERF-01 earns a deterministic "harden" verdict (>=3 / >=2).
    ensureDir(paths.incidentsDir);
    const lines = ["s1", "s2", "s3"].map((sid, i) =>
      JSON.stringify({
        id: `seed-harden-${i}`,
        date: today,
        arcId: `arc-${sid}`,
        sources: ["claude"],
        sessionIds: [sid],
        effectiveVersion: "1.0.0",
        signalType: "UNVERIFIED_COMPLETION",
        severity: "normal",
        summary: "宣称完成但未实测验证",
        contextExcerpt: "已完成，全部通过（未运行验证命令）",
        createdAt: nowIso,
        occurredAt: nowIso,
        inferredMistakeClass: "unverified-or-stale-completion-claims",
      })
    );
    fs.writeFileSync(path.join(paths.incidentsDir, `${today}.jsonl`), lines.join("\n") + "\n");

    const res = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: () =>
        baseProposal({
          analysisSummary: "固化反复失效的交付检查",
          hardenSuggestions: [
            {
              title: "将反复失效的交付检查固化为钩子",
              targetMistakeClass: "some-recurring-class",
              mechanism: "hook",
              description: "在交付前自动运行确定性检查钩子，阻止未验证的完成宣称。",
              relatedPrincipleId: "P-DIAG-01",
            },
          ],
        }),
    });

    assert.equal(res.action, "no_change");
    assert.equal(res.scorecard.totalIncidents, 3);
    const verdict = res.scorecard.verdicts.find((v) => v.principleId === "P-VERF-01");
    assert.ok(verdict);
    assert.equal(verdict.verdict, "harden");

    const persisted = JSON.parse(
      fs.readFileSync(paths.hardenSuggestionsFile, "utf8")
    ) as HardenSuggestion[];
    const fromScorecard = persisted.find(
      (s) => s.relatedPrincipleId === "P-VERF-01" && s.mechanism === "lint"
    );
    assert.ok(fromScorecard);
    assert.equal(fromScorecard.targetMistakeClass, "unverified-or-stale-completion-claims");
    const fromProposal = persisted.find(
      (s) => s.targetMistakeClass === "some-recurring-class" && s.mechanism === "hook"
    );
    assert.ok(fromProposal);
    assert.equal(fromProposal.relatedPrincipleId, "P-DIAG-01");

    const retro = fs.readFileSync(res.retroPath, "utf8");
    assert.ok(retro.includes("## Harden Suggestions"));
    assert.ok(retro.includes(fromScorecard.title));
    assert.ok(retro.includes("将反复失效的交付检查固化为钩子"));
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. fallback on invalid primary JSON
// ---------------------------------------------------------------------------

test("invalid primary JSON triggers the parse-aware fallback runner", async () => {
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    config.runner.fallback = { adapter: "mock", model: "mock-fallback", timeoutSeconds: 30 };
    let calls = 0;
    const res = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: () => {
        calls += 1;
        return calls === 1
          ? "this is { not valid JSON"
          : baseProposal({ analysisSummary: "兜底提案：无变更" });
      },
    });
    assert.equal(calls, 2);
    assert.equal(res.usedFallback, true);
    assert.equal(res.runnerUsed, "mock/mock-fallback");
    assert.equal(res.action, "no_change");
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. reviewer double-gate (Case A: rejection; Case B: approval, fresh sandbox)
// ---------------------------------------------------------------------------

test("reviewer rejection blocks publish and leaves the live pack byte-unchanged", async () => {
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    seedAddEvidence(paths);
    config.runner.reviewer = { adapter: "mock", model: "mock-reviewer", timeoutSeconds: 30 };
    const corePath = path.join(paths.defaultPackRepo, "CORE.md");
    const coreBefore = fs.readFileSync(corePath, "utf8");
    const gitBefore = gitState(paths.defaultPackRepo);

    const res = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: (prompt) =>
        prompt.includes("独立对抗审校员")
          ? JSON.stringify({
              approved: false,
              blockingIssues: ["overfitting risk"],
              warnings: [],
              notes: "reject",
            })
          : ADD_PROPOSAL,
    });

    assert.equal(res.action, "reviewer_rejected");
    assert.equal(res.status, "reviewer_rejected");
    assert.ok(res.reviewerOutcome);
    assert.equal(res.reviewerOutcome.approved, false);
    assert.deepEqual(res.reviewerOutcome.blockingIssues, ["overfitting risk"]);

    assert.equal(readManifest(paths.defaultPackRepo).packVersion, "1.0.0");
    assert.equal(fs.readFileSync(corePath, "utf8"), coreBefore);
    assert.equal(runGit(["tag", "--list"], { cwd: paths.defaultPackRepo }), "v1.0.0");
    assert.equal(runGit(["status", "--porcelain"], { cwd: paths.defaultPackRepo }), "");
    assert.equal(gitState(paths.defaultPackRepo).head, gitBefore.head);
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

test("reviewer approval publishes v1.1.0 with the new probation principle", async () => {
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    seedAddEvidence(paths);
    config.runner.reviewer = { adapter: "mock", model: "mock-reviewer", timeoutSeconds: 30 };

    const res = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: (prompt) =>
        prompt.includes("独立对抗审校员")
          ? JSON.stringify({ approved: true, blockingIssues: [], warnings: [], notes: "ok" })
          : ADD_PROPOSAL,
    });

    assert.equal(res.action, "published");
    assert.equal(res.newVersion, "1.1.0");
    assert.ok(res.reviewerOutcome);
    assert.equal(res.reviewerOutcome.approved, true);
    const manifest = readManifest(paths.defaultPackRepo);
    assert.equal(manifest.packVersion, "1.1.0");
    const added = manifest.principles.find((p) => p.id === "P-VERF-04");
    assert.ok(added);
    assert.equal(added.status, "probation");
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. publish.mode "review": review branch + artifacts, main tree untouched
// ---------------------------------------------------------------------------

test("publish.mode review stages a review branch and artifacts without touching main", async () => {
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    seedAddEvidence(paths);
    config.publish.mode = "review";
    const repo = paths.defaultPackRepo;
    const corePath = path.join(repo, "CORE.md");
    const coreBefore = fs.readFileSync(corePath, "utf8");
    const gitBefore = gitState(repo);

    const res = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: () => ADD_PROPOSAL,
    });

    assert.equal(res.action, "review_pending");
    const expectedBranch = `evolve/review-${res.date}-v1.1.0`;
    assert.equal(res.reviewBranch, expectedBranch);
    // Branch ref really exists (rev-parse throws otherwise).
    runGit(["rev-parse", "--verify", `refs/heads/${expectedBranch}`], { cwd: repo });

    // Main working tree / HEAD / index untouched.
    assert.equal(readManifest(repo).packVersion, "1.0.0");
    assert.equal(fs.readFileSync(corePath, "utf8"), coreBefore);
    assert.equal(runGit(["status", "--porcelain"], { cwd: repo }), "");
    assert.equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo }), "main");
    assert.equal(gitState(repo).head, gitBefore.head);

    // Branch tree carries the staged v1.1.0 manifest + new principle.
    const branchManifest = JSON.parse(
      runGit(["show", `${expectedBranch}:manifest.json`], { cwd: repo })
    ) as PackManifest;
    assert.equal(branchManifest.packVersion, "1.1.0");
    assert.ok(branchManifest.principles.some((p) => p.id === "P-VERF-04"));

    const jsonPath = path.join(paths.reviewsDir, `${res.date}-v1.1.0.json`);
    const mdPath = path.join(paths.reviewsDir, `${res.date}-v1.1.0.md`);
    assert.ok(fs.existsSync(jsonPath));
    assert.ok(fs.existsSync(mdPath));
    const artifact = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
      reviewBranch: string | null;
    };
    assert.equal(artifact.reviewBranch, expectedBranch);
    assert.equal(res.reviewArtifactPath, jsonPath);
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. post-publish sync failure -> automatic rollback to previous stable tag
// ---------------------------------------------------------------------------

test("post-publish sync failure auto-rolls back to the previous stable tag", async () => {
  // Failure injection: make paths.syncStateFile a DIRECTORY so syncNow's
  // writeJsonAtomic rename throws EISDIR (whose message contains os.tmpdir() path).
  // Both evolver and publishPack/rollbackPack must sanitize local paths before
  // writing public manifest/CHANGELOG so lintPack passes and rollback completes.
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    seedAddEvidence(paths);
    fs.rmSync(paths.syncStateFile, { force: true });
    fs.mkdirSync(paths.syncStateFile);

    const res = await runEvolve(config, paths, {
      mode: "daily",
      force: true,
      mockHandler: () => ADD_PROPOSAL,
    });

    assert.equal(res.action, "rolled_back");
    assert.equal(res.rolledBackFromTag, "v1.0.0");
    assert.equal(res.newVersion, "1.1.1");

    const manifest = readManifest(paths.defaultPackRepo);
    assert.equal(manifest.packVersion, "1.1.1");
    assert.equal(manifest.principles.length, 3);
    assert.ok(!manifest.principles.some((p) => p.id === "P-VERF-04"));
    assert.equal(manifest.changelogSummary.includes("/tmp/"), false);
    const core = fs.readFileSync(path.join(paths.defaultPackRepo, "CORE.md"), "utf8");
    assert.ok(!core.includes("P-VERF-04"));
    assert.ok(core.includes("`CORE.md` v1.1.1"));

    const tags = gitListSemverTags(paths.defaultPackRepo);
    assert.ok(tags.includes("v1.0.0"));
    assert.ok(tags.includes("v1.1.1"));

    const retro = fs.readFileSync(res.retroPath, "utf8");
    assert.ok(retro.includes("post-publish sync failed"));
    assert.ok(retro.includes("rolled back to v1.0.0 as v1.1.1"));
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. dry-run: zero writes anywhere
// ---------------------------------------------------------------------------

test("dry-run performs zero writes across private dir, pack repo and git state", async () => {
  const sb = createSandbox();
  try {
    const { paths, config } = sb;
    const today = formatDateInTimezone(new Date(), TZ);
    const yesterday = addDaysToDateString(today, -1);

    // Seeded old evals/retros/candidates that must remain byte-identical.
    writeJsonAtomic(path.join(paths.evalsDir, `${yesterday}.json`), makeSeedScorecard(yesterday, 1));
    ensureDir(paths.retrosDir);
    fs.writeFileSync(
      path.join(paths.retrosDir, `${yesterday}.md`),
      `# Retro ${yesterday}\n\n## Analysis Summary\n\n昨日复盘种子：无变更。\n`
    );
    saveCandidates(paths.candidatesFile, [
      {
        mistakeClass: "dry-run-seed-class",
        severity: "normal",
        occurrences: 1,
        sessionIds: ["dry-seed-s1"],
        firstSeen: new Date().toISOString(),
        lastSeen: new Date().toISOString(),
        status: "observing",
        proposedDomain: "diagnosis",
        summary: "干跑候选种子",
      },
    ]);

    // A claude session that WOULD create an UNVERIFIED_COMPLETION incident
    // (edit tool_use followed by a completion claim without verification).
    const projDir = path.join(paths.claudeProjectsDir, "demo");
    ensureDir(projDir);
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(projDir, "s-dry.jsonl"),
      [
        JSON.stringify({
          type: "user",
          sessionId: "s-dry",
          cwd: "/work/sample",
          timestamp: nowIso,
          message: { role: "user", content: "Fix issue" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "s-dry",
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
          sessionId: "s-dry",
          cwd: "/work/sample",
          timestamp: nowIso,
          message: { role: "assistant", content: "已完成，全部通过！" },
        }),
      ].join("\n") + "\n"
    );

    const before = {
      priv: treeHashes(paths.privateDir),
      pack: treeHashes(paths.defaultPackRepo),
      git: gitState(paths.defaultPackRepo),
    };

    let calls = 0;
    let captured = "";
    const res = await runEvolve(config, paths, {
      mode: "daily",
      dryRun: true,
      mockHandler: (prompt) => {
        calls += 1;
        captured = prompt;
        return ADD_PROPOSAL;
      },
    });

    assert.equal(calls, 1);
    assert.equal(res.action, "review_pending");
    assert.equal(res.reviewArtifactPath, null);
    assert.equal(res.reviewBranch, null);
    // The session really would produce an incident (it is in the prompt)...
    assert.ok(captured.includes("本期脱敏摩擦/事故证据 (1 条)"));
    assert.ok(captured.includes("UNVERIFIED_COMPLETION"));

    // ...yet nothing was written anywhere.
    const after = {
      priv: treeHashes(paths.privateDir),
      pack: treeHashes(paths.defaultPackRepo),
      git: gitState(paths.defaultPackRepo),
    };
    assert.deepEqual(after, before);
    assert.ok(!fs.existsSync(path.join(paths.privateDir, "evolve.lock")));
    assert.ok(!fs.existsSync(path.join(paths.evalsDir, `${today}.json`)));
    assert.ok(!fs.existsSync(path.join(paths.retrosDir, `${today}.md`)));
    assert.ok(!fs.existsSync(path.join(paths.retrosDir, `${today}-daily.md`)));
    assert.ok(!fs.existsSync(path.join(paths.retrosDir, `${today}-weekly.md`)));
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});
