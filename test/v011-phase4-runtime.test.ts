import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { enableProject } from "../dist/commands/project.js";
import { createDefaultConfig, saveConfig } from "../dist/config.js";
import { runScopedEvolve } from "../dist/evolve/evolver.js";
import { listReports } from "../dist/evolve/reports.js";
import { stageCurrentProjectPack, syncProjectArtifacts } from "../dist/pack/project-pack.js";
import { resolvePaths, resolveProjectPrivatePaths, resolveProjectRepoPaths } from "../dist/paths.js";
import { readRunLogs } from "../dist/utils/run-log.js";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const privateText = "do-not-store-fixture-input-293770";
const date = "2026-06-14";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-phase4-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const evolverHome = path.join(root, "state");
  const paths = resolvePaths({ homeDir, evolverHome });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.runner.primary = { adapter: "mock", model: "fixture", timeoutSeconds: 1 };
  config.runner.fallback = null;
  config.runner.reviewer = null;
  config.publish.autoGitCommitTag = false;
  config.publish.autoGitPush = false;
  config.sources.enabled = [];
  config.sources.autoDetect = false;
  config.paseo.enabled = "off";
  fs.mkdirSync(homeDir, { recursive: true });
  saveConfig(paths, config);
  const run = (args: string[], cli = path.join(dist, "cli.js"), trigger = "") => spawnSync(process.execPath,
    [cli, "--evolver-home", evolverHome, ...args], { cwd: root, encoding: "utf8", timeout: 15_000,
      env: { ...process.env, AGENT_EVOLVER_TEST_HOME: homeDir, AGENT_EVOLVER_HOME: evolverHome, AGENT_EVOLVER_TRIGGER: trigger } });
  return { root, paths, config, run };
}

function assertEarlyFailure(f: ReturnType<typeof fixture>, stage: string, category: string, command = "evolve") {
  const raw = fs.readFileSync(f.paths.runsLogFile, "utf8");
  assert.doesNotMatch(raw, new RegExp(privateText));
  const { total, entries: [record] } = readRunLogs(f.paths, { trigger: "scheduler" });
  assert.equal(total, 1);
  assert.ok(record);
  assert.deepEqual(Object.keys(record).sort(), ["command", "coreVersion", "durationMs", "errorCategory", "finishedAt",
    "id", "stage", "startedAt", "status", "summary", "trigger"]);
  assert.equal(record.command, command);
  assert.equal(record.status, "error");
  assert.equal(Reflect.get(record, "stage"), stage);
  assert.equal(Reflect.get(record, "errorCategory"), category);
  assert.match(String(Reflect.get(record, "coreVersion")), /^\d+\.\d+\.\d+/);
}

test("scheduled parse and config failures record one allowlisted terminal entry", (t) => {
  const parse = fixture(t);
  const invocation = parse.run(["evolve", "--mode", "--trigger", "scheduler", "--reason", privateText]);
  assert.equal(invocation.status, 1, invocation.stderr);
  assert.doesNotMatch(invocation.stderr, new RegExp(privateText));
  assertEarlyFailure(parse, "arguments", "invalid_arguments");

  const config = fixture(t);
  fs.writeFileSync(config.paths.configFile, "Invalid JSON " + privateText);
  const invalid = config.run(["evolve", "--trigger=scheduler"]);
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.doesNotMatch(invalid.stderr, new RegExp(privateText));
  assertEarlyFailure(config, "configuration", "invalid_configuration");
});

test("scheduled command validation before logRun records arguments; CLI and previews do not", (t) => {
  const f = fixture(t);
  const cli = f.run(["evolve", "--mode", privateText]);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, new RegExp(privateText));
  assert.equal(fs.existsSync(f.paths.runsLogFile), false);
  const preview = f.run(["evolve", "--mode", privateText, "--trigger=scheduler", "--dry-run"]);
  assert.equal(preview.status, 1);
  assert.equal(fs.existsSync(f.paths.runsLogFile), false);
  const scheduled = f.run(["evolve", "--mode", privateText], undefined, "scheduler");
  assert.equal(scheduled.status, 1);
  assert.doesNotMatch(scheduled.stderr, new RegExp(privateText));
  assertEarlyFailure(f, "arguments", "invalid_arguments");
});

test("scheduled module load failure is caught by the stable CLI entry", (t) => {
  const f = fixture(t);
  const isolatedDist = path.join(f.root, "broken-install", "dist");
  fs.cpSync(dist, isolatedDist, { recursive: true });
  fs.copyFileSync(path.join(dist, "..", "package.json"), path.join(isolatedDist, "..", "package.json"));
  fs.writeFileSync(path.join(isolatedDist, "cli", "handlers", "setup.js"), `throw new Error(${JSON.stringify(privateText)});\n`);
  const failed = f.run(["evolve", "--trigger", "scheduler"], path.join(isolatedDist, "cli.js"));
  assert.equal(failed.status, 1, failed.stderr);
  assert.doesNotMatch(failed.stderr, new RegExp(privateText));
  assertEarlyFailure(f, "module_load", "module_load_failed");
});

test("unusable run-log directory leaves a nonzero process status and normal logRun records once", (t) => {
  const blocked = fixture(t);
  fs.mkdirSync(path.dirname(blocked.paths.logsDir), { recursive: true });
  fs.writeFileSync(blocked.paths.logsDir, "not a directory");
  assert.equal(blocked.run(["evolve", "--mode", "--trigger=scheduler"]).status, 1);
  assert.equal(blocked.run(["collect", "--trigger=scheduler"]).status, 1);
  assert.equal(fs.existsSync(blocked.paths.runsLogFile), false);

  const normal = fixture(t);
  assert.equal(normal.run(["collect", "--trigger=scheduler"]).status, 0);
  const logs = readRunLogs(normal.paths);
  assert.equal(logs.total, 1);
  assert.equal(logs.entries[0]?.status, "ok");
  assert.equal(Object.hasOwn(logs.entries[0]!, "stage"), false);
});

function scopeFixture(t: TestContext) {
  const f = fixture(t);
  let config = f.config;
  for (const name of ["first-project", "second-project"]) {
    const project = path.join(f.root, name);
    fs.mkdirSync(project);
    config = enableProject(config, f.paths, { dir: project, publishMode: "review" }).config;
  }
  fs.mkdirSync(f.paths.defaultPackRepo, { recursive: true });
  fs.writeFileSync(path.join(f.paths.defaultPackRepo, "CORE.md"), "# Global test pack\n");
  fs.writeFileSync(path.join(f.paths.defaultPackRepo, "manifest.json"), JSON.stringify({ schemaVersion: 1,
    packVersion: "1.0.0", updatedAt: `${date}T00:00:00Z`, coreBudget: { maxChineseChars: 2200, maxPrinciples: 10, maxBytes: 12000 },
    principles: [], skills: [], changelogSummary: "fixture" }));
  return { ...f, config };
}

const noChange = JSON.stringify({ analysisSummary: "Fixture", l0ToL3Findings: [], bumpLevel: "none",
  principleChanges: [], skillUpdates: [], changelogBullets: [],
  selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "Fixture" } });

test("missing project does not block the next project or independent global unit", async (t) => {
  const f = scopeFixture(t);
  fs.renameSync(path.join(f.root, "first-project"), path.join(f.root, "moved-first-project"));
  let calls = 0;
  const result = await runScopedEvolve(f.config, f.paths, { scope: "all", mode: "daily", date, force: true, skipCollect: true,
    mockHandler: () => { calls++; return noChange; } });
  assert.equal(calls, 2);
  assert.equal(result.projects[0]?.result.action, "no_change");
  assert.equal(result.global?.action, "no_change");
  assert.equal(result.ok, false);
  assert.equal(result.status, "partial_failure");
  assert.deepEqual(result.units.map((unit) => [unit.unit, unit.status, unit.status === "failed" ? unit.failure : undefined]),
    [["project", "failed", "project_unavailable"], ["project", "completed", undefined], ["global", "completed", undefined]]);
});

test("invalid output belongs to the current project; unknown runner failures stop the remaining units", async (t) => {
  const local = scopeFixture(t);
  let calls = 0;
  const partial = await runScopedEvolve(local.config, local.paths, { scope: "all", mode: "daily", date, force: true, skipCollect: true,
    mockHandler: () => ++calls === 1 ? "invalid output" : noChange });
  assert.equal(calls, 3);
  assert.equal(partial.ok, false);
  assert.equal(partial.status, "partial_failure");
  assert.equal(partial.units[0]?.status === "failed" && partial.units[0].failure, "invalid_runner_output");

  const shared = scopeFixture(t);
  calls = 0;
  await assert.rejects(runScopedEvolve(shared.config, shared.paths, { scope: "all", mode: "daily", date, force: true, skipCollect: true,
    mockHandler: () => { calls++; throw new Error("unknown fixture runner failure"); } }), /unknown fixture runner failure/);
  assert.equal(calls, 1);
});

test("a configured runner with no executable mock response stops the shared run", async (t) => {
  const f = scopeFixture(t);
  // No mock handler/response is supplied. The executor is definitely unusable;
  // no real runner, executable discovery or network is involved in this fixture.
  const units: string[] = [];
  await assert.rejects(runScopedEvolve(f.config, f.paths, { scope: "all", mode: "daily", date, force: true, skipCollect: true,
    onUnitResult: (unit) => units.push(unit.unit) }), /Mock runner requires either mockHandler or valid mockResponsePath/);
  assert.deepEqual(units, []);
  const untouched = f.config.projects!.registered[1]!;
  assert.equal(fs.existsSync(resolveProjectPrivatePaths(f.paths, untouched.id).retrosDir), false);
});

test("shared invalid date or unavailable global pack stops before processing projects", async (t) => {
  const f = scopeFixture(t);
  let calls = 0;
  const opts = { scope: "all", mode: "daily", force: true, skipCollect: true,
    mockHandler: () => { calls++; return noChange; } } as const;
  await assert.rejects(runScopedEvolve(f.config, f.paths, { ...opts, date: "invalid" }), /Invalid .*evolution date/);
  fs.renameSync(f.paths.defaultPackRepo, f.paths.defaultPackRepo + "-unavailable");
  await assert.rejects(runScopedEvolve(f.config, f.paths, { ...opts, date }), /Methodology pack repo not found/);
  assert.equal(calls, 0);
});

test("global evolution lock failure stops all-scope work before starting projects", async (t) => {
  const f = scopeFixture(t);
  const blocked = path.join(f.root, "not-a-directory");
  fs.writeFileSync(blocked, "global lock parent blocked");
  f.paths.privateDir = blocked;
  let calls = 0;
  await assert.rejects(runScopedEvolve(f.config, f.paths, { scope: "all", mode: "daily", date, force: true, skipCollect: true,
    mockHandler: () => { calls++; return noChange; } }), /EEXIST|ENOTDIR|already exists/i);
  assert.equal(calls, 0);
});

test("an otherwise publishable project update awaits review after earlier unit failure or incomplete shared collection", async (t) => {
  for (const incompleteCollection of [false, true]) {
    const f = scopeFixture(t);
    const target = f.config.projects!.registered[1]!;
    target.publishMode = "auto";
    const staging = path.join(f.root, "project-seed");
    const stagedManifest = stageCurrentProjectPack(target, staging);
    const item = { id: "PP-VERF-01", title: "核验当前结果", status: "probation", domain: "verification",
      introducedIn: "1.0.0", lastTouchedIn: "1.0.0", targetMistakeClass: "unchecked-result", playbook: "" };
    fs.appendFileSync(path.join(staging, "CORE.md"), "\n### PP-VERF-01 核验当前结果\n- **触发**: 报告成功前\n" +
      "- **动作**: 核对当前输出\n- **反模式**: 只引用旧记录\n- **自检**: 是否核对本次输出？\n");
    fs.writeFileSync(path.join(staging, "manifest.json"), JSON.stringify({ ...stagedManifest, principles: [item] }));
    syncProjectArtifacts(target, resolveProjectPrivatePaths(f.paths, target.id), staging);
    const live = resolveProjectRepoPaths(target.rootPath);
    const before = [live.manifestFile, live.agentsMdFile].map((file) => fs.readFileSync(file, "utf8"));
    if (!incompleteCollection) fs.renameSync(path.join(f.root, "first-project"), path.join(f.root, "moved-first-project"));
    const update = JSON.stringify({ ...JSON.parse(noChange), bumpLevel: "patch", changelogBullets: ["Refine current checks"],
      principleChanges: [{ ...item, action: "update", trigger: "报告成功前", actionText: "核对本轮运行的当前输出",
        antiPattern: "只引用旧记录", selfCheck: "是否核对本次输出？" }] });
    let calls = 0;
    const result = await runScopedEvolve(f.config, f.paths, { scope: "project", mode: "daily", date, force: true, skipCollect: true,
      preCollectedSummary: incompleteCollection ? { sessionsCollected: 0, arcsStitched: 0, incidentsCreated: 0, bySource: {},
        sessions: [], arcs: [], incidents: [], failedSources: [{ source: "claude", error: "fixture unavailable" }] } : undefined,
      mockHandler: () => ++calls === (incompleteCollection ? 2 : 1) ? update : noChange });
    const project = result.projects.find((entry) => entry.projectId === target.id)?.result;
    assert.equal(project?.action, "review_pending", JSON.stringify(project?.lint));
    assert.ok(project.reviewArtifactPath);
    assert.deepEqual([live.manifestFile, live.agentsMdFile].map((file) => fs.readFileSync(file, "utf8")), before);
  }
});

test("shared pack lock failure stops analysis before any project call", async (t) => {
  const f = scopeFixture(t);
  const blocked = path.join(f.root, "not-a-directory");
  fs.writeFileSync(blocked, "lock parent blocked");
  f.paths.lockFile = path.join(blocked, "lock");
  let calls = 0;
  await assert.rejects(runScopedEvolve(f.config, f.paths, { scope: "all", mode: "daily", date, force: true, skipCollect: true,
    mockHandler: () => { calls++; return noChange; } }), /EEXIST|ENOTDIR|already exists/i);
  assert.equal(calls, 0);
});

test("partial scoped evidence stages a valid global update instead of automatically activating it", async (t) => {
  const f = scopeFixture(t);
  const manifest = path.join(f.paths.defaultPackRepo, "manifest.json");
  const core = path.join(f.paths.defaultPackRepo, "CORE.md");
  const item = { id: "P-VERF-01", title: "核验当前结果", status: "probation", domain: "verification",
    introducedIn: "1.0.0", lastTouchedIn: "1.0.0", targetMistakeClass: "unchecked-result", playbook: "" };
  const prior = JSON.parse(fs.readFileSync(manifest, "utf8"));
  fs.writeFileSync(manifest, JSON.stringify({ ...prior, principles: [item] }));
  fs.writeFileSync(core, ["# Fixture methodology", "", "### P-VERF-01 核验当前结果", "- **触发**: 报告成功前",
    "- **动作**: 核对当前输出", "- **反模式**: 只引用旧记录", "- **自检**: 是否核对本次输出？", ""].join("\n"));
  fs.writeFileSync(path.join(f.paths.defaultPackRepo, "CHANGELOG.md"), "# Changelog\n");
  const before = [manifest, core].map((file) => fs.readFileSync(file, "utf8"));
  fs.renameSync(path.join(f.root, "first-project"), path.join(f.root, "moved-first-project"));
  f.config.publish.mode = "auto";
  let calls = 0;
  const globalUpdate = JSON.stringify({ ...JSON.parse(noChange), bumpLevel: "patch", changelogBullets: ["Refine current checks"],
    principleChanges: [{ ...item, action: "update", trigger: "报告成功前", actionText: "核对本轮运行的当前输出",
      antiPattern: "只引用旧记录", selfCheck: "是否核对本次输出？" }] });
  const result = await runScopedEvolve(f.config, f.paths, { scope: "all", mode: "daily", date, force: true, skipCollect: true,
    mockHandler: () => ++calls === 1 ? noChange : globalUpdate });
  assert.equal(calls, 2, JSON.stringify(result.global?.lint));
  assert.equal(result.status, "partial_failure");
  assert.equal(result.global?.action, "review_pending");
  assert.ok(result.global.reviewArtifactPath);
  assert.equal(result.global.push, undefined);
  assert.deepEqual([manifest, core].map((file) => fs.readFileSync(file, "utf8")), before);
});

test("zero process status on a non-business CLI request is not a scheduled terminal record", (t) => {
  const f = fixture(t);
  assert.equal(f.run(["--version", "--trigger=scheduler"]).status, 0);
  assert.equal(fs.existsSync(f.paths.runsLogFile), false);
  const missingNode = spawnSync(path.join(f.root, "missing-node"), [path.join(dist, "cli.js"), "collect", "--trigger=scheduler"],
    { cwd: f.root, env: { ...process.env, AGENT_EVOLVER_TEST_HOME: f.paths.homeDir, AGENT_EVOLVER_HOME: f.paths.evolverHome } });
  assert.equal(missingNode.error && (missingNode.error as NodeJS.ErrnoException).code, "ENOENT");
  assert.equal(fs.existsSync(f.paths.runsLogFile), false);
});

test("scheduled scoped evolution returns nonzero and reports each unit on partial failure", (t) => {
  const f = scopeFixture(t);
  fs.renameSync(path.join(f.root, "first-project"), path.join(f.root, "moved-first-project"));
  const mock = path.join(f.root, "no-change.json");
  fs.writeFileSync(mock, noChange);
  f.config.runner.primary.mockResponsePath = mock;
  saveConfig(f.paths, f.config);
  const result = f.run(["evolve", "--trigger=scheduler", "--scope", "all", "--date", date, "--force"]);
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 1, result.stderr);
  const cli = JSON.parse(result.stdout);
  assert.equal(cli.status, "partial_failure");
  assert.equal(cli.units.length, 3);
  const logs = readRunLogs(f.paths, { trigger: "scheduler" });
  assert.equal(logs.total, 1);
  assert.equal(logs.entries[0]?.status, "error");
  assert.equal(logs.entries[0]?.details?.scopedStatus, "partial_failure");
  assert.equal(logs.entries[0]?.stage, undefined);
  const [report] = listReports(path.join(f.paths.privateDir, "reports"));
  assert.equal(report?.outcome, "failed");
  assert.match(report?.headline ?? "", /进化部分失败/);
});
