import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { EvolutionProposal, PackManifest, RedactedIncident } from "../src/types.js";

function built<T>(relative: string): Promise<T> {
  return import(new URL("../dist/" + relative, import.meta.url).href) as Promise<T>;
}

const [
  { createDefaultConfig, saveConfig },
  { enableProject },
  { advanceLastSuccessfulDailyAt, loadEvolveState, resolveDailyReviewWindow },
  { runEvolve, runScopedEvolve },
  { runProjectEvolve },
  { describeEvolutionFailure, renderEvolutionReport },
  { resolvePaths, resolveProjectPrivatePaths, resolveProjectRepoPaths },
  { appendJsonl, ensureDir, writeJsonAtomic },
  { addDaysToDateString, formatDateInTimezone },
] = await Promise.all([
  built<typeof import("../src/config.js")>("config.js"),
  built<typeof import("../src/commands/project.js")>("commands/project.js"),
  built<typeof import("../src/evolve/evolve-state.js")>("evolve/evolve-state.js"),
  built<typeof import("../src/evolve/evolver.js")>("evolve/evolver.js"),
  built<typeof import("../src/evolve/project-evolver.js")>("evolve/project-evolver.js"),
  built<typeof import("../src/evolve/report-content.js")>("evolve/report-content.js"),
  built<typeof import("../src/paths.js")>("paths.js"),
  built<typeof import("../src/utils/fs.js")>("utils/fs.js"),
  built<typeof import("../src/utils/time.js")>("utils/time.js"),
]);

const TZ = "Asia/Shanghai";

function setupEnv(t: { after(fn: () => void): void }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ae-wm-rev-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const homeDir = path.join(tmp, "home");
  const paths = resolvePaths({ homeDir, evolverHome: path.join(homeDir, ".agent-evolver") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.schedule.timezone = TZ;
  config.paseo.enabled = "off";
  config.sources.enabled = [];
  config.sources.autoDetect = false;
  config.targets.enabled = ["shared-agents"];
  config.publish.mode = "auto";
  config.publish.autoGitCommitTag = false;
  config.publish.autoGitPush = false;
  config.runner.primary = { adapter: "mock", model: "fixture", timeoutSeconds: 10 };
  config.runner.reviewer = null;
  config.redaction.globalDenylistPatterns = ["astralink"];

  const manifest: PackManifest = {
    schemaVersion: 1,
    packVersion: "1.0.0",
    updatedAt: "2026-12-01T00:00:00.000Z",
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 14, maxBytes: 12000 },
    principles: [
      {
        id: "P-DIAG-01",
        title: "先证据后结论",
        domain: "diagnosis",
        status: "active",
        introducedIn: "1.0.0",
        lastTouchedIn: "1.0.0",
        targetMistakeClass: "premature-patching",
        playbook: "methodology-diagnosis",
      },
    ],
    skills: [{ name: "methodology-diagnosis", path: "skills/methodology-diagnosis/SKILL.md", description: "通用问题诊断与根因分析标准化操作流程与检查清单" }],
    changelogSummary: "Initial",
  };

  ensureDir(paths.defaultPackRepo);
  writeJsonAtomic(path.join(paths.defaultPackRepo, "manifest.json"), manifest);
  fs.writeFileSync(
    path.join(paths.defaultPackRepo, "CORE.md"),
    [
      "# 通用方法论",
      "",
      "## 核心认知原则",
      "",
      "### P-DIAG-01 先证据后结论",
      "- **触发**：准备排障前。",
      "- **动作**：先读日志与源码证据。",
      "- **反模式**：猜测修改。",
      "- **自检**：是否看到第一手证据？",
      "",
    ].join("\n"),
  );
  ensureDir(path.join(paths.defaultPackRepo, "skills", "methodology-diagnosis"));
  fs.writeFileSync(
    path.join(paths.defaultPackRepo, "skills", "methodology-diagnosis", "SKILL.md"),
    "---\nname: methodology-diagnosis\ndescription: 通用问题诊断与根因分析标准化操作流程与检查清单\n---\n\n# 诊断\n",
  );
  saveConfig(paths, config);
  return { tmp, homeDir, paths, config };
}

function makeIncident(id: string, recordedAtIso: string, overrides: Partial<RedactedIncident> = {}): RedactedIncident {
  const date = formatDateInTimezone(new Date(recordedAtIso), TZ);
  return {
    id,
    date,
    arcId: `arc-${id}`,
    sources: ["claude"],
    sessionIds: [`sess-${id}`],
    effectiveVersion: "1.0.0",
    signalType: "USER_CORRECTION",
    severity: "high",
    summary: `Incident ${id}`,
    contextExcerpt: `Evidence ${id}`,
    createdAt: recordedAtIso,
    occurredAt: recordedAtIso,
    scope: "global",
    ...overrides,
  };
}

function addPrincipleProposal(
  id: string,
  title = "最终交付前运行实测验证",
  mistakeClass = "unverified-completion-check-" + id.toLowerCase(),
  evidenceIncidentIds?: string[],
): EvolutionProposal {
  const isProject = id.startsWith("PP-");
  return {
    analysisSummary: "新增原则 " + id,
    l0ToL3Findings: [
      {
        mistakeClass,
        l0Symptom: "未测试直接宣称完成",
        l1ActionError: "跳过测试",
        l2ProcessGap: "缺少校验步骤",
        l3CognitiveRootCause: "误把编辑当成运行正确",
        severity: "high",
        recommendedAction: "promote_principle",
        ...(evidenceIncidentIds ? { evidenceIncidentIds } : {}),
      },
    ],
    selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "OK" },
    bumpLevel: "minor",
    changelogBullets: ["Add " + id],
    reportHighlights: ["要求修改后必须实测验证再交付"],
    principleChanges: [
      {
        action: "add",
        id,
        title,
        domain: "verification",
        targetMistakeClass: mistakeClass,
        playbook: isProject ? "" : "methodology-diagnosis",
        trigger: "修改完代码准备汇报完成时。",
        actionText: "运行最小验证命令并查看实际退出码与输出。",
        antiPattern: "直接宣称修改生效却没跑测试。",
        selfCheck: "最后编辑后是否有实测通过输出？",
      },
    ],
    skillUpdates: [],
  };
}

function noChangeProposal(summary = "仅记录候选，不改动规则"): EvolutionProposal {
  return {
    analysisSummary: summary,
    l0ToL3Findings: [],
    selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "OK" },
    bumpLevel: "none",
    changelogBullets: [],
    principleChanges: [],
    skillUpdates: [],
  };
}

test("daily watermark recovers multi-day backlog, caps at 30 days, and skips dry-run/date/rejected runs", async (t) => {
  const { paths, config } = setupEnv(t);
  const now = Date.now();
  const daysAgoIso = (days: number) => new Date(now - days * 24 * 3600 * 1000).toISOString();

  // Baseline watermark 5 days ago; incidents from 4 days ago (missed due to failures) & 40 days ago (beyond 30d cap).
  advanceLastSuccessfulDailyAt(paths.evolveStateFile, paths.lockFile, daysAgoIso(5));
  const missed4d = makeIncident("missed-4d", daysAgoIso(4));
  const missed2h = makeIncident("missed-2h", new Date(now - 2 * 3600 * 1000).toISOString());
  const tooOld40d = makeIncident("too-old-40d", daysAgoIso(40));
  for (const inc of [missed4d, missed2h, tooOld40d]) {
    appendJsonl(path.join(paths.incidentsDir, inc.date + ".jsonl"), inc);
  }

  // Dry-run and explicit --date must NEVER advance watermark.
  const dryRes = await runEvolve(config, paths, {
    mode: "daily", dryRun: true, force: true, skipCollect: true,
    mockHandler: () => JSON.stringify(noChangeProposal()),
  });
  assert.equal(dryRes.action, "no_change");
  assert.equal(loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt, daysAgoIso(5));

  const pastDate = addDaysToDateString(formatDateInTimezone(new Date(now), TZ), -1);
  await runEvolve(config, paths, {
    mode: "daily", date: pastDate, force: true, skipCollect: true,
    mockHandler: () => JSON.stringify(noChangeProposal()),
  });
  assert.equal(loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt, daysAgoIso(5));

  // Lint failure leaves watermark at 5 days ago so missed incidents remain eligible next time.
  const lintRejected = await runEvolve(config, paths, {
    mode: "daily", skipCollect: true,
    mockHandler: () => JSON.stringify(addPrincipleProposal("P-VERF-09", "包含 astralink 泄露词", undefined, ["missed-2h"])),
  });
  assert.equal(lintRejected.action, "lint_rejected");
  assert.equal(loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt, daysAgoIso(5));

  // Successful daily run captures 4-day-old backlog + 2h incident, ignoring already-processed or >30d window if truncated.
  let seenPrompt = "";
  const okRes = await runEvolve(config, paths, {
    mode: "daily", skipCollect: true,
    mockHandler: (prompt) => {
      seenPrompt = prompt;
      // Simulate a late incident recorded AFTER collection cutoff while model is running.
      const duringRunIso = new Date(Date.now() + 30).toISOString();
      const duringRun = makeIncident("during-run", duringRunIso);
      appendJsonl(path.join(paths.incidentsDir, duringRun.date + ".jsonl"), duringRun);
      return JSON.stringify(noChangeProposal());
    },
  });
  assert.equal(okRes.action, "no_change");
  assert.match(seenPrompt, /missed-4d/);
  assert.match(seenPrompt, /missed-2h/);
  assert.doesNotMatch(seenPrompt, /too-old-40d/);
  assert.ok(okRes.reviewWindow);
  const newWatermark = loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt!;
  assert.ok(Date.parse(newWatermark) > Date.parse(daysAgoIso(5)));

  await new Promise((resolve) => setTimeout(resolve, 60));

  // Next daily run picks up ONLY the incident recorded after the previous cutoff.
  let secondPrompt = "";
  const nextRes = await runEvolve(config, paths, {
    mode: "daily", skipCollect: true,
    mockHandler: (prompt) => {
      secondPrompt = prompt;
      return JSON.stringify(noChangeProposal());
    },
  });
  assert.equal(nextRes.action, "no_change");
  assert.match(secondPrompt, /"id":"during-run"/);
  assert.doesNotMatch(secondPrompt, /"id":"missed-4d"/);

  // Window capped at 30 days reports truncated: true.
  const staleState = path.join(path.dirname(paths.evolveStateFile), "stale-evolve-state.json");
  writeJsonAtomic(staleState, { schemaVersion: 1, lastSuccessfulDailyAt: daysAgoIso(45) });
  const capped = resolveDailyReviewWindow({ stateFile: staleState, nowMs: now, timezone: TZ });
  assert.equal(capped.source, "watermark");
  assert.equal(capped.truncatedToMaxDays, true);
  assert.equal(Math.round((capped.toMs - capped.fromMs) / (24 * 3600 * 1000)), 30);
});

test("scoped daily watermarks isolate project failures from global progress", async (t) => {
  const { tmp, paths, config } = setupEnv(t);
  const projectRoot = path.join(tmp, "proj-a");
  ensureDir(projectRoot);
  fs.writeFileSync(path.join(projectRoot, "AGENTS.md"), "# Proj A\n");
  const enabled = enableProject(config, paths, { dir: projectRoot, publishMode: "auto" });
  const updatedConfig = enabled.config;
  updatedConfig.runner.reviewer = { adapter: "mock", model: "review-fixture", timeoutSeconds: 10 };
  saveConfig(paths, updatedConfig);

  const privatePaths = resolveProjectPrivatePaths(paths, enabled.project.id);
  const now = Date.now();
  const threeDaysAgo = new Date(now - 3 * 24 * 3600 * 1000).toISOString();
  const twoDaysAgo = new Date(now - 2 * 24 * 3600 * 1000).toISOString();
  advanceLastSuccessfulDailyAt(paths.evolveStateFile, paths.lockFile, threeDaysAgo);
  advanceLastSuccessfulDailyAt(privatePaths.evolveStateFile, privatePaths.lockFile, threeDaysAgo);

  const gInc = makeIncident("g-1", twoDaysAgo, { scope: "global" });
  const pInc = makeIncident("p-1", twoDaysAgo, { scope: "project", projectId: enabled.project.id });
  appendJsonl(path.join(paths.incidentsDir, gInc.date + ".jsonl"), gInc);
  appendJsonl(path.join(privatePaths.incidentsDir, pInc.date + ".jsonl"), pInc);

  // Project keeps returning identical reviewer blocking issue -> fails; global succeeds with no_change.
  const scoped = await runScopedEvolve(updatedConfig, paths, {
    mode: "daily",
    scope: "all",
    skipCollect: true,
    mockHandler: (prompt) => {
      if (/项目演进独立红队评审/.test(prompt)) {
        return JSON.stringify({ approved: false, blockingIssues: ["needs more evidence"], warnings: [], notes: "reject" });
      }
      if (/项目演进复盘|独立复核修订.*项目规则/.test(prompt)) {
        return JSON.stringify(addPrincipleProposal("PP-VERF-01", "项目验收实测", undefined, ["p-1"]));
      }
      return JSON.stringify(noChangeProposal());
    },
  });

  assert.equal(scoped.ok, false);
  assert.equal(scoped.global?.action, "no_change");
  assert.ok(Date.parse(loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt!) > Date.parse(threeDaysAgo));
  assert.equal(loadEvolveState(privatePaths.evolveStateFile).lastSuccessfulDailyAt, threeDaysAgo);
});

test("reviewer rejection triggers bounded revision loop: pass after revision, converge to no_change, and cap at 2 rounds", async (t) => {
  const { paths, config } = setupEnv(t);
  config.runner.reviewer = { adapter: "mock", model: "review-fixture", timeoutSeconds: 10 };
  const inc = makeIncident("rev-inc", new Date().toISOString());
  appendJsonl(path.join(paths.incidentsDir, inc.date + ".jsonl"), inc);

  // Case 1: Rejected once -> revised -> approved -> published.
  let reviewCalls = 0;
  let revisionPrompts: string[] = [];
  const passRes = await runEvolve(config, paths, {
    mode: "daily", skipCollect: true,
    mockHandler: (prompt) => {
      if (prompt.includes("你是一名独立对抗审校员")) {
        reviewCalls++;
        return reviewCalls === 1
          ? JSON.stringify({ approved: false, blockingIssues: ["title needs precision"], warnings: [], notes: "fix title" })
          : JSON.stringify({ approved: true, blockingIssues: [], warnings: [], notes: "looks good" });
      }
      if (prompt.includes("# 独立复核修订")) {
        revisionPrompts.push(prompt);
        return JSON.stringify(addPrincipleProposal("P-VERF-02", "交付前执行最小实测验证", undefined, ["rev-inc"]));
      }
      return JSON.stringify(addPrincipleProposal("P-VERF-02", "模糊标题", undefined, ["rev-inc"]));
    },
  });
  assert.equal(passRes.action, "published");
  assert.equal(reviewCalls, 2);
  assert.equal(revisionPrompts.length, 1);
  assert.match(revisionPrompts[0]!, /title needs precision/);

  // Case 2: Rejected -> revised to bumpLevel: none -> converges to no_change and advances watermark.
  const prevWm = loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt!;
  await new Promise((resolve) => setTimeout(resolve, 25));
  const convergeInc = makeIncident("rev-inc-2", new Date().toISOString());
  appendJsonl(path.join(paths.incidentsDir, convergeInc.date + ".jsonl"), convergeInc);
  await new Promise((resolve) => setTimeout(resolve, 25));
  const convergeRes = await runEvolve(config, paths, {
    mode: "daily", skipCollect: true,
    mockHandler: (prompt) => {
      if (prompt.includes("你是一名独立对抗审校员")) {
        return JSON.stringify({ approved: false, blockingIssues: ["drop premature rule"], warnings: [], notes: "drop" });
      }
      if (prompt.includes("# 独立复核修订")) {
        return JSON.stringify(noChangeProposal("主动收敛为候选观察"));
      }
      return JSON.stringify(addPrincipleProposal("P-VERF-03", undefined, undefined, ["rev-inc-2"]));
    },
  });
  assert.equal(convergeRes.action, "no_change");
  assert.ok(Date.parse(loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt!) > Date.parse(prevWm));

  // Case 3: Distinct blocking issues on every review -> bounded at 2 revisions (3 review calls), no watermark advance.
  const wmBeforeCap = loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt!;
  await new Promise((resolve) => setTimeout(resolve, 25));
  const capInc = makeIncident("rev-inc-3", new Date().toISOString());
  appendJsonl(path.join(paths.incidentsDir, capInc.date + ".jsonl"), capInc);
  await new Promise((resolve) => setTimeout(resolve, 25));
  let capReviewCalls = 0;
  let capRepairCalls = 0;
  const capRes = await runEvolve(config, paths, {
    mode: "daily", skipCollect: true,
    mockHandler: (prompt) => {
      if (prompt.includes("你是一名独立对抗审校员")) {
        capReviewCalls++;
        return JSON.stringify({ approved: false, blockingIssues: ["issue-" + capReviewCalls], warnings: [], notes: "still blocked" });
      }
      if (prompt.includes("# 独立复核修订")) {
        capRepairCalls++;
        return JSON.stringify(addPrincipleProposal("P-VERF-04", "修订轮次 " + capRepairCalls, undefined, ["rev-inc-3"]));
      }
      return JSON.stringify(addPrincipleProposal("P-VERF-04", undefined, undefined, ["rev-inc-3"]));
    },
  });
  assert.equal(capRes.action, "reviewer_rejected");
  assert.equal(capRepairCalls, 2);
  assert.equal(capReviewCalls, 3);
  assert.equal(loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt, wmBeforeCap);

  // Case 4: Project-level reviewer early stop on repeated identical blocking issues.
  const repo = path.join(os.tmpdir(), "ae-proj-rev-" + Date.now());
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  ensureDir(repo);
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "# Repo\n");
  const { config: pConfig, project } = enableProject(config, paths, { dir: repo, publishMode: "auto" });
  const projPrivate = resolveProjectPrivatePaths(paths, project.id);
  const projInc = makeIncident("proj-rev-1", new Date().toISOString(), { scope: "project", projectId: project.id });
  appendJsonl(path.join(projPrivate.incidentsDir, projInc.date + ".jsonl"), projInc);
  assert.equal(fs.existsSync(resolveProjectRepoPaths(repo).agentsMdFile), true);
  let projReviewCalls = 0;
  let projRepairCalls = 0;
  const projRes = await runProjectEvolve(pConfig, paths, project, {
    mode: "daily", force: true, skipCollect: true,
    mockHandler: (prompt) => {
      if (prompt.includes("项目演进独立红队评审")) {
        projReviewCalls++;
        return JSON.stringify({ approved: false, blockingIssues: ["same project blocker"], warnings: [], notes: "reject" });
      }
      if (prompt.includes("# 独立复核修订")) {
        projRepairCalls++;
      }
      return JSON.stringify(addPrincipleProposal("PP-VERF-09", undefined, undefined, ["proj-rev-1"]));
    },
  });
  assert.equal(projRes.action, "reviewer_rejected");
  assert.equal(projRepairCalls, 1);
  assert.equal(projReviewCalls, 2);
});

test("weekly failure report keeps auto-retry wording plus troubleshooting hint, and daily report displays reviewWindow", () => {
  const createdAt = new Date("2026-12-04T03:00:00.000Z");
  const weeklyFailure = renderEvolutionReport({
    createdAt,
    timezone: TZ,
    mode: "weekly",
    scope: "global",
    trigger: "scheduler",
    version: "1.0.0",
    projects: [],
    failure: describeEvolutionFailure(new Error("Runner HTTP 500")),
  });
  assert.equal(weeklyFailure.metadata.outcome, "failed");
  assert.match(weeklyFailure.markdown, /下次定时进化会自动重试/);
  assert.match(weeklyFailure.markdown, /\*\*可选\*\*：可展开下方技术细节排查原因；排查后可主动重新运行周度进化，或等待下次定时任务自动执行。/);

  const dailyReport = renderEvolutionReport({
    createdAt,
    timezone: TZ,
    mode: "daily",
    scope: "global",
    trigger: "scheduler",
    version: "1.0.0",
    projects: [],
    global: {
      action: "no_change",
      status: "no_change",
      date: "2026-12-04",
      retroPath: "retro.md",
      newIncidents: 3,
      reviewWindow: {
        from: "2026-12-02T19:00:00.000Z",
        to: "2026-12-04T19:00:00.000Z",
        truncated: true,
      },
      scorecard: {
        date: "2026-12-04",
        activeVersion: "1.0.0",
        totalSessionsScanned: 5,
        totalArcsScanned: 4,
        totalIncidents: 3,
        reach: { deployedTargets: [], sessionsAttributedToLatest: 4, sessionsAttributedToOlder: 1, sessionsUnattributed: 0 },
        positiveEfficacy: { mistakeClassCounts: {}, highSeverityCount: 0 },
        negativeSideEffects: { userCorrectionCount: 0, overrideFrictionByPrinciple: {} },
        verdicts: [],
        rollbackDecision: { shouldRollback: false, tier: "none", targetVersion: null, offendingPrincipleIds: [], reason: "" },
      },
    },
  });
  assert.match(dailyReport.markdown, /复盘时段/);
  assert.match(dailyReport.markdown, /已按 30 天上限截断/);
});
