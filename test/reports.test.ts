import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadRecentRetros } from "../dist/evolve/eval.js";
import type { EvolveResult } from "../dist/evolve/evolver.js";
import { describeEvolutionFailure, renderEvolutionReport, type ReportRun } from "../dist/evolve/report-content.js";
import { isReportId, listReports, pruneReports, readReport, writeReport } from "../dist/evolve/reports.js";
import { DAY_MS, pruneRetros } from "../dist/evolve/retros.js";
import { parseEvolutionProposal } from "../dist/evolve/prompts.js";
import { runWithOptionalFallback } from "../dist/evolve/runners.js";

const now = new Date("2026-12-03T10:11:12.345Z");
const manualRetry = /重试$|修正后|请.*重试|在 Paseo 重试/m;
const base: ReportRun = { createdAt: now, timezone: "UTC", mode: "daily", scope: "global", trigger: "cli",
  version: "1.0.0", projects: [] };
const result = (action: EvolveResult["action"]): EvolveResult => ({
  action, status: action, date: "2026-12-03", retroPath: "fixture", newIncidents: 1,
  scorecard: {
    date: "2026-12-03", activeVersion: "1.0.0", totalSessionsScanned: 4, totalArcsScanned: 3, totalIncidents: 2,
    reach: { deployedTargets: [], sessionsAttributedToLatest: 3, sessionsAttributedToOlder: 1, sessionsUnattributed: 0 },
    positiveEfficacy: { mistakeClassCounts: { "未验证就宣称完成": 2 }, highSeverityCount: 0 },
    negativeSideEffects: { userCorrectionCount: 2, overrideFrictionByPrinciple: {} },
    verdicts: [], rollbackDecision: { shouldRollback: false, tier: "none", targetVersion: null, offendingPrincipleIds: [], reason: "" },
  },
});

function sandbox(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-task-b-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("generates Chinese Markdown and metadata, distinguishing results and proven evidence", (t) => {
  const dir = sandbox(t);
  const cases = [
    ["published", "published", "✅ 已发布新版本", null],
    ["review_pending", "review_pending", "📝 有新版本待审批", "有 1 个版本等你审批。"],
    ["no_incidents", "no_change", "⏸ 本次未修改规则", null],
    ["no_change", "no_change", "⏸ 本次未修改规则", null],
    ["reviewer_rejected", "failed", "❌ 进化失败：独立复核未通过", null],
    ["lint_rejected", "failed", "❌ 进化失败：规则检查未通过", null],
    ["rolled_back", "rolled_back", "↩️ 已回滚规则", null],
  ] as const;
  for (const [action, outcome, headline, needsAction] of cases) {
    const run = renderEvolutionReport({ ...base, global: result(action) });
    const metadata = writeReport(dir, run);
    assert.equal(metadata.outcome, outcome);
    assert.equal(metadata.important, outcome !== "no_change");
    assert.equal(metadata.needsAction, needsAction);
    assert.ok(run.markdown.includes("**需要你做什么**：" + (needsAction ?? "无")));
    assert.match(run.markdown, /\*\*系统会怎么处理\*\*：.+。/);
    assert.doesNotMatch(run.markdown, manualRetry);
    assert.ok(run.markdown.startsWith("# " + headline));
    assert.match(run.markdown, /扫描 4 个会话，新增 1 个失误/);
    assert.match(run.markdown, /## 上一版效果/);
    assert.doesNotMatch(run.markdown, /## (项目|这次改了什么)/);
    if (action === "published") assert.match(run.markdown, /## 推送\n\n- 未开启。/);
    else assert.doesNotMatch(run.markdown, /## 推送/);
    assert.deepEqual(readReport(dir, metadata.id, now), { report: metadata, markdown: run.markdown });
  }
  assert.equal(new Set(listReports(dir, undefined, now).map(({ id }) => id)).size, cases.length);
  const failure = renderEvolutionReport({ ...base, failure: describeEvolutionFailure(new Error("Unsupported runner adapter secret")) });
  assert.match(failure.markdown, /进化失败：执行器配置无效/);
  assert.doesNotMatch(failure.markdown, /secret|## 依据|## 上一版效果/);
});

test("chooses highlights first, limits them, and falls back to the changelog for older proposals", () => {
  const proposal = parseEvolutionProposal(JSON.stringify({
    bumpLevel: "patch", analysisSummary: "摘要", changelogBullets: ["补充复核，避免误报。"], reportHighlights: ["明确完成条件，避免误报。"],
  }));
  const global = { ...result("published"), newVersion: "1.1.0", proposal, push: {
    pushed: true, status: "merged", aiMergedFiles: ["CORE.md"], warnings: [],
  } };
  const first = renderEvolutionReport({ ...base, global });
  assert.match(first.markdown, /明确完成条件，避免误报。/);
  assert.match(first.markdown, /已合并后推送。AI 合并：CORE.md/);
  assert.doesNotMatch(first.markdown, /补充复核/);
  assert.match(renderEvolutionReport({ ...base, global: { ...global, proposal: { ...proposal, reportHighlights: undefined } } }).markdown, /补充复核/);
  assert.equal(parseEvolutionProposal(JSON.stringify({ bumpLevel: "none", reportHighlights: ["一", "二", "三", "四", "五", "六"] })).reportHighlights?.length, 5);
  assert.equal(parseEvolutionProposal(JSON.stringify({ bumpLevel: "none", reportHighlights: "not a list" })).reportHighlights, undefined);
});

test("summarizes all scopes with failure first and still lists completed project outcomes", () => {
  const global = { ...result("published"), newVersion: "1.9.0" };
  const pending = { projectName: "工单", result: { ...result("review_pending"), action: "review_pending" as const,
    status: "review_pending" as const, reviewArtifactPath: undefined } };
  const rolledBack = { projectName: "库存", result: { ...result("rolled_back"), action: "rolled_back" as const,
    status: "rolled_back" as const, reviewArtifactPath: undefined, newVersion: "2.0.0" } };
  const partial = { ...base, scope: "all" as const, global, projects: [pending, rolledBack] };
  assert.equal(renderEvolutionReport({ ...partial, projects: [pending] }).metadata.outcome, "review_pending");
  const report = renderEvolutionReport(partial);
  assert.equal(report.metadata.outcome, "rolled_back");
  assert.equal(report.metadata.version, "2.0.0");
  assert.match(report.markdown, /库存：已回滚规则 2\.0\.0/);
  assert.match(report.metadata.needsAction!, /有 1 个版本等你审批/);
  const failure = renderEvolutionReport({ ...partial, failure: describeEvolutionFailure(new Error("意外停止")) });
  assert.equal(failure.metadata.outcome, "failed");
  assert.equal(failure.metadata.needsAction, "有 1 个版本等你审批。");
  assert.doesNotMatch(failure.markdown, manualRetry);
});

test("reports failures as automatic handling, never as a manual retry instruction", () => {
  const failures = [
    ["Unsupported runner adapter secret", /下次定时进化会自动重试/],
    ["Mock runner requires either mockHandler or valid mockResponsePath", /下次定时进化会自动重试/],
    ["Runner HTTP 401: expired login", /下次定时进化会自动重试/],
    ["Failed to load agent-evolver config: invalid JSON", /现有规则与配置未改动；下次运行会自动重试/],
    ["Methodology pack repo not found", /现有规则与配置未改动；下次运行会自动重试/],
    ["Project is not registered", /现有规则与配置未改动；下次运行会自动重试/],
    ["Invalid --mode", /本次未运行，现有规则不受影响/],
    ["Post-publish sync failed AND automatic rollback failed", /部署状态尚未确认；下次同步会重新检查/],
    ["Unexpected error", /下次运行会自动重试/],
  ] as const;
  for (const [message, handling] of failures) {
    const report = renderEvolutionReport({ ...base, failure: describeEvolutionFailure(new Error(message)) });
    assert.equal(report.metadata.needsAction, null);
    assert.match(report.markdown, /\*\*需要你做什么\*\*：无/);
    assert.match(report.markdown, handling);
    assert.doesNotMatch(report.markdown, manualRetry);
    assert.equal(report.markdown.includes("**可选**："), message.includes("expired login"));
  }
});

test("reports only confirmed fallback attempts and rollback deployments", async () => {
  const primary = { adapter: "mock" as const, model: "fixture", timeoutSeconds: 5 };
  for (const fallback of [null, primary]) {
    await assert.rejects(runWithOptionalFallback({ primary, fallback }, "fixture"), (error) => {
      const report = renderEvolutionReport({ ...base, failure: describeEvolutionFailure(error) });
      assert.equal(report.metadata.needsAction, null);
      assert.match(report.markdown, fallback ? /已尝试备用执行器/ : /未配置备用执行器/);
      assert.doesNotMatch(report.markdown, manualRetry);
      return true;
    });
  }
  for (const [rollbackRedeployed, expected] of [
    [true, /已自动回滚到上一个稳定版本并重新部署。/],
    [false, /已自动回滚到上一个稳定版本，但部署尚未完成；下次同步会重新检查。/],
    [undefined, /已自动回滚到上一个稳定版本。/],
  ] as const) {
    const report = renderEvolutionReport({ ...base, global: { ...result("rolled_back"), rollbackRedeployed } });
    assert.equal(report.metadata.needsAction, null);
    assert.match(report.markdown, expected);
    assert.doesNotMatch(report.markdown, manualRetry);
  }
});

test("a failed push preserves the local publish result and does not ask for intervention", () => {
  const report = renderEvolutionReport({ ...base, global: { ...result("published"), push: {
    pushed: false, status: "failed", aiMergedFiles: [], warnings: ["Network unavailable"],
  } } });
  assert.equal(report.metadata.outcome, "published");
  assert.equal(report.metadata.needsAction, null);
  assert.match(report.markdown, /本机已发布；下次检查会自动再推送。/);
  assert.doesNotMatch(report.markdown, manualRetry);
});

test("legacy reports are read without old manual instructions and are not rewritten", (t) => {
  const dir = sandbox(t);
  const id = "2026-12-03-101112-daily";
  const item = { id, createdAt: now.toISOString(), mode: "daily", scope: "global", trigger: "cli",
    outcome: "failed", headline: "进化失败", needsAction: "检查执行器设置后，在 Paseo 重试。", version: null, important: true };
  fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify(item));
  const markdown = "# 进化失败\n\n**需要你做什么**：" + item.needsAction + "\n\n## 依据\n\n- 保留旧证据\n";
  const file = path.join(dir, id + ".md");
  fs.writeFileSync(file, markdown);
  const read = readReport(dir, id, now);
  assert.equal(read?.report.needsAction, null);
  assert.match(read!.markdown, /需要你做什么\*\*：无/);
  assert.match(read!.markdown, /系统会怎么处理\*\*：旧版报告未记录/);
  assert.match(read!.markdown, /保留旧证据/);
  assert.doesNotMatch(read!.markdown, manualRetry);
  assert.equal(fs.readFileSync(file, "utf8"), markdown);
});

test("prunes 31-day old pairs and old retros, preserving 29-day and unknown files", (t) => {
  const dir = sandbox(t);
  const old = "2026-11-02-000000-daily";
  const recent = "2026-11-04-000000-daily";
  const corrupt = "2026-11-02-000001-weekly";
  for (const [id, createdAt] of [[old, new Date(now.getTime() - 31 * DAY_MS).toISOString()],
    [recent, new Date(now.getTime() - 29 * DAY_MS).toISOString()], [corrupt, "broken"], ["unknown", "broken"]] as const) {
    fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify({ createdAt }));
    fs.writeFileSync(path.join(dir, id + ".md"), "# fixture");
  }
  pruneReports(dir, now);
  assert.deepEqual(fs.readdirSync(dir).sort(), [recent + ".json", recent + ".md", "unknown.json", "unknown.md"]);
  for (const name of ["2026-11-01.md", "2026-11-02-weekly.md", "2026-11-04-daily.md", "2026-11-01-not-a-mode.md"]) fs.writeFileSync(path.join(dir, name), "");
  pruneRetros(dir, "2026-12-03");
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith("2026-11-0")).sort(),
    ["2026-11-01-not-a-mode.md", recent + ".json", recent + ".md", "2026-11-04-daily.md"]);
});

test("loads legacy and both same-date mode-qualified retros", (t) => {
  const dir = sandbox(t);
  for (const [name, content] of [["2026-12-02.md", "旧复盘"], ["2026-12-03-daily.md", "日常"], ["2026-12-03-weekly.md", "周度"], ["2026-11-01.md", "太早"]] as const) {
    fs.writeFileSync(path.join(dir, name), "## Analysis Summary\n" + content);
  }
  assert.deepEqual(loadRecentRetros(dir, "2026-12-03", 7), [
    { date: "2026-12-02", summary: "旧复盘" },
    { date: "2026-12-03", mode: "daily", summary: "日常" },
    { date: "2026-12-03", mode: "weekly", summary: "周度" },
  ]);
});

test("CLI writes daily and weekly retros plus reports, reports thrown failure, and excludes dry runs", (t) => {
  const dir = sandbox(t);
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const evolver = path.join(dir, "evolver");
  const cli = path.resolve("dist/cli.js");
  const env = { ...process.env, AGENT_EVOLVER_TEST_HOME: home, AGENT_EVOLVER_HOME: evolver, AGENT_EVOLVER_TRIGGER: "scheduler" };
  const run = (...args: string[]) => {
    const call = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
    assert.ifError(call.error);
    return call;
  };
  const ok = (...args: string[]) => {
    const call = run(...args);
    assert.equal(call.status, 0, call.stderr);
    return call.stdout;
  };
  ok("init", "--no-scheduler");
  fs.cpSync(path.resolve("assets/starter-pack"), path.join(evolver, "pack"), { recursive: true });
  const mockResponsePath = path.join(dir, "mock.json");
  fs.writeFileSync(mockResponsePath, JSON.stringify({ bumpLevel: "none" }));
  ok("config", "--patch", JSON.stringify({ sources: { enabled: [] }, targets: { enabled: [] },
    schedule: { timezone: "UTC" }, publish: { autoGitCommitTag: false, autoGitPush: false },
    runner: { primary: { adapter: "mock", model: "fixture", mockResponsePath }, fallback: null, reviewer: null } }));
  const date = new Date().toISOString().slice(0, 10);
  assert.equal(JSON.parse(ok("evolve", "--date", date)).action, "no_incidents");
  assert.equal(JSON.parse(ok("evolve", "--mode", "weekly", "--date", date)).action, "no_change");
  assert.equal(run("evolve", "--runner", "definitely-not-a-runner").status, 1);
  assert.equal(run("evolve", "--dry-run", "--runner", "definitely-not-a-runner").status, 1);
  const retros = path.join(evolver, "private", "retros");
  assert.deepEqual(fs.readdirSync(retros).sort(), [date + "-daily.md", date + "-weekly.md"]);
  const reports = JSON.parse(ok("report", "--list", "--json"));
  assert.deepEqual(reports.map((item: { mode: string; outcome: string; trigger: string }) =>
    [item.mode, item.outcome, item.trigger]), [
    ["daily", "failed", "scheduler"], ["weekly", "no_change", "scheduler"], ["daily", "no_change", "scheduler"],
  ]);
  assert.equal(JSON.parse(ok("report", "--list", "--json", "--limit", "1")).length, 1);
  assert.ok(isReportId(reports[0].id));
  assert.equal(reports[0].needsAction, null);
  assert.match(reports[0].autoHandling, /下次定时进化会自动重试/);
  const failedMarkdown = ok("report", "--id", reports[0].id);
  assert.match(failedMarkdown, /需要你做什么\*\*：无/);
  assert.doesNotMatch(failedMarkdown, manualRetry);
  assert.equal(ok("report"), ok("report", "--id", reports[0].id));
  assert.equal(JSON.parse(ok("report", "--id", reports[0].id, "--json")).report.id, reports[0].id);
  for (const id of ["../config", "2026-02-30-123000-daily", "2026-01-01-246000-weekly"]) {
    assert.equal(run("report", "--id", id).status, 1);
  }
  const blocked = path.join(dir, "blocked-evolver");
  fs.mkdirSync(path.join(blocked, "private"), { recursive: true });
  fs.writeFileSync(path.join(blocked, "private", "reports"), "not a directory");
  const unwriteable = run("--evolver-home", blocked, "evolve", "--runner", "definitely-not-a-runner");
  assert.equal(unwriteable.status, 1);
  assert.match(unwriteable.stderr, /下次正式进化会再次尝试保存报告/);
  assert.doesNotMatch(unwriteable.stderr, /请检查数据目录/);
});
