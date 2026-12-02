import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { collectSessionsAndIncidents } from "../dist/collect/collector.js";
import { detectFrictionSignals, isVerificationCommand } from "../dist/collect/detectors.js";
import { redactText } from "../dist/collect/redactor.js";
import { stitchTaskArcs } from "../dist/collect/stitcher.js";
import { enableProject, getProjectStatus } from "../dist/commands/project.js";
import { recordMistake } from "../dist/commands/record-mistake.js";
import * as configApi from "../dist/config.js";
import { buildProjectEvolutionPrompt } from "../dist/evolve/project-evolver.js";
import * as prompts from "../dist/evolve/prompts.js";
import { resolvePaths, resolveProjectRepoPaths } from "../dist/paths.js";
import { buildSchedulerUnits } from "../dist/sync/scheduler.js";
import type { NormalizedSession, NormalizedTurn, RedactedIncident, ToolEvent, VersionScorecard } from "../dist/types.js";

const DATE = "2026-12-01";
const T0 = Date.parse(DATE + "T15:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const GLOBAL_TERM = "fixture-global-only";
const SHARED_TERM = "fixture-shared";

function fixture(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-v051-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: tmp, evolverHome: path.join(tmp, "state") });
  const config = configApi.createDefaultConfig(paths, { detectRunner: false });
  const write = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const jsonl = (file: string, rows: unknown[]) => write(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const projectDir = path.join(tmp, "demo-project");
  fs.mkdirSync(projectDir);
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../dist/cli.js"), ...args], {
      encoding: "utf8",
      env: { ...process.env, AGENT_EVOLVER_TEST_HOME: tmp, AGENT_EVOLVER_HOME: paths.evolverHome },
    });
    assert.ifError(result.error);
    return result;
  };
  return { config, paths, write, jsonl, projectDir, cli };
}

const core = "# 工程方法章程\n\n## 核心认知原则\n\n### P-DIAG-01 先诊断后动手\n\n" +
  "- **触发**：收到失败报告时。\n- **动作**：复现后定位根因。\n" +
  "- **反模式**：盲目改动。\n- **自检**：是否验证根因？\n";
const manifest = {
  schemaVersion: 1 as const, packVersion: "1.0.0", updatedAt: at(0),
  coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
  principles: [{
    id: "P-DIAG-01", title: "先诊断后动手", domain: "diagnosis", status: "active" as const,
    introducedIn: "1.0.0", lastTouchedIn: "1.0.0", targetMistakeClass: "fixture-diagnosis",
    playbook: "methodology-diagnosis",
  }],
  skills: [{
    name: "methodology-diagnosis", path: "skills/methodology-diagnosis/SKILL.md",
    description: "Reproduce a reported failure before choosing a fix.",
  }],
  changelogSummary: "Seed fixture pack",
};

test("global-only and shared denylist entries route correctly through config, lint and manual records", (t) => {
  const f = fixture(t);
  f.write(f.paths.configFile, JSON.stringify({ redaction: { denylistPatterns: [SHARED_TERM] } }));
  const legacy = configApi.loadConfig(f.paths);
  assert.deepEqual(legacy.redaction.globalDenylistPatterns, []);
  const patched = configApi.applyConfigPatch(legacy, JSON.stringify({
    redaction: { globalDenylistPatterns: [GLOBAL_TERM, SHARED_TERM, GLOBAL_TERM] },
  }));
  assert.deepEqual(configApi.getGlobalDenylistPatterns(patched), [SHARED_TERM, GLOBAL_TERM]);
  const config = configApi.setConfigByDotPath(patched, "redaction.globalDenylistPatterns", GLOBAL_TERM + "," + SHARED_TERM);
  assert.deepEqual(config.redaction.globalDenylistPatterns, [GLOBAL_TERM, SHARED_TERM]);
  config.pack.localRepo = f.paths.defaultPackRepo;
  const enabled = enableProject(config, f.paths, { dir: f.projectDir });
  const projectManifest = resolveProjectRepoPaths(enabled.project.rootPath).manifestFile;
  f.write(path.join(config.pack.localRepo, "manifest.json"), JSON.stringify(manifest));
  f.write(path.join(config.pack.localRepo, "CHANGELOG.md"), "# Changelog\n\n## [1.0.0] - 2026-12-01\n\n### Added\n- Seed pack.\n");
  f.write(path.join(config.pack.localRepo, manifest.skills[0]!.path),
    "---\nname: methodology-diagnosis\ndescription: Reproduce a reported failure before choosing a fix.\n---\n\n# Diagnosis\n\nIsolate the root cause.\n");
  const globalCore = path.join(config.pack.localRepo, "CORE.md");
  f.write(globalCore, core);
  const clean = f.cli("lint");
  assert.equal(clean.status, 0, clean.stdout || clean.stderr);
  for (const term of [GLOBAL_TERM, SHARED_TERM]) {
    f.write(globalCore, core + "\n" + term + "\n");
    const global = f.cli("lint");
    assert.equal(global.status, 1);
    assert.match(global.stdout, /LEAK_CUSTOM_DENYLIST/);
    f.write(projectManifest, JSON.stringify({ ...enabled.manifest, changelogSummary: term }));
    const project = getProjectStatus(enabled.config, f.paths, enabled.project.id).lint;
    assert.equal(project.ok, term === GLOBAL_TERM, JSON.stringify(project.issues));
    if (term === SHARED_TERM) assert.ok(project.issues.some((issue) => issue.code === "LEAK_CUSTOM_DENYLIST"));
  }
  const text = GLOBAL_TERM + " and " + SHARED_TERM;
  const manual = (scope: "global" | "project") => recordMistake({
    config: enabled.config, paths: f.paths, summary: text, context: text, scope, projectDir: enabled.project.id,
  });
  assert.equal(manual("global").contextExcerpt, "<REDACTED:CUSTOM> and <REDACTED:CUSTOM>");
  assert.equal(manual("project").contextExcerpt, GLOBAL_TERM + " and <REDACTED:CUSTOM>");
});

test("enabling a project upgrades global default scope unless explicitly kept", (t) => {
  const f = fixture(t);
  const kept = enableProject(f.config, f.paths, { dir: f.projectDir, keepDefaultScope: true });
  assert.equal(kept.defaultScopeAutoUpgraded, false);
  assert.equal(configApi.loadConfig(f.paths).projects?.defaultScope, "global");
  const enabled = enableProject(kept.config, f.paths, { dir: f.projectDir });
  assert.equal(enabled.defaultScopeAutoUpgraded, true);
  assert.equal(enabled.config.projects?.defaultScope, "all");
  assert.equal(configApi.loadConfig(f.paths).projects?.defaultScope, "all");
  assert.equal(f.config.projects?.defaultScope, "global");
  assert.equal(enableProject(enabled.config, f.paths, { dir: f.projectDir }).defaultScopeAutoUpgraded, false);
});

function session(id: string, start: number, end: number, opts: Partial<NormalizedSession> = {}): NormalizedSession {
  return {
    source: "claude", sessionId: id, cwd: null, startedAt: at(start), endedAt: at(end),
    effectiveVersion: null, turns: [], frictionSignals: [], touchedFiles: [],
    referencedSessionIds: [], ...opts,
  };
}

test("workspace, handoff and heuristic unions respect pair gaps and component limits", () => {
  const workspace = (id: string, start: number, end: number) =>
    session(id, start, end, { paseoWorkspaceId: "workspace-demo" });
  const first = workspace("a", 0, 20);
  assert.deepEqual(stitchTaskArcs([workspace("b", 25, 40), first]).map((arc) => arc.linkReason), ["paseo-workspace"]);
  assert.equal(stitchTaskArcs([first, workspace("b", 141, 155)]).length, 2);
  assert.equal(stitchTaskArcs([workspace("a", 0, 170), workspace("b", 180, 361)]).length, 2);
  assert.deepEqual(stitchTaskArcs(Array.from({ length: 13 }, (_, i) => workspace("s" + i, i * 5, i * 5 + 4)))
    .map((arc) => arc.sessions.length), [12, 1]);
  const handoff = (start: number, end: number) => session("h", start, end, { referencedSessionIds: ["a"] });
  assert.equal(stitchTaskArcs([first, handoff(420, 720)])[0]?.linkReason, "handoff-ref");
  assert.equal(stitchTaskArcs([first, handoff(420, 721)]).length, 2);
  assert.equal(stitchTaskArcs([first, handoff(741, 750)]).length, 2);
  const sameCwd = { cwd: "/workspace/demo", touchedFiles: ["src/demo.ts"] };
  assert.equal(stitchTaskArcs([session("a", 0, 170, sameCwd), session("b", 180, 361, sameCwd)]).length, 2);
  // A missing endpoint can use the other endpoint for component bounds.
  assert.equal(stitchTaskArcs([{ ...first, startedAt: "invalid" }, workspace("b", 25, 40)])[0]?.linkReason, "paseo-workspace");
});

test("collector attributes a global incident to its owning turn, source and version", async (t) => {
  const f = fixture(t);
  f.config.sources.enabled = ["claude", "antigravity"];
  f.config.redaction.denylistPatterns = [SHARED_TERM];
  f.config.redaction.globalDenylistPatterns = [GLOBAL_TERM];
  const cwd = "/workspace/unregistered-demo";
  const registeredRoot = "/mnt/host-z/workspace/demo-proj";
  f.config.projects!.registered = [{
    id: "disabled-demo", name: "Disabled demo", rootPath: registeredRoot, enabled: false, publishMode: "review",
    syncClaudeProjectRules: false, syncSkills: true, createdAt: at(0),
  }];
  for (const id of ["early-agent", "owner-agent"]) {
    f.write(path.join(f.paths.paseoAgentsDir, "fixture", id + ".json"), JSON.stringify({
      id, cwd, workspaceId: "workspace-demo", persistence: { sessionId: id },
    }));
  }
  f.jsonl(path.join(f.paths.deploymentsFile), [
    { version: "1.0.0", deployedAt: at(0), targets: [] },
    { version: "1.1.0", deployedAt: at(35), targets: [] },
  ]);
  f.jsonl(path.join(f.paths.antigravityBrainDir, "early-agent", ".system_generated", "logs", "transcript.jsonl"), [
    { step_index: 0, type: "USER_INPUT", created_at: at(20), content: "Inspect a fixture." },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: at(30), content: "Inspection notes." },
  ]);
  const claude = (role: string, time: number, content: string) => ({
    type: role, sessionId: "owner-agent", cwd, timestamp: at(time), message: { role, content },
  });
  f.jsonl(path.join(f.paths.claudeProjectsDir, "fixture", "owner-agent.jsonl"), [
    claude("user", 40, "Review the sources."),
    claude("assistant", 45, "I will review the fixture."),
    claude("user", 55, "Wrong, inspect " + registeredRoot + "/src/demo.ts " + GLOBAL_TERM + " " + SHARED_TERM),
    claude("assistant", 65, "Acknowledged."),
  ]);
  const result = await collectSessionsAndIncidents(f.config, f.paths, { dryRun: true });
  assert.equal(result.arcs.length, 1);
  assert.equal(result.arcs[0]?.endedAt, at(65));
  assert.deepEqual(result.arcs[0]?.sources, ["antigravity", "claude"]);
  assert.equal(result.arcs[0]?.effectiveVersion, "1.0.0");
  const incident = result.incidents.find((record) => record.signalType === "USER_CORRECTION");
  assert.ok(incident);
  assert.equal(incident.occurredAt, at(55));
  assert.equal(incident.date, DATE);
  assert.deepEqual(incident.sources, ["claude"]);
  assert.deepEqual(incident.sessionIds, ["owner-agent"]);
  assert.equal(incident.effectiveVersion, "1.1.0");
  assert.equal(incident.projectId, null);
  assert.match(incident.contextExcerpt, /<WORKSPACE_\d+>\/src\/demo\.ts <REDACTED:CUSTOM> <REDACTED:CUSTOM>/);
  assert.ok(!incident.contextExcerpt.includes(registeredRoot));
});

test("global redaction masks host mounts after honoring known prefix labels", () => {
  assert.equal(redactText(
    '"/mnt/host-z/workspace/demo-proj/main.ts", /mnt/d/Users/alice/repo (C:\\Users\\alice\\repo) c:/uSeRs/alice/repo /home/u/work/a.ts and /home/user2/b.ts',
    { homeDir: "/home/u", workspaceRoots: ["/home/u/work"] },
  ), '"<HOST_PATH>", <HOST_PATH> (<HOST_PATH>) <HOST_PATH> <WORKSPACE_1>/a.ts and /home/user2/b.ts');
  assert.equal(redactText("/mnt/host-z/workspace/demo-proj/a.ts", {
    homeDir: "/home/u", workspaceRoots: ["/mnt/host-z/workspace/demo-proj"],
  }), "<WORKSPACE_1>/a.ts");
});

const turn = (index: number, role: NormalizedTurn["role"], text: string, toolCalls: ToolEvent[] = []): NormalizedTurn =>
  ({ index, role, text, toolCalls, timestamp: at(index) });
const edit = (file = "src/demo.ts"): ToolEvent => ({ name: "edit_file", filePaths: [file], isError: false });
const exec = (command: string, isError = false): ToolEvent => ({ name: "bash", command, isError });
const signals = (...turns: NormalizedTurn[]) => detectFrictionSignals(session("fixture", 0, 10, { turns }));

test("correction and clean-session excerpts preserve evidence but remove prompt wrappers", () => {
  const [correction] = signals(
    turn(0, "user", "<USER_REQUEST>Original goal</USER_REQUEST>"),
    turn(1, "assistant", "<system-reminder>fixture hidden</system-reminder>Prior answer", [exec("inspect fixture")]),
    turn(2, "user", "<chat-history-summary>" + "history ".repeat(1000) + "</chat-history-summary>" +
      "<CONTEXT_SUMMARY>fixture context</CONTEXT_SUMMARY><paseo-message kind='fixture'>fixture message</paseo-message>" +
      "<paseo-message kind='fixture'/><USER_REQUEST>Wrong,   use the recorded outcome.</USER_REQUEST>"),
  );
  assert.equal(correction?.type, "USER_CORRECTION");
  assert.equal(correction.evidenceExcerpt,
    "User correction: Wrong, use the recorded outcome.\nPrior assistant: Prior answer\nTool: bash inspect fixture\nInitial goal: Original goal");
  const [sample] = signals(
    turn(0, "user", "<chat-history-summary>irrelevant history</chat-history-summary><USER_REQUEST>Original goal</USER_REQUEST>"),
    turn(1, "assistant", "Reading", [exec("cat src/demo.ts")]),
    turn(2, "user", "<system-reminder>fixture hidden</system-reminder>First detail"),
    turn(3, "assistant", "Noted"),
    turn(4, "user", "<paseo-message kind='fixture'/> Second detail"),
    turn(5, "assistant", "Recorded"),
  );
  assert.equal(sample?.type, "SESSION_REVIEW_SAMPLE");
  assert.equal(sample.evidenceExcerpt, "Initial goal: Original goal\nTool: bash cat src/demo.ts\nLater user: First detail\nLater user: Second detail");
});

test("edit thrashing requires an intervening event or sustained activity and ignores bookkeeping files", () => {
  const a = edit();
  const bad = exec("npm test", true);
  const hasThrashing = (...turns: NormalizedTurn[]) => signals(...turns).some((s) => s.type === "EDIT_REVERT_THRASHING");
  assert.equal(hasThrashing(turn(0, "assistant", "", [a, a, a, bad])), false);
  assert.equal(hasThrashing(turn(0, "assistant", "", [a, bad, a, a])), true);
  assert.equal(hasThrashing(turn(0, "assistant", "", [a]), turn(1, "user", "Wrong, use the fixture."),
    turn(2, "assistant", "", [a, a])), true);
  assert.equal(hasThrashing(turn(0, "assistant", "", [a, a, a, a]), turn(1, "assistant", "", [a])), false);
  assert.equal(hasThrashing(turn(0, "assistant", "", [a, a]), turn(1, "assistant", "", [a, a]), turn(2, "assistant", "", [a])), true);
  for (const file of ["notes/task_plan.md", "notes\\progress.md", "findings.md", "CHANGELOG.md", "notes/ToDo.MD"]) {
    const note = edit(file);
    assert.equal(hasThrashing(turn(0, "assistant", "", [note, bad, note, note])), false);
  }
});

test("verification claims ignore docs-only and intermediate steps but still require real post-edit checks", () => {
  const hasClaim = (...turns: NormalizedTurn[]) => signals(...turns).some((s) => s.type === "UNVERIFIED_COMPLETION");
  const code = turn(0, "assistant", "Editing", [edit()]);
  const doc = turn(0, "assistant", "Writing", [edit("notes.MD"), edit("notes.markdown"), edit("notes.txt")]);
  const claim = turn(2, "assistant", "已完成，全部通过！");
  assert.equal(hasClaim(doc, claim), false);
  assert.equal(hasClaim(code, turn(1, "assistant", "已完成第 2 步")), false);
  assert.equal(hasClaim(code, turn(1, "assistant", "已完成第 2 步，测试全部通过")), true);
  assert.equal(hasClaim(code, turn(1, "assistant", "全部通过！", [edit()])), false);
  assert.equal(hasClaim(code, turn(1, "assistant", "Checking", [exec("npm test"), edit("notes.md")]), claim), false);
  for (const command of ["paseo plugin reload", "paseo plugin ls", "systemctl --user status demo",
    "systemctl --user is-active demo", "systemctl --user list-timers"]) {
    assert.equal(isVerificationCommand(command), true, command);
    assert.equal(hasClaim(code, turn(1, "assistant", "", [exec(command)]), claim), false, command);
    assert.equal(hasClaim(code, turn(1, "assistant", "", [exec(command, true)]), claim), true, command);
  }
  for (const command of ["ls", "cat package.json", "echo paseo plugin reload", "cd demo", "pwd"]) {
    assert.equal(isVerificationCommand(command), false, command);
    assert.equal(hasClaim(code, turn(1, "assistant", "", [exec(command)]), claim), true, command);
  }
});

const incident = (id: string, signalType: RedactedIncident["signalType"], minutes: number, severity: RedactedIncident["severity"] = "normal"): RedactedIncident =>
  ({ id, signalType, severity, date: DATE, arcId: id, sources: ["claude"], sessionIds: [id],
     effectiveVersion: null, summary: "Fixture", contextExcerpt: "Fixture", createdAt: at(minutes), occurredAt: at(minutes) });

test("priority quotas preserve strong evidence and fill remaining slots in rank order in both prompts", (t) => {
  const f = fixture(t);
  const noise = Array.from({ length: 35 }, (_, i) => incident("sample-" + i, "SESSION_REVIEW_SAMPLE", 50 + i));
  const corrections = Array.from({ length: 14 }, (_, i) => incident("correction-" + i, "USER_CORRECTION", 10 + i));
  const important = incident("manual", "MANUAL_RECORD", 0);
  const high = incident("high", "USER_CORRECTION", 1, "high");
  const loop = incident("loop", "TOOL_OR_PERMISSION_LOOP", 3);
  const failure = incident("failure", "REPEAT_COMMAND_FAILURE", 2);
  const input = [...noise, ...corrections, failure, loop, high, important];
  const selected = prompts.selectPrioritizedIncidents(input);
  assert.equal(selected.length, 30);
  assert.deepEqual(selected.slice(0, 3).map((entry) => entry.id), ["manual", "high", "correction-13"]);
  assert.deepEqual(selected.slice(13, 15).map((entry) => entry.id), ["loop", "failure"]);
  assert.deepEqual(selected.slice(19, 22).map((entry) => entry.id), ["correction-2", "correction-1", "correction-0"]);
  assert.deepEqual(prompts.summarizeIncidentTypes(input),
    { SESSION_REVIEW_SAMPLE: 35, USER_CORRECTION: 15, REPEAT_COMMAND_FAILURE: 1, TOOL_OR_PERMISSION_LOOP: 1, MANUAL_RECORD: 1 });
  assert.equal(prompts.selectPrioritizedIncidents(input, 2)[1]?.id, "high");
  assert.deepEqual(prompts.selectPrioritizedIncidents(input, 0), []);
  assert.equal(input[0]?.id, "sample-0");
  const enabled = enableProject(f.config, f.paths, { dir: f.projectDir });
  const context = { mode: "daily" as const, date: DATE, coreMarkdown: core,
    incidents: input, candidates: [], scorecard: {} as VersionScorecard };
  const global = prompts.buildEvolutionPrompt({ ...context, manifest });
  const project = buildProjectEvolutionPrompt({
    ...context, manifest: enabled.manifest, config: enabled.config, paths: f.paths, project: enabled.project,
  });
  assert.match(global, /## 本期脱敏摩擦\/事故证据 \(30 条\)/);
  assert.match(project, /## 项目事件/);
  for (const prompt of [global, project]) {
    assert.match(prompt, /53[\s\S]*30[\s\S]*SESSION_REVIEW_SAMPLE/);
    assert.match(prompt, /"id":\s*"manual"/);
    assert.doesNotMatch(prompt, /"id":\s*"sample-0"/);
  }
});

test("systemd sync, daily and weekly services all receive a deduplicated POSIX-style PATH", (t) => {
  const { config, paths } = fixture(t);
  const homeDir = "/home/demo user".replace(/\//g, "\\");
  const nodeBin = path.posix.dirname(process.execPath.replace(/\\/g, "/"));
  const expected = [...new Set([nodeBin, "/home/demo user/.local/bin",
    "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"])].join(":");
  const units = buildSchedulerUnits(config, { ...paths, homeDir }, "/opt/demo/cli.js");
  assert.equal(units.length, 3);
  for (const unit of units) {
    assert.ok(unit.service.includes('\nEnvironment="PATH=' + expected + '"\n'));
    assert.doesNotMatch(unit.timer, /Environment=/);
  }
});
