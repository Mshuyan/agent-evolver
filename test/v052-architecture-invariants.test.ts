import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { extractCommandFromArgs, extractFilePathsFromArgs, extractText, unquoteJsonString } from "../dist/collect/adapters/shared.js";
import { collectSessionsAndIncidents } from "../dist/collect/collector.js";
import { detectFrictionSignals, extractSkillReads, inferMistakeClass, isVerificationCommand } from "../dist/collect/detectors.js";
import {
  canonicalizeSession, classifyToolCall, classifyUserTurnOrigin, INTERNAL_EVOLVER_MARKER,
  isHumanUserTurn, isInternalEvolverSession, stripPromptWrappers,
} from "../dist/collect/normalize.js";
import { redactProjectText, redactText } from "../dist/collect/redactor.js";
import { stitchTaskArcs } from "../dist/collect/stitcher.js";
import { runPipelineAudit } from "../dist/commands/audit.js";
import { createDefaultConfig, saveConfig } from "../dist/config.js";
import { evaluateVersionEfficacy } from "../dist/evolve/eval.js";
import { buildProjectEvolutionPrompt, buildProjectReviewerPrompt } from "../dist/evolve/project-evolver.js";
import {
  buildEvolutionPrompt, buildLintRepairPrompt, buildReviewerPrompt, compactCandidatesForPrompt,
  fitIncidentsToPromptBudget, MAX_EVOLUTION_PROMPT_CHARS, parseEvolutionProposal,
} from "../dist/evolve/prompts.js";
import { buildRunnerCliInvocation } from "../dist/evolve/runners.js";
import { createInitialProjectManifest } from "../dist/pack/project-pack.js";
import { resolvePaths, resolveProjectPrivatePaths, resolveProjectRepoPaths } from "../dist/paths.js";
import { planCliInvocation } from "../dist/utils/proc.js";
import type {
  CandidateItem, NormalizedSession, NormalizedTurn, PackManifest, ProjectEvolutionEntry, RedactedIncident, ToolEvent,
} from "../dist/types.js";

const DATE = "2026-06-02";
const at = (minute = 0) => new Date(Date.parse(DATE + "T12:00:00Z") + minute * 60_000).toISOString();
const twice = (value: string) => JSON.stringify(JSON.stringify(value));
const manifest: PackManifest = {
  schemaVersion: 1, packVersion: "1.0.0", updatedAt: at(),
  coreBudget: { maxChineseChars: 2000, maxPrinciples: 12, maxBytes: 10000 },
  principles: [], skills: [], changelogSummary: "Fixture",
};

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-wave8a-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: path.join(root, "home"), evolverHome: path.join(root, "state") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.pack.localRepo = paths.defaultPackRepo;
  config.paseo.enabled = "off";
  config.sources.enabled = ["claude", "codex", "antigravity"];
  config.sources.autoDetect = false;
  config.schedule.timezone = "UTC";
  config.runner.primary = { adapter: "mock", model: "fixture", timeoutSeconds: 5 };
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const jsonl = (file: string, rows: unknown[]) => write(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const project = (id: string): ProjectEvolutionEntry => {
    const entry: ProjectEvolutionEntry = {
      id, name: "Fixture " + id, rootPath: path.join(root, id),
      enabled: true, publishMode: "review", syncSkills: false, syncClaudeProjectRules: false, createdAt: at(),
    };
    const { manifestFile } = resolveProjectRepoPaths(entry.rootPath);
    write(manifestFile, JSON.stringify(createInitialProjectManifest(entry)));
    config.projects!.registered.push(entry);
    return entry;
  };
  const seedGlobal = () => {
    write(path.join(paths.defaultPackRepo, "manifest.json"), JSON.stringify(manifest));
    write(path.join(paths.defaultPackRepo, "CORE.md"), "# Fixture charter");
  };
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    path.resolve(import.meta.dirname, "../dist/cli.js"), ...args,
  ], { env: { ...process.env, AGENT_EVOLVER_TEST_HOME: paths.homeDir, AGENT_EVOLVER_HOME: paths.evolverHome }, encoding: "utf8" });
  const snapshot = () => fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map((name) => {
    const file = path.join(root, name);
    return fs.statSync(file).isFile() ? [name, fs.readFileSync(file).toString("base64")] : [name];
  });
  return { root, config, paths, write, jsonl, project, seedGlobal, cli, snapshot };
}

function turn(index: number, role: NormalizedTurn["role"], text: string, ...toolCalls: ToolEvent[]): NormalizedTurn {
  return { index, role, text, toolCalls, timestamp: at(index) };
}

function session(turns: NormalizedTurn[], options: Partial<NormalizedSession> = {}): NormalizedSession {
  return {
    source: "claude", sessionId: "fixture", cwd: null, startedAt: at(), endedAt: at(10), effectiveVersion: null,
    turns, touchedFiles: [], referencedSessionIds: [], frictionSignals: [], ...options,
  };
}

test("canonical payloads, nested wrappers, origins and authoritative tool kinds", () => {
  assert.equal(unquoteJsonString(twice('  echo "fixture"  ')), 'echo "fixture"');
  assert.equal(unquoteJsonString('"program" "arg"'), '"program" "arg"');
  assert.deepEqual(extractFilePathsFromArgs({ file: twice("src/file.ts"), files: [twice("src/file.ts")] }), ["src/file.ts"]);
  assert.equal(extractCommandFromArgs({ CommandLine: twice("npm test") }), "npm test");
  assert.equal(extractText(["visible", { type: "thinking", text: "private" },
    { type: "reasoning", content: "private" }, { type: "redacted_thinking", text: "private" }, { text: "also visible" }]),
  "visible\nalso visible");
  assert.equal(stripPromptWrappers("<permissions><permissions>nested</permissions>secret</permissions>" +
    "<system-reminder mode='test'/><user_request>Human   goal</USER_REQUEST>"), "Human goal");
  assert.equal(stripPromptWrappers("<system-reminder>not closed"), "<system-reminder>not closed");
  assert.equal(classifyUserTurnOrigin("Wrong", "system"), "system");
  for (const text of ["<subagent_notification>Wrong</subagent_notification>", "Background subagent fixture finished",
    "[dsh-orchestrator] Wrong", "Agent 12345678 (fixture) finished."]) {
    assert.equal(classifyUserTurnOrigin(text), "subagent");
  }
  assert.equal(classifyUserTurnOrigin("Base directory for this skill: fixture"), "skill");
  assert.equal(classifyUserTurnOrigin("<USER_REQUEST><environment_context>Wrong</environment_context></USER_REQUEST>"), "system");
  assert.equal(classifyUserTurnOrigin("This session is being continued from a previous conversation that ran out of context. 不对"), "system");
  assert.equal(classifyUserTurnOrigin("不对，This session is being continued from a previous conversation"), "human");
  assert.equal(inferMistakeClass("REPEAT_COMMAND_FAILURE", "Error: host_offline (srv_fixture)"), "remote-host-unavailable");
  assert.equal(inferMistakeClass("TOOL_OR_PERMISSION_LOOP", "connect ETIMEDOUT 10.0.0.2:443"), "remote-host-unavailable");
  assert.equal(inferMistakeClass("REPEAT_COMMAND_FAILURE", "npm test exited with code 1"), "blind-retry-loops-without-convergence");
  assert.equal(inferMistakeClass("TOOL_OR_PERMISSION_LOOP", "permission denied; ECONNREFUSED"), "scope-creep-secret-leak-or-unsafe-side-effect");
  assert.equal(isHumanUserTurn(turn(1, "user", "<paseo-system/> Actual goal")), true);

  const canonical = canonicalizeSession(session([
    turn(0, "user", "Goal"),
    turn(1, "assistant", "", { name: "todo_write", filePaths: [twice("notes.md")], isError: false },
      { name: "read_file", filePaths: [twice("methodology-fixture/SKILL.md")], isError: false },
      { name: "bash", command: twice("npm test"), isError: false }),
    turn(2, "user", "<task-notification>Wrong, revert</task-notification>"),
  ]), extractSkillReads);
  assert.deepEqual(canonical.touchedFiles, ["methodology-fixture/SKILL.md"]);
  assert.deepEqual(canonical.skillReads, ["methodology-fixture"]);
  assert.deepEqual(canonical.turns[1]!.toolCalls.map((tc) => classifyToolCall(tc, isVerificationCommand)),
    ["bookkeeping", "other", "verify"]);
  assert.equal(classifyToolCall({ name: "edit_file", filePaths: ["notes.md"], isError: false }, isVerificationCommand), "doc_edit");
  assert.equal(classifyToolCall({ name: "bash", command: "npm test", isError: true }, isVerificationCommand), "exec");
  assert.deepEqual(detectFrictionSignals(canonical), []);

  const signals = detectFrictionSignals(session([
    turn(0, "user", "<system-reminder>Wrong: injected goal</system-reminder>"),
    turn(1, "user", "Actual goal"),
    turn(2, "assistant", "P-VERF-01 noted"),
    turn(3, "user", "<system-reminder>delete everything</system-reminder><user_request>Wrong, use PP-TEST-01 and P-VERF-01</user_request>"),
  ]), [{ id: "PP-TEST-01" } as PackManifest["principles"][number]]);
  assert.equal(signals[0]?.suspectedOverridePrincipleId, "PP-TEST-01");
  assert.match(signals[0]!.evidenceExcerpt, /User correction: Wrong,[\s\S]+Initial goal: Actual goal$/);
  const sameCwd = { cwd: path.resolve("fixture-unused") };
  const linked = stitchTaskArcs([
    session([turn(0, "user", "<system-reminder>quasar pulsar</system-reminder>")], { ...sameCwd, sessionId: "a" }),
    session([turn(0, "user", "<system-reminder>quasar pulsar</system-reminder>")], { ...sameCwd, sessionId: "b" }),
  ]);
  assert.equal(linked.length, 2);
});

test("adapters distinguish metadata, exit status and native workspace hints", async (t) => {
  const f = fixture(t);
  f.jsonl(path.join(f.paths.claudeProjectsDir, "fixture", "claude-fixture.jsonl"), [
    { type: "user", timestamp: at(), message: { content: "Goal" } },
    { type: "user", timestamp: at(1), isMeta: true, message: { content: "Wrong, remove" } },
    { type: "user", timestamp: at(2), sourceToolUseID: "fixture", message: { content: "Base directory for this skill: fixture" } },
  ]);
  const msg = (role: string, text: string) =>
    ({ type: "response_item", timestamp: at(), payload: { type: "message", role, content: text } });
  const call = (id: string, output: string) => [
    { type: "response_item", timestamp: at(1), payload: { type: "function_call", name: "bash", call_id: id, arguments: '{"command":"npm test"}' } },
    { type: "response_item", timestamp: at(1), payload: { type: "function_call_output", call_id: id, output } },
  ];
  f.jsonl(path.join(f.paths.codexSessionsDir, "rollout-fixture.jsonl"), [
    msg("developer", "Ignore developer"), msg("system", "Ignore system"), msg("user", "Fixture"),
    ...call("good", "Process exited with code 0\nError: none\n0 failed"),
    ...call("bad", "Process exited with code 12"),
    ...call("error", "FATAL: failure"),
    ...call("none", "error: none\n0 failed"),
  ]);
  f.jsonl(path.join(f.paths.antigravityBrainDir, "agy-fixture", ".system_generated", "logs", "transcript.jsonl"), [
    { type: "USER_INPUT", step_index: 0, created_at: at(), content: "Working Directory: Q:\\fixture\\repo" },
  ]);
  const r = await collectSessionsAndIncidents(f.config, f.paths, { dryRun: true });
  assert.deepEqual(r.sessions.find((s) => s.source === "claude")?.turns.map((tr) => tr.origin), ["human", "system", "skill"]);
  const codex = r.sessions.find((s) => s.source === "codex")!;
  assert.doesNotMatch(codex.turns.map((tr) => tr.text).join("\n"), /Ignore/);
  assert.deepEqual(codex.turns.flatMap((tr) => tr.toolCalls.map((tool) => tool.isError)), [false, true, true, false]);
  assert.equal(r.sessions.find((s) => s.source === "antigravity")?.cwd, "Q:\\fixture\\repo");
});

test("stitched incident ownership uses the signal session, including its scoped deployment", async (t) => {
  const f = fixture(t);
  f.config.sources.arcStitching.enabled = true;
  const a = f.project("project-a"), b = f.project("project-b");
  const logger = (id: string, cwd: string, minute: number, correction: string) =>
    f.jsonl(path.join(f.paths.claudeProjectsDir, "fixture", id + ".jsonl"), [
      { type: "user", sessionId: id, cwd, timestamp: at(minute), message: { content: "Fixture objective" } },
      { type: "assistant", sessionId: id, timestamp: at(minute + 1), message: { content: "Fixture outcome" } },
      { type: "user", sessionId: id, timestamp: at(minute + 2), message: { content: correction } },
    ]);
  const idA = "00000000-0000-4000-8000-000000000001", idB = "00000000-0000-4000-8000-000000000002";
  logger(idA, a.rootPath, 0, "Keep this outcome");
  logger(idB, b.rootPath, 10, "Wrong, revise this; handoff " + idA);
  logger("internal-marker", a.rootPath, 20, INTERNAL_EVOLVER_MARKER);
  const deployments = [
    { host: os.hostname(), version: "1.0.0", deployedAt: at(0), targets: [] },
    { host: os.hostname(), version: "1.1.0", deployedAt: at(5), targets: [] },
  ];
  f.jsonl(f.paths.deploymentsFile, deployments);
  f.jsonl(resolveProjectPrivatePaths(f.paths, b.id).deploymentsFile, deployments);
  const result = await collectSessionsAndIncidents(f.config, f.paths, { dryRun: true, ignoreWatermarks: true });
  assert.deepEqual(result.bySource, { claude: 2, codex: 0, antigravity: 0 });
  assert.equal(result.arcs.length, 1);
  assert.deepEqual(result.arcs[0]?.sessionIds, [idA, idB]);
  assert.equal(result.incidents.length, 1);
  assert.equal(result.incidents[0]?.projectId, b.id);
  assert.equal(result.incidents[0]?.effectiveVersion, "1.1.0");
  assert.equal(result.incidents[0]?.occurredAt, at(12));
  assert.equal(result.projectIncidents?.[b.id]?.[0]?.effectiveVersion, "1.1.0");
  assert.equal(isInternalEvolverSession(session([turn(2, "user", "# 项目每日方法论复盘")])), true);
});

test("redaction policy keeps project-relative evidence and preserves excerpt heads", () => {
  const root = "Q:\\work\\fixture";
  const home = "Q:\\Users\\sample";
  const mount = ["", "mnt", "host-z", "sample", "private.txt"].join("/");
  const input = "User correction: " + root + "\\src\\a.ts " + mount + " " + home + "\\note.txt " + "/home/sample/file.txt";
  assert.equal(redactProjectText(input, root, { homeDir: home }),
    "User correction: src\\a.ts <HOME> <HOME>\\note.txt <HOME>/file.txt");
  assert.match(redactText(input, { homeDir: home, workspaceRoots: [root] }), /<WORKSPACE_1>\\src\\a\.ts <HOST_PATH> <HOME>\\note\.txt <HOST_PATH>/);
  const head = redactText("Initial goal: " + "neutral ".repeat(150) + " failure", {
    homeDir: home, truncateMode: "head", maxLen: 30,
  });
  assert.equal(head.length, 29);
  assert.match(head, /^Initial goal:/);
});

test("all evolution prompts keep line 2 internal, compact inputs and retain protected evidence", (t) => {
  const f = fixture(t), project = f.project("prompt");
  f.seedGlobal();
  const projectManifest = createInitialProjectManifest(project);
  const scorecard = evaluateVersionEfficacy({ ...f, packDir: f.paths.defaultPackRepo, date: DATE, dryRun: true });
  const huge = 'size "\\ data\n'.repeat(4000);
  const incident = (id: string, signalType: RedactedIncident["signalType"]): RedactedIncident => ({
    id, date: DATE, arcId: "fixture", sources: ["claude"], sessionIds: ["fixture"],
    signalType, severity: "normal", summary: "fixture", contextExcerpt: huge, createdAt: at(), effectiveVersion: "1.0.0",
  });
  const incidents = [incident("manual-anchor", "MANUAL_RECORD"), incident("correction-anchor", "USER_CORRECTION"),
    ...Array.from({ length: 85 }, (_, i) => incident("noise-" + i, "SESSION_REVIEW_SAMPLE"))];
  const candidates: CandidateItem[] = Array.from({ length: 35 }, (_, i) => ({
    mistakeClass: "fixture-" + i, severity: "normal", occurrences: 1, sessionIds: ["fixture"],
    status: i === 0 ? "ready" : "observing", proposedDomain: "fixture", summary: huge, firstSeen: at(), lastSeen: at(i),
  }));
  assert.deepEqual(compactCandidatesForPrompt(candidates).slice(0, 2).map((c) => c.mistakeClass), ["fixture-0", "fixture-34"]);
  assert.equal(compactCandidatesForPrompt(candidates).length, 25);
  assert.equal(fitIncidentsToPromptBudget(incidents, 0).every((item) => item.contextExcerpt.length <= 420), true);
  assert.deepEqual(fitIncidentsToPromptBudget(incidents, 21_300).map((item) => item.id), ["manual-anchor", "correction-anchor"]);
  const common = { date: DATE, coreMarkdown: huge, incidents, candidates, scorecard, recentRetros: [{ date: DATE, summary: huge }] };
  for (const mode of ["daily", "weekly"] as const) {
    const global = buildEvolutionPrompt({ ...common, mode, manifest: { ...manifest, changelogSummary: huge } });
    const scoped = buildProjectEvolutionPrompt({ ...f, ...common, mode, project, manifest: projectManifest });
    for (const prompt of [global, scoped]) {
      assert.equal(prompt.split("\n")[1], INTERNAL_EVOLVER_MARKER);
      assert.ok(prompt.length <= MAX_EVOLUTION_PROMPT_CHARS);
      assert.match(prompt, /manual-anchor/);
      assert.match(prompt, /correction-anchor/);
    }
    assert.ok(scoped.split("\n")[0]!.endsWith(project.name));
  }
  const proposal = parseEvolutionProposal('{"analysisSummary":"fixture","bumpLevel":"none"}');
  const reviewer = { proposal, scorecard, currentCore: "", stagedCore: "" };
  assert.equal(buildReviewerPrompt({ ...reviewer, stagedManifest: manifest }).split("\n")[1], INTERNAL_EVOLVER_MARKER);
  const scopedReviewer = buildProjectReviewerPrompt({ ...reviewer, stagedManifest: projectManifest });
  assert.equal(scopedReviewer.split("\n")[0], "# 项目演进独立红队评审");
  assert.equal(scopedReviewer.split("\n")[1], INTERNAL_EVOLVER_MARKER);
  for (const pack of [manifest, projectManifest]) {
    assert.equal(buildLintRepairPrompt({ mode: "daily", date: DATE, coreMarkdown: "",
      manifest: pack, originalProposal: proposal, lintIssues: [] }).split("\n")[1], INTERNAL_EVOLVER_MARKER);
  }
});

test("runner transport uses stdin consistently, retaining a native argv budget", () => {
  const text = "fixture\n".repeat(1800);
  const cwd = path.resolve("runner-work", "run-XXXXXX");
  for (const platform of ["win32", "linux", "darwin"] as const) {
    const dsh = buildRunnerCliInvocation({ adapter: "dsh-cli", model: "default", timeoutSeconds: 5 }, text, cwd)!;
    const plan = planCliInvocation("fixture.exe", dsh.args, dsh.windowsPrompt, platform);
    assert.deepEqual(plan.args, ["headless", "-"]);
    assert.equal(plan.input, text);
    const option = planCliInvocation("fixture.exe", ["headless", "-fixture"], {
      text: "-fixture", stdinArgs: ["headless", "-"],
    }, platform);
    assert.equal(option.input, "-fixture");
  }
  const agy = buildRunnerCliInvocation({ adapter: "antigravity-cli", model: "default", timeoutSeconds: 5 },
    "x".repeat(MAX_EVOLUTION_PROMPT_CHARS), cwd)!;
  assert.equal(planCliInvocation("fixture.exe", agy.args, agy.windowsPrompt, "win32").viaShell, false);
  assert.throws(() => planCliInvocation("fixture.cmd", agy.args, agy.windowsPrompt, "win32"), /batch command-line limit/);
});

test("audit CLI is read-only, builds all pack prompts, and fails on a real transport/pack invariant", async (t) => {
  const f = fixture(t);
  f.seedGlobal();
  f.project("audit");
  f.config.redaction.globalDenylistPatterns = ["fixture-denylist"];
  f.jsonl(path.join(f.paths.claudeProjectsDir, "fixture", "human.jsonl"), [
    { type: "user", timestamp: at(), message: { content: "Goal" } },
    { type: "assistant", timestamp: at(1), message: { content: "Done" } },
    { type: "user", timestamp: at(2), message: { content: "Wrong, fixture-denylist" } },
  ]);
  const logPath = path.join(f.paths.claudeProjectsDir, "fixture", "human.jsonl");
  const stat = fs.statSync(logPath);
  f.write(f.paths.watermarksFile, JSON.stringify({ schemaVersion: 1,
    entries: { ["claude:" + logPath]: { mtimeMs: stat.mtimeMs, size: stat.size, lastTimestamp: at(2) } } }));
  saveConfig(f.paths, f.config);
  const before = f.snapshot();
  const audit = await runPipelineAudit(f.config, f.paths, { date: DATE });
  assert.equal(audit.ok, true, JSON.stringify(audit));
  assert.equal(audit.summary.sessions, 1);
  assert.equal(audit.summary.globalIncidents, 1);
  assert.equal(audit.summary.prompts, 7);
  assert.equal(audit.checks.length, 8);
  assert.deepEqual(audit.violations, []);
  assert.doesNotMatch(JSON.stringify(audit), /fixture-denylist/);
  for (const args of [["audit", "--date", DATE], ["audit", "--date", DATE, "--json"]]) {
    const result = f.cli(...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(JSON.parse(result.stdout), audit);
  }
  assert.match(f.cli("--help").stdout, /audit \[--since/);
  assert.deepEqual(f.snapshot(), before);

  if (process.platform === "win32") {
    const bin = path.join(f.root, "bin");
    f.write(path.join(bin, "agy.cmd"), "@exit /b 99\r\n");
    const envPath = process.env.PATH;
    const primary = f.config.runner.primary;
    try {
      process.env.PATH = bin;
      f.config.runner.primary = { ...primary, adapter: "antigravity-cli" };
      const blocked = await runPipelineAudit(f.config, f.paths, { date: DATE });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.summary.prompts, 7);
      for (const location of ["global.daily", "global.weekly", "project[0].daily", "project[0].weekly"]) {
        assert.ok(blocked.violations.some((item) => item.location === location), location);
      }
      assert.ok(blocked.violations.every((item) => item.reason === "Prompt does not fit configured runner transport"));
    } finally {
      if (envPath === undefined) delete process.env.PATH;
      else process.env.PATH = envPath;
      f.config.runner.primary = primary;
    }
  }

  fs.unlinkSync(path.join(f.paths.defaultPackRepo, "CORE.md"));
  const brokenBefore = f.snapshot();
  const broken = f.cli("audit", "--json", "--date", DATE);
  assert.equal(broken.status, 1);
  const report = JSON.parse(broken.stdout) as typeof audit;
  assert.equal(report.ok, false);
  assert.deepEqual(report.violations.map((item) => [item.check, item.location]),
    ["daily", "weekly", "reviewer", "lint-repair"].map((phase) => ["prompt-budget-and-transport", "global." + phase]));
  assert.deepEqual(f.snapshot(), brokenBefore);
});
