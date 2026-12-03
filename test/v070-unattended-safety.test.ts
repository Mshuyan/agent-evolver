import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { collectCodexSessions } from "../dist/collect/adapters/codex.js";
import { collectOpenCodeSessions } from "../dist/collect/adapters/opencode.js";
import { parseJsonObject } from "../dist/collect/adapters/shared.js";
import { collectSessionsAndIncidents } from "../dist/collect/collector.js";
import { isVerificationCommand } from "../dist/collect/detectors.js";
import { containsUnmaskedSecretAssignment, redactText } from "../dist/collect/redactor.js";
import { enableProject, getProjectStatus, uninstallProject } from "../dist/commands/project.js";
import { recordMistake } from "../dist/commands/record-mistake.js";
import { applyConfigPatch, createDefaultConfig, loadConfig, setConfigByDotPath } from "../dist/config.js";
import { loadCandidates, saveCandidates } from "../dist/evolve/candidates.js";
import { computeVersionScorecardCore } from "../dist/evolve/eval.js";
import { applyGlobalReview, runEvolve, runScopedEvolve } from "../dist/evolve/evolver.js";
import { acceptLintRepair, parseEvolutionProposal } from "../dist/evolve/prompts.js";
import { lintPack } from "../dist/pack/lint.js";
import { readManifest, writeManifest } from "../dist/pack/manifest.js";
import { readProjectManifest, rollbackProjectFromSnapshot, stageCurrentProjectPack, syncProjectArtifacts, writeProjectManifest } from "../dist/pack/project-pack.js";
import { publishPackChanges, publishReviewArtifact, publishStagedPack, rollbackPack } from "../dist/pack/publish.js";
import { resolvePaths, resolveProjectPrivatePaths, resolveProjectRepoPaths } from "../dist/paths.js";
import { subscribePack, syncNow } from "../dist/sync/syncer.js";
import { uninstallTargets } from "../dist/sync/targets.js";
import { appendJsonl, extractManagedBlockBody, readJsonl, removeManagedBlock, upsertManagedBlock } from "../dist/utils/fs.js";
import { gitCommitAll, gitHeadHash, gitInit, gitPush, gitTag, gitTagExists, runGit } from "../dist/utils/git.js";
import { withFileLock, withFileLockSync } from "../dist/utils/lock.js";
import type { EvolutionProposal, PackManifest, PrincipleMeta, ProposedPrincipleChange, RedactedIncident, WatermarkStore } from "../src/types.js";

const VERSION = "1.0.0";
const DATE = "2026-01-02";
const TIME = DATE + "T12:00:00.000Z";
const SKILL = "methodology-fixture";
const FIXTURE_CLASS = "unchecked-result";

function write(file: string, body: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}

function json(file: string, value: unknown): string { return write(file, JSON.stringify(value)); }
function read(file: string): string { return fs.readFileSync(file, "utf8"); }

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-v070-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: path.join(root, "home"), evolverHome: path.join(root, "state") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.schedule.timezone = "UTC";
  config.paseo.enabled = "off";
  config.sources.enabled = ["claude"];
  config.sources.arcStitching.enabled = false;
  config.targets.enabled = ["shared-agents"];
  config.targets.syncHooks = false;
  config.runner = { primary: { adapter: "mock", model: "fixture", timeoutSeconds: 5 }, fallback: null, reviewer: null };
  config.publish = { mode: "auto", autoGitCommitTag: false, autoGitPush: false };
  return { root, paths, config };
}

function rule(id = "P-VERF-01", action: ProposedPrincipleChange["action"] = "update"): ProposedPrincipleChange {
  return { id, action, title: "核验当前结果", domain: "verification", targetMistakeClass: FIXTURE_CLASS,
    playbook: "", trigger: "报告成功前", actionText: "核对当前输出", antiPattern: "只引用旧记录", selfCheck: "是否核对本次输出？" };
}

function meta(id: string, introducedIn = VERSION, lastTouchedIn = introducedIn): PrincipleMeta {
  return { id, title: "核验当前结果", status: "probation", domain: "verification",
    introducedIn, lastTouchedIn, targetMistakeClass: FIXTURE_CLASS, playbook: "" };
}

function proposal(principleChanges: ProposedPrincipleChange[] = []): EvolutionProposal {
  return { analysisSummary: "Verify the result", l0ToL3Findings: [],
    selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "" },
    bumpLevel: "patch", changelogBullets: ["Validate the fixture"], principleChanges, skillUpdates: [] };
}

function pack(dir: string, version = VERSION, item = meta("P-VERF-01")): PackManifest {
  write(path.join(dir, "CORE.md"), [
    "# Fixture methodology", "", "### " + item.id + " " + item.title, "- **触发**: 报告成功前",
    "- **动作**: 核对当前输出", "- **反模式**: 只引用旧记录", "- **自检**: 是否核对本次输出？", "",
  ].join("\n"));
  write(path.join(dir, "CHANGELOG.md"), "# Changelog\n");
  const skillPath = "skills/" + SKILL + "/SKILL.md";
  write(path.join(dir, skillPath), "---\nname: " + SKILL + "\ndescription: Verify fixture results\n---\nCheck the output.\n");
  const manifest: PackManifest = {
    schemaVersion: 1, packVersion: version, updatedAt: TIME, principles: [item],
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
    skills: [{ name: SKILL, path: skillPath, description: "Verify fixture results" }], changelogSummary: "Fixture pack",
  };
  writeManifest(dir, manifest);
  assert.equal(lintPack(dir).ok, true, JSON.stringify(lintPack(dir).issues));
  return manifest;
}

function isolateGit(t: TestContext, root: string): void {
  const env = { GIT_CONFIG_GLOBAL: path.join(root, "fixture.gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("CLI rejects an option in place of a summary, accepts its literal spelling, and force-recovers corrupt config", (t) => {
  const { root, paths } = fixture(t);
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.resolve("dist/cli.js"), ...args], {
    encoding: "utf8", env: { ...process.env, AGENT_EVOLVER_TEST_HOME: paths.homeDir, AGENT_EVOLVER_HOME: paths.evolverHome,
      GIT_CONFIG_GLOBAL: path.join(root, "fixture.gitconfig"), GIT_CONFIG_NOSYSTEM: "1" },
  });
  const blocked = cli("record-mistake", "--summary", "--dry-run");
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /--summary requires a value/);
  assert.equal(fs.existsSync(paths.evolverHome), false);
  const literal = cli("record-mistake", "--summary=--dry-run");
  assert.equal(literal.status, 0, literal.stderr);
  assert.equal(JSON.parse(literal.stdout).summary, "--dry-run");
  write(paths.configFile, "{corrupt");
  const repaired = cli("init", "--force", "--no-scheduler");
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(loadConfig(paths).schemaVersion, 1);
});

test("global rollback preserves ignored and untracked files and rejects collisions before writes", (t) => {
  const { root } = fixture(t);
  isolateGit(t, root);
  const dir = path.join(root, "pack");
  pack(dir);
  gitInit(dir);
  runGit(["config", "core.autocrlf", "true"], { cwd: dir });
  write(path.join(dir, ".gitattributes"), "*.txt text\n");
  write(path.join(dir, ".gitignore"), "ignored.txt\n");
  const active = write(path.join(dir, "active.txt"), "stable\n");
  const collision = write(path.join(dir, "restore.txt"), "tracked stable file\n");
  gitCommitAll(dir, "Stable fixture");
  gitTag(dir, "v1.0.0", "Stable fixture");
  const ignored = write(path.join(dir, "ignored.txt"), "local ignored");
  write(active, "stable\r\n");
  const policy = { autoGitCommitTag: true, autoGitPush: false };
  assert.equal(publishPackChanges(dir, policy).committed, false);
  fs.unlinkSync(collision);
  writeManifest(dir, { ...readManifest(dir), packVersion: "1.0.1" });
  write(active, "latest\r\n");
  gitCommitAll(dir, "Latest fixture");
  gitTag(dir, "v1.0.1", "Latest fixture");
  const untracked = write(path.join(dir, "untracked.txt"), "local untracked");
  write(collision, "do not overwrite");
  const head = gitHeadHash(dir);
  const before = [active, collision, ignored, untracked, path.join(dir, "manifest.json")].map(read);
  const rollback = () => rollbackPack(dir, { ...policy, toTag: "v1.0.0", reason: "Fixture regression" });
  assert.throws(rollback, /untracked or ignored path/);
  assert.equal(gitHeadHash(dir), head);
  assert.deepEqual([active, collision, ignored, untracked, path.join(dir, "manifest.json")].map(read), before);
  fs.unlinkSync(collision);
  assert.equal(rollback().restoredFromTag, "v1.0.0");
  assert.match(read(collision), /tracked stable file/);
  assert.match(read(active), /^stable/);
  assert.equal(read(ignored), "local ignored");
  assert.equal(read(untracked), "local untracked");
  assert.equal(runGit(["ls-files", "--", "untracked.txt", "ignored.txt"], { cwd: dir }), "");
});

test("syncNow accepts a same-tag HEAD advance but leaves the accepted pack and targets intact after bad remote lint", (t) => {
  const { root, paths, config } = fixture(t);
  isolateGit(t, root);
  const upstream = path.join(root, "upstream");
  const bare = path.join(root, "bare.git");
  pack(upstream);
  gitInit(upstream);
  fs.mkdirSync(bare);
  runGit(["init", "--bare"], { cwd: bare });
  runGit(["remote", "add", "origin", bare], { cwd: upstream });
  gitCommitAll(upstream, "Baseline fixture");
  gitTag(upstream, "v1.0.0", "Baseline fixture");
  gitPush(upstream, "main", "v1.0.0");
  subscribePack(bare, config, paths);
  syncNow(config, paths);
  const skill = path.join(upstream, "skills", SKILL, "SKILL.md");
  const installed = path.join(paths.sharedAgentsSkillsDir, SKILL, "SKILL.md");
  fs.appendFileSync(skill, "New content with the same tag.\n");
  gitCommitAll(upstream, "Advance without tagging");
  gitPush(upstream);
  assert.equal(syncNow(config, paths).pulled, true);
  const good = gitHeadHash(paths.defaultPackRepo);
  const usable = read(installed);
  assert.equal(good, gitHeadHash(upstream));
  assert.match(usable, /New content with the same tag/);
  write(path.join(upstream, "manifest.json"), "invalid");
  gitCommitAll(upstream, "Reject this invalid content");
  gitPush(upstream);
  const result = syncNow(config, paths, { quiet: true });
  assert.equal(result.pulled, false);
  assert.match(result.warnings?.join("\n") ?? "", /Staged pack failed lint/);
  assert.equal(gitHeadHash(paths.defaultPackRepo), good);
  assert.equal(lintPack(paths.defaultPackRepo).ok, true);
  assert.equal(read(installed), usable);
});

test("ownership ledgers preserve user skills and Antigravity hooks and helpers", (t) => {
  const { root, paths, config } = fixture(t);
  pack(paths.defaultPackRepo);
  config.targets.enabled = ["shared-agents", "antigravity"];
  config.targets.syncHooks = true;
  const userSkill = write(path.join(paths.sharedAgentsSkillsDir, "methodology-personal", "SKILL.md"), "user");
  const helper = write(path.join(paths.antigravityPluginDir, "extra-helper.mjs"), "// user\n");
  const hook = { user: { SessionStart: [{ type: "command", command: "node extra-helper.mjs" }] } };
  const hooks = json(path.join(paths.antigravityPluginDir, "hooks.json"), hook);
  syncNow(config, paths, { noPull: true });
  assert.deepEqual(JSON.parse(read(path.join(paths.sharedAgentsSkillsDir, "managed-targets.json"))).skills, [SKILL]);
  const projectDir = path.join(root, "project");
  fs.mkdirSync(projectDir);
  const registered = enableProject(config, paths, { dir: projectDir });
  const repo = resolveProjectRepoPaths(projectDir);
  const priv = resolveProjectPrivatePaths(paths, registered.project.id);
  const projectUser = write(path.join(repo.projectSkillsDir, "project-personal", "SKILL.md"), "user project");
  const staged = path.join(root, "stage");
  const manifest = stageCurrentProjectPack(registered.project, staged);
  const skill = { name: "project-fixture", path: "skills/project-fixture/SKILL.md", description: "Check a fixture result" };
  write(path.join(staged, skill.path), "---\nname: project-fixture\ndescription: Check a fixture result\n---\nVerify the outcome.\n");
  json(path.join(staged, "manifest.json"), { ...manifest, skills: [skill] });
  syncProjectArtifacts(registered.project, priv, staged);
  assert.deepEqual(JSON.parse(read(path.join(repo.evolverDir, "managed-targets.json"))).skills, [skill.name]);
  uninstallProject(registered.config, paths, { dirOrId: registered.project.id, removePrivate: true });
  uninstallTargets(paths);
  assert.equal(read(userSkill), "user");
  assert.equal(read(projectUser), "user project");
  assert.equal(read(helper), "// user\n");
  assert.deepEqual(JSON.parse(read(hooks)), hook);
});

test("managed blocks preserve BOM, nested skills links fail lint, and a live PID lock is never reclaimed", (t) => {
  const { root, paths } = fixture(t);
  const text = "\uFEFF" + "<!-- AGENT-METHODOLOGY:BEGIN version=\"1.0.0\" -->\r\nold\r\n" +
    "<!-- AGENT-METHODOLOGY:END -->\r\nlocal notes\r\n";
  const changed = upsertManagedBlock(text, "1.0.1", "updated");
  assert.equal(extractManagedBlockBody(text), "old");
  assert.ok(changed.startsWith("\uFEFF<!--"));
  assert.equal(extractManagedBlockBody(changed), "updated");
  assert.equal(removeManagedBlock(changed).content, "\uFEFFlocal notes\r\n");
  pack(paths.defaultPackRepo);
  const target = path.join(root, "fixture");
  fs.mkdirSync(target);
  const nested = path.join(paths.defaultPackRepo, "skills", SKILL, "docs", "linked");
  fs.mkdirSync(path.dirname(nested));
  fs.symlinkSync(target, nested, process.platform === "win32" ? "junction" : "dir");
  const lint = lintPack(paths.defaultPackRepo);
  assert.equal(lint.ok, false);
  assert.ok(lint.issues.some((issue) => issue.code === "SKILL_SYMLINK_ESCAPE" && issue.file.endsWith("linked")));
  const existing = { pid: process.pid, createdAt: 1, token: "fixture" };
  json(paths.lockFile, existing);
  assert.throws(() => withFileLockSync(paths.lockFile, () => assert.fail("live lock reclaimed"),
    { staleMs: 1, timeoutMs: 10, pollMs: 1 }), /Timed out/);
  assert.deepEqual(JSON.parse(read(paths.lockFile)), existing);
});

test("project artifact writes recover mid-flight or retain a usable journal on undo failure", (t) => {
  const { root, paths, config } = fixture(t);
  const projectDir = path.join(root, "project");
  fs.mkdirSync(projectDir);
  const { project } = enableProject(config, paths, { dir: projectDir });
  const priv = resolveProjectPrivatePaths(paths, project.id);
  const { agentsMdFile } = resolveProjectRepoPaths(projectDir);
  const original = "\uFEFF# User instructions\r\n";
  const stage = path.join(root, "stage");
  stageCurrentProjectPack(project, stage);
  const rename = fs.renameSync;
  for (const failUndo of [false, true]) {
    write(agentsMdFile, original);
    let changes = 0;
    const inject = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === agentsMdFile && ++changes === 1) {
        rename(from, to);
        throw new Error("Injected mid-flight error");
      }
      if (to === agentsMdFile && failUndo) throw new Error("Injected undo failure");
      return rename(from, to);
    });
    try {
      assert.throws(() => syncProjectArtifacts(project, priv, stage), (error) => {
        if (!failUndo) return error instanceof Error && error.message.includes("mid-flight");
        assert.ok(error instanceof AggregateError);
        const journal = /Recovery journal retained at (.+): Error:/.exec(error.message)?.[1];
        assert.ok(journal);
        t.after(() => fs.rmSync(journal, { recursive: true, force: true }));
        const entry = JSON.parse(read(path.join(journal, "entries.jsonl")).trim());
        assert.equal(entry.dest, agentsMdFile);
        assert.equal(read(path.join(journal, entry.backup)), original);
        return true;
      });
    } finally { inject.mock.restore(); }
    const journal = path.join(priv.rootDir, "pending-sync-journal");
    if (!failUndo) {
      assert.equal(read(agentsMdFile), original);
      assert.equal(fs.existsSync(journal), false);
    } else {
      assert.equal(fs.existsSync(journal), true);
      const retained = read(path.join(journal, "entries.jsonl"));
      const live = read(agentsMdFile);
      assert.throws(() => syncProjectArtifacts(project, priv, stage), /Unfinished project sync.*pending-sync-journal/);
      assert.equal(read(path.join(journal, "entries.jsonl")), retained);
      assert.equal(read(agentsMdFile), live);
    }
  }
});

function addProject(f: ReturnType<typeof fixture>) {
  const dir = path.join(f.root, "fixture-project");
  fs.mkdirSync(dir);
  const registration = enableProject(f.config, f.paths, { dir, publishMode: "auto", keepDefaultScope: true });
  return { ...registration, repo: resolveProjectRepoPaths(dir), priv: resolveProjectPrivatePaths(f.paths, registration.project.id) };
}

test("partial collection blocks otherwise eligible promotions and stages global and project proposals instead of applying", async (t) => {
  const f = fixture(t);
  const { project, config, repo, priv } = addProject(f);
  pack(f.paths.defaultPackRepo);
  const stage = path.join(f.root, "project-seed");
  const seeded = stageCurrentProjectPack(project, stage);
  const projectRule = meta("PP-VERF-01");
  write(path.join(stage, "CORE.md"), read(path.join(stage, "CORE.md")) +
    "\n### " + projectRule.id + " " + projectRule.title +
    "\n- **触发**: 报告成功前\n- **动作**: 核对当前输出\n- **反模式**: 只引用旧记录\n- **自检**: 是否核对本次输出？\n");
  json(path.join(stage, "manifest.json"), { ...seeded, principles: [projectRule] });
  syncProjectArtifacts(project, priv, stage);
  config.rollback.windowMinDays = 0;
  config.rollback.windowMinSessions = 1;
  const deployment = { host: "", version: VERSION, deployedAt: DATE + "T08:00:00.000Z", targets: [] };
  for (const file of [f.paths.deploymentsFile, priv.deploymentsFile]) appendJsonl(file, deployment);
  writeClaude(f, project.rootPath, ["Inspect the fixture", "Checked the fixture", "Thanks for the check"]);
  config.sources.enabled = ["claude", "codex", "dsh"];
  write(f.paths.codexSessionsDir, "not a directory");
  write(path.join(f.paths.dshSessionsDir, "damaged", "session.jsonl.zstd"), "not a zstd frame");
  const collection = await collectSessionsAndIncidents(config, f.paths, { dryRun: true });
  assert.equal(collection.bySource.claude, 1);
  assert.deepEqual(collection.failedSources.map((failure) => failure.source), ["codex", "dsh"]);
  assert.match(collection.failedSources[0]?.error ?? "", /ENOTDIR|not a directory/i);
  assert.match(collection.failedSources[1]?.error ?? "", /failed to decompress/);
  assert.ok(collection.failedSources.every((failure) => !failure.error.includes(f.root)));
  const live = [path.join(f.paths.defaultPackRepo, "manifest.json"), repo.manifestFile, repo.agentsMdFile];
  const before = live.map(read);
  const requests = ["PP-VERF-01", "P-VERF-01"];
  const result = await runScopedEvolve(config, f.paths, { scope: "all", mode: "daily", date: DATE, force: true,
    mockHandler: () => {
      const id = requests.shift();
      assert.ok(id);
      return JSON.stringify(proposal([rule(id, "promote"), { ...rule(id), actionText: "读取并核对当前输出" }]));
    } });
  const global = result.global;
  const scoped = result.projects[0]?.result;
  for (const run of [global, scoped]) {
    assert.ok(run);
    assert.equal(run.scorecard.verdicts[0]?.verdict, "promote");
    assert.equal(run.action, "review_pending", JSON.stringify(run.lint));
    assert.deepEqual(run.failedSources, collection.failedSources);
    assert.deepEqual(run.proposal?.principleChanges.map((change) => change.action), ["update"]);
    assert.match(run.gatedDowngrades?.[0]?.reason ?? "", /Incomplete collection evidence/);
    assert.ok(run.reviewArtifactPath);
    assert.deepEqual(JSON.parse(read(run.reviewArtifactPath)).failedSources, collection.failedSources);
    assert.match(read(run.retroPath), /Failed sources: codex/);
  }
  assert.deepEqual(live.map(read), before);
  assert.equal(fs.existsSync(f.paths.syncStateFile), false);
});

function writeClaude(f: ReturnType<typeof fixture>, cwd: string,
  messages = ["Check the output", "The old output was reused", "Wrong, do not use the old output. Check the current result."]) {
  const roles = ["user", "assistant", "user"];
  write(path.join(f.paths.claudeProjectsDir, "fixture", "session.jsonl"),
    ["null", "[]", "123", "{bad", ...roles.map((role, index) => JSON.stringify({
      type: role, sessionId: "fixture-session", cwd, message: { role, content: messages[index] },
      timestamp: new Date(Date.parse(TIME) + index * 1000).toISOString(),
    }))].join("\n") + "\n");
}

test("re-collecting matches actual legacy global and project IDs even if arc membership changed", async (t) => {
  const f = fixture(t);
  const { project, config, priv } = addProject(f);
  writeClaude(f, project.rootPath);
  const preview = await collectSessionsAndIncidents(config, f.paths, { dryRun: true });
  assert.equal(preview.sessionsCollected, 1);
  assert.deepEqual(preview.failedSources, []);
  const rows = [preview.incidents, preview.projectIncidents?.[project.id] ?? []];
  assert.ok(rows[1]?.length && rows[1].every((incident) => incident.effectiveVersion === null));
  const ledgers = [f.paths.incidentsDir, priv.incidentsDir];
  for (const [index, incidents] of rows.entries()) {
    const current = incidents.find((incident) => incident.signalType === "USER_CORRECTION");
    assert.ok(current);
    const signal = preview.sessions[0]?.frictionSignals.find((item) => item.type === current.signalType);
    assert.ok(signal);
    const arcId = "prior-arc";
    const prefix = index ? [project.id, arcId, current.sessionIds[0]] : [arcId];
    const id = createHash("sha256").update([...prefix, signal.type, signal.turnIndex, signal.summary].join(":"))
      .digest("hex").slice(0, 16);
    assert.notEqual(id, current.id);
    appendJsonl(path.join(ledgers[index]!, current.date + ".jsonl"), { ...current, id, arcId });
  }
  const result = await collectSessionsAndIncidents(config, f.paths);
  assert.equal(result.sessionsCollected, 1);
  for (const ledger of ledgers) {
    const records = readJsonl<RedactedIncident>(path.join(ledger, DATE + ".jsonl"))
      .filter((item) => item.signalType === "USER_CORRECTION");
    assert.equal(records.length, 1);
    assert.equal(records[0]?.arcId, "prior-arc");
  }
});


test("legacy IDs do not suppress a new global or project incident with a different excerpt", async (t) => {
  const f = fixture(t);
  const { project, config, priv } = addProject(f);
  writeClaude(f, project.rootPath);
  const preview = await collectSessionsAndIncidents(config, f.paths, { dryRun: true });
  const ledgers = [f.paths.incidentsDir, priv.incidentsDir];
  for (const [index, incidents] of [preview.incidents, preview.projectIncidents?.[project.id] ?? []].entries()) {
    const current = incidents.find((incident) => incident.signalType === "USER_CORRECTION");
    const signal = preview.sessions[0]?.frictionSignals.find((item) => item.type === "USER_CORRECTION");
    assert.ok(current && signal);
    const arcId = "legacy-arc";
    const prefix = index ? [project.id, arcId, current.sessionIds[0]] : [arcId];
    const id = createHash("sha256").update([...prefix, signal.type, signal.turnIndex, signal.summary].join(":"))
      .digest("hex").slice(0, 16);
    appendJsonl(path.join(ledgers[index]!, current.date + ".jsonl"), {
      ...current, id, arcId, contextExcerpt: "Different historical context",
    });
  }
  await collectSessionsAndIncidents(config, f.paths);
  for (const ledger of ledgers) {
    const records = readJsonl<RedactedIncident>(path.join(ledger, DATE + ".jsonl"))
      .filter((item) => item.signalType === "USER_CORRECTION");
    assert.equal(records.length, 2);
    assert.notEqual(records[0]?.contextExcerpt, records[1]?.contextExcerpt);
  }
});

test("manual records hash session identity, hold the right lock for both writes, and heal a retry without double-counting", (t) => {
  const f = fixture(t);
  const { project, config, priv } = addProject(f);
  for (const scope of ["global", "project"] as const) {
    const ledger = scope === "global" ? f.paths : priv;
    const record = { config, paths: f.paths, summary: "Fixture result was not checked", scope, projectDir: project.id,
      sessionId: "fixture-a", severity: "high" as const };
    const append = fs.appendFileSync;
    let writes = 0;
    const checkAppend = t.mock.method(fs, "appendFileSync", (...args: Parameters<typeof fs.appendFileSync>) => {
      if (typeof args[0] === "string" && args[0].startsWith(ledger.incidentsDir + path.sep)) {
        writes++;
        assert.equal(JSON.parse(read(ledger.lockFile)).pid, process.pid);
      }
      return append(...args);
    });
    const rename = fs.renameSync;
    let failCandidate = true;
    const checkCandidate = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === ledger.candidatesFile) {
        assert.equal(JSON.parse(read(ledger.lockFile)).pid, process.pid);
        if (failCandidate) throw new Error("Injected candidate write failure");
      }
      return rename(from, to);
    });
    try {
      assert.throws(() => recordMistake(record), /Injected candidate write failure/);
      assert.equal(fs.existsSync(ledger.lockFile), false);
      assert.deepEqual(loadCandidates(ledger.candidatesFile), []);
      failCandidate = false;
      const first = recordMistake(record);
      const file = path.join(ledger.incidentsDir, first.date + ".jsonl");
      assert.deepEqual(readJsonl<RedactedIncident>(file).map((item) => item.id), [first.id]);
      assert.deepEqual(loadCandidates(ledger.candidatesFile)[0]?.sessionIds, ["fixture-a"]);
      const second = recordMistake({ ...record, sessionId: "fixture-b" });
      assert.notEqual(second.id, first.id);
      assert.equal(recordMistake(record).id, first.id);
      assert.equal(writes, 2);
      assert.deepEqual(loadCandidates(ledger.candidatesFile)[0]?.sessionIds, ["fixture-a", "fixture-b"]);
      assert.equal(loadCandidates(ledger.candidatesFile)[0]?.occurrences, 2);
      assert.equal(fs.existsSync(ledger.lockFile), false);
    } finally {
      checkCandidate.mock.restore();
      checkAppend.mock.restore();
    }
  }
});

test("probation rollback thresholds only count evidence exposed to the latest revision", (t) => {
  const { config } = fixture(t);
  const item = meta("P-VERF-01", "1.0.0", "1.1.0");
  const old = "1.0.0";
  const current = "1.1.0";
  const correction = (id: string, effectiveVersion: string | null): RedactedIncident => ({
    id, date: DATE, createdAt: TIME, occurredAt: TIME, arcId: id,
    sources: ["claude"], sessionIds: [id], effectiveVersion, signalType: "USER_CORRECTION",
    severity: "high", summary: "Override the fixture rule", contextExcerpt: "Result issue",
    inferredMistakeClass: FIXTURE_CLASS, suspectedOverridePrincipleId: item.id,
  });
  config.rollback.immediateMinSessions = 2;
  config.rollback.windowMinDays = 0;
  config.rollback.windowMinSessions = 2;
  const score = (incidents: RedactedIncident[], version = item) => computeVersionScorecardCore({
    config, date: DATE, now: new Date(TIME), refNowMs: Date.parse(TIME),
    manifest: { updatedAt: TIME, principles: [version] },
    activeVersion: current, deployedTargets: [], incidents, sessionVersions: new Map(), scannedSessions: [],
    deployments: [{ version: current, deployedAt: DATE + "T08:00:00.000Z", host: "fixture", targets: [] }],
    listRollbackVersions: () => ["v0.9.0", "v1.0.0"],
  }).rollbackDecision;
  const prior = [correction("old-a", old), correction("old-b", old)];
  const latest = [correction("new-a", current), correction("new-b", current)];
  assert.equal(score([...prior, correction("unknown", null), latest[0]!]).shouldRollback, false);
  assert.equal(score([{ ...latest[0]!, sessionIds: ["unattributed-a", "unattributed-b"] }]).shouldRollback, false);
  assert.equal(score([...prior, ...latest]).targetVersion, "v1.0.0");
  config.rollback.immediateMinSessions = 3;
  assert.equal(score([...prior, latest[0]!]).shouldRollback, false);
  assert.equal(score([...prior, ...latest]).tier, "windowed");
  config.rollback.immediateMinSessions = 2;
  const { lastTouchedIn: _unset, ...legacy } = item;
  assert.equal(score(prior, legacy as PrincipleMeta).targetVersion, "v0.9.0");
});

test("OpenCode overlaps the exact one-second boundary in both units, skips non-objects and recovers from DB rewind", async (t) => {
  const { root } = fixture(t);
  const baseMs = Date.parse(TIME);
  for (const unit of [1, 1_000]) {
    const file = path.join(root, "opencode-" + unit + ".db");
    const wm: WatermarkStore = { schemaVersion: 1, entries: {} };
    const key = "opencode:" + file;
    const makeDb = () => {
      const db = new DatabaseSync(file);
      db.exec("CREATE TABLE session (id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);" +
        "CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);" +
        "CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT);");
      return db;
    };
    const insert = (db: DatabaseSync, id: string, ms: number) => {
      const time = ms / unit;
      db.prepare("INSERT INTO session VALUES (?, ?, ?, ?)").run(id, root, time, time);
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(id + "-invalid", id, time, "null");
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(id + "-message", id, time, '{"role":"user","content":"fixture"}');
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run(id + "-part", id + "-message", id, "[]");
    };
    let db = makeDb();
    insert(db, "initial", baseMs);
    db.close();
    assert.deepEqual((await collectOpenCodeSessions(file, wm)).map((item) => item.sessionId), ["initial"]);
    db = new DatabaseSync(file);
    insert(db, "too-old", baseMs - 2000);
    insert(db, "exact-overlap", baseMs - 1000);
    insert(db, "same-watermark", baseMs);
    db.close();
    const touched = new Date(Date.now() + 2000);
    fs.utimesSync(file, touched, touched);
    const next = await collectOpenCodeSessions(file, wm);
    assert.deepEqual(next.map((item) => item.sessionId).sort(), ["exact-overlap", "initial", "same-watermark"]);
    assert.ok(next.every((item) => item.turns.length === 1 && item.turns[0]?.role === "user"));
    assert.equal(wm.entries[key]?.lastTimestamp, TIME);
    fs.unlinkSync(file);
    db = makeDb();
    insert(db, "recreated", baseMs - 60_000);
    db.close();
    assert.deepEqual((await collectOpenCodeSessions(file, wm)).map((item) => item.sessionId), ["recreated"]);
    assert.equal(wm.entries[key]?.lastTimestamp, new Date(baseMs - 60_000).toISOString());
  }
});

test("secret redaction handles parentheses and brackets without damaging quoted JSON or ordinary prose", () => {
  const options = { homeDir: "" };
  const value = "sample(a)[b]suffix";
  const input = "password=" + value + "; continue (ordinary) [text]";
  assert.equal(containsUnmaskedSecretAssignment(input), true);
  const masked = redactText(input, options);
  assert.equal(masked, "password=<REDACTED:SECRET_1>; continue (ordinary) [text]");
  assert.equal(containsUnmaskedSecretAssignment(masked), false);
  const quoted = JSON.stringify({ token: value, note: "Keep [brackets] (and parentheses)" });
  const maskedJson = redactText(quoted, options);
  assert.deepEqual(JSON.parse(maskedJson), { token: "<REDACTED:SECRET_1>", note: "Keep [brackets] (and parentheses)" });
  assert.equal(containsUnmaskedSecretAssignment(maskedJson), false);
  const flags = "--token=sampleToken --api-key=sampleKey --password=samplePassword --secret=sampleSecret " +
    "--access-key=sampleAccess --passwd=samplePasswd non-token=notasecret sub_secret=notasecret";
  assert.equal(containsUnmaskedSecretAssignment(flags), true);
  const maskedFlags = redactText(flags, options);
  assert.match(maskedFlags, /--token=<REDACTED:SECRET_1> --api-key=<REDACTED:SECRET_2>/);
  assert.match(maskedFlags, /--passwd=<REDACTED:SECRET_6> non-token=notasecret sub_secret=notasecret/);
  assert.equal(containsUnmaskedSecretAssignment(maskedFlags), false);
  const array = JSON.stringify({ token: ["sampleToken", "sampleSecond", 123456, "short"], nested: { passwd: "sampleToken" } });
  assert.equal(containsUnmaskedSecretAssignment(array), true);
  const maskedArray = redactText(array, options);
  assert.deepEqual(JSON.parse(maskedArray), {
    token: ["<REDACTED:SECRET_1>", "<REDACTED:SECRET_2>", 123456, "short"], nested: { passwd: "<REDACTED:SECRET_1>" },
  });
  assert.equal(containsUnmaskedSecretAssignment(maskedArray), false);
  const container = '{"token":[123456,7],"note":"non-secret structure"}';
  assert.equal(redactText(container, options), container);
  assert.equal(containsUnmaskedSecretAssignment(container), false);
  const embedded = 'response: {"token": ["sampleToken", "sampleSecond", 123456, "short"]}';
  assert.equal(containsUnmaskedSecretAssignment(embedded), true);
  const maskedEmbedded = redactText(embedded, options);
  assert.equal(maskedEmbedded, 'response: {"token": ["<REDACTED:SECRET_1>", "<REDACTED:SECRET_2>", 123456, "short"]}');
  assert.equal(containsUnmaskedSecretAssignment(maskedEmbedded), false);
  const embeddedNumeric = 'response: {"token": [123456, 7]}';
  assert.equal(redactText(embeddedNumeric, options), embeddedNumeric);
  assert.equal(containsUnmaskedSecretAssignment(embeddedNumeric), false);
  assert.equal(redactText("Report a token count (then continue) [optional]", options),
    "Report a token count (then continue) [optional]");
});

test("verification command recognition distinguishes whitespace checks and real Maven lifecycle work", () => {
  for (const command of ["git diff --check", "git diff --cached --check", "mvn clean test", "./mvnw -f pom.xml clean verify", "mvn package", "mvn surefire:test",
    "mvn failsafe:integration-test", "mvn failsafe:verify", "mvn checkstyle:check", "mvn spotbugs:check",
    "mvn pmd:check", "mvn spotless:check", "mvn -DskipTests=false surefire:test", "mvn -DskipTests package"]) {
    assert.equal(isVerificationCommand(command), true, command);
  }
  for (const command of ["git diff", "git diff -- --check", "mvn", "mvn clean", "mvn -f test clean", 'mvn -Dnote="run test now" clean',
    "mvn -DskipTests surefire:test", "mvn -D maven.test.skip=true test", "mvn surefire:help"]) {
    assert.equal(isVerificationCommand(command), false, command);
  }
});


test("legacy sync protects unowned paths; explicit Git subscription archives a non-pack directory", (t) => {
  const { root, paths, config } = fixture(t);
  isolateGit(t, root);
  const upstream = path.join(root, "source");
  pack(upstream);
  gitInit(upstream);
  gitCommitAll(upstream, "Fixture");
  const local = paths.defaultPackRepo;
  const personal = write(path.join(local, "local.txt"), "preserve this");
  config.pack.remoteUrl = upstream;
  assert.throws(() => syncNow(config, paths), /not owned by the methodology pack/);
  assert.equal(read(personal), "preserve this");
  const subscribed = subscribePack(upstream, config, paths);
  const backup = subscribed.warnings?.find((warning) => warning.includes("原目录已备份至 "))?.split("原目录已备份至 ")[1];
  assert.ok(backup);
  assert.equal(read(path.join(backup, "pack", "local.txt")), "preserve this");
  assert.equal(readManifest(local).packVersion, subscribed.version);
  const linked = path.join(root, "linked-pack");
  config.pack.localRepo = linked;
  fs.symlinkSync(upstream, linked, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => syncNow(config, paths), /not owned by the methodology pack/);
  assert.ok(fs.lstatSync(linked).isSymbolicLink());
});

function initReleaseFixture(t: TestContext, f: ReturnType<typeof fixture>) {
  isolateGit(t, f.root);
  const dir = f.paths.defaultPackRepo;
  pack(dir);
  gitInit(dir);
  write(path.join(dir, ".gitignore"), "*.aux\n");
  gitCommitAll(dir, "Stable fixture");
  gitTag(dir, "v1.0.0", "Stable fixture");
  f.config.publish.autoGitCommitTag = true;
  f.config.targets.enabled = ["codex"]; // Intentionally absent, not a blocked target.
  return dir;
}

const releasePolicy = { autoGitCommitTag: true, autoGitPush: false, branch: "main" };
const mockUpdate = () => JSON.stringify(proposal([{ ...rule(), actionText: "?????????" }]));
const updateOptions = { mode: "daily", date: DATE, force: true, skipCollect: true, mockHandler: mockUpdate } as const;

function installGitHook(dir: string, name: string, body: string): string {
  const file = write(path.join(dir, "hooks", name), "#!/bin/sh\n" + body + "\n");
  fs.chmodSync(file, 0o755);
  return file;
}

test("pull, evolution and rollback use the configured remote and retry a rejected rollback push", async (t) => {
  const f = fixture(t);
  const source = initReleaseFixture(t, f);
  const remote = path.join(f.root, "configured.git");
  const decoy = path.join(f.root, "decoy.git");
  for (const dest of [remote, decoy]) runGit(["init", "--bare", "-b", "main", dest], { cwd: f.root });
  gitPush(source, "main", "v1.0.0", remote);
  const local = path.join(f.root, "subscriber");
  f.config.pack.localRepo = local;
  f.config.pack.remoteUrl = path.relative(process.cwd(), remote);
  f.config.publish.autoGitPush = true;
  assert.equal(syncNow(f.config, f.paths).pulled, true);
  runGit(["remote", "set-url", "origin", decoy], { cwd: local });
  assert.equal((await runEvolve(f.config, f.paths, updateOptions)).action, "published");
  const remoteHead = () => runGit(["rev-parse", "refs/heads/main"], { cwd: remote });
  assert.equal(gitHeadHash(local), remoteHead());
  assert.deepEqual(runGit(["tag", "--list"], { cwd: decoy }), "");
  const reject = installGitHook(remote, "pre-receive", "exit 1");
  json(f.paths.configFile, f.config);
  const cliRollback = () => spawnSync(process.execPath, [path.resolve("dist/cli.js"), "--evolver-home", f.paths.evolverHome,
    "rollback", "--to", "v1.0.0", "--reason", "Fixture rollback"], {
    encoding: "utf8", env: { ...process.env, AGENT_EVOLVER_TEST_HOME: f.paths.homeDir },
  });
  const failed = cliRollback();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /pre-receive hook declined/);
  const committedRollback = gitHeadHash(local);
  assert.equal(readManifest(local).packVersion, "1.0.2");
  assert.notEqual(committedRollback, remoteHead());
  fs.unlinkSync(reject);
  const retried = cliRollback();
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(JSON.parse(retried.stdout).rollback.newVersion, "1.0.2");
  assert.equal(remoteHead(), committedRollback);
  assert.equal(runGit(["tag", "--list"], { cwd: remote }), "v1.0.0\nv1.0.1\nv1.0.2");
  f.config.pack.remoteUrl = "configured";
  runGit(["remote", "add", "configured", remote], { cwd: local });
  assert.equal(syncNow(f.config, f.paths).pulled, true);
  assert.equal(gitPush(local, "main", "v1.0.2", "configured"), true);
});

test("local release restores HEAD, index, files and tags after mirror, pre-commit or tag failure", (t) => {
  const f = fixture(t);
  const live = initReleaseFixture(t, f);
  const staging = path.join(f.root, "staging");
  pack(staging, "1.0.1");
  write(path.join(staging, ".gitignore"), "*.aux\n");
  write(path.join(staging, "nested", "pack.aux"), "owned ignored pack content");
  write(path.join(staging, "zz.txt"), "last staged file");
  const original = gitHeadHash(live);
  const index = path.join(live, ".git", "index");
  const originalIndex = fs.readFileSync(index);
  const manifestFile = path.join(live, "manifest.json");
  const originalManifest = read(manifestFile);
  const publish = () => publishStagedPack(live, staging, releasePolicy);
  const assertRestored = () => {
    assert.equal(gitHeadHash(live), original);
    assert.deepEqual(fs.readFileSync(index), originalIndex);
    assert.equal(read(manifestFile), originalManifest);
    assert.equal(fs.existsSync(path.join(live, "nested")), false);
    assert.equal(fs.existsSync(path.join(live, "zz.txt")), false);
    assert.equal(gitTagExists(live, "v1.0.1"), false);
  };
  const rename = fs.renameSync;
  const injection = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === path.join(live, "zz.txt")) throw new Error("fixture mirror write failed");
    return rename(from, to);
  });
  try { assert.throws(publish, /fixture mirror write failed/); }
  finally { injection.mock.restore(); }
  assertRestored();
  const preCommit = installGitHook(path.join(live, ".git"), "pre-commit", "echo fixture-commit-rejected >&2\nexit 1");
  assert.throws(publish, /fixture-commit-rejected/);
  assertRestored();
  fs.unlinkSync(preCommit);
  const refHook = installGitHook(path.join(live, ".git"), "reference-transaction",
    'if [ "$1" = prepared ] && grep -q "refs/tags/v1.0.1$"; then echo fixture-tag-rejected >&2; exit 1; fi');
  assert.throws(publish, /fixture-tag-rejected/);
  assertRestored();
  fs.unlinkSync(refHook);
  assert.equal(publish().committed, true);
  assert.equal(runGit(["show", "v1.0.1:nested/pack.aux"], { cwd: live }), "owned ignored pack content");
  const releaseHead = gitHeadHash(live);
  const releaseIndex = fs.readFileSync(index);
  const ignored = write(path.join(live, "unrelated.aux"), "local ignored content");
  const rollbackHook = installGitHook(path.join(live, ".git"), "pre-commit", "echo fixture-rollback-rejected >&2\nexit 1");
  assert.throws(() => rollbackPack(live, { ...releasePolicy, toTag: "1.0.0", reason: "Fixture" }), /fixture-rollback-rejected/);
  assert.equal(gitHeadHash(live), releaseHead);
  assert.deepEqual(fs.readFileSync(index), releaseIndex);
  assert.equal(read(path.join(live, "nested", "pack.aux")), "owned ignored pack content");
  assert.equal(read(ignored), "local ignored content");
  assert.equal(gitTagExists(live, "v1.0.2"), false);
  fs.unlinkSync(rollbackHook);
});

test("evolution protects staged index changes even when live file bytes match HEAD", async (t) => {
  const f = fixture(t);
  const live = initReleaseFixture(t, f);
  const core = path.join(live, "CORE.md");
  const baseline = read(core);
  const head = gitHeadHash(live);
  const staged = baseline + "\nLocal staged note\n";
  write(core, staged);
  runGit(["add", "--", "CORE.md"], { cwd: live });
  write(core, baseline);
  const index = path.join(live, ".git", "index");
  const savedIndex = fs.readFileSync(index);
  await assert.rejects(runEvolve(f.config, f.paths, updateOptions), /dirty pack working tree or index/);
  assert.equal(gitHeadHash(live), head);
  assert.deepEqual(fs.readFileSync(index), savedIndex);
  assert.equal(read(core), baseline);
  assert.equal(runGit(["show", ":CORE.md"], { cwd: live }), staged.trim());
  assert.throws(() => rollbackPack(live, { toTag: "1.0.0", reason: "Fixture" }), /dirty pack working tree/);
});

test("owned paths in a direct publish leave unrelated staged and untracked files out of the tag", (t) => {
  const f = fixture(t);
  const live = initReleaseFixture(t, f);
  const manifest = readManifest(live);
  manifest.packVersion = "1.0.1";
  writeManifest(live, manifest);
  write(path.join(live, "owned.aux"), "release member");
  write(path.join(live, "staged.txt"), "user index");
  write(path.join(live, "untracked.txt"), "user file");
  runGit(["add", "--", "staged.txt"], { cwd: live });
  assert.equal(publishPackChanges(live, { ...releasePolicy, ownedPaths: ["manifest.json", "owned.aux"] }).committed, true);
  assert.equal(runGit(["show", "v1.0.1:owned.aux"], { cwd: live }), "release member");
  assert.equal(runGit(["diff", "--cached", "--name-only"], { cwd: live }), "staged.txt");
  assert.equal(runGit(["ls-tree", "--name-only", "v1.0.1", "staged.txt", "untracked.txt"], { cwd: live }), "");
  assert.equal(read(path.join(live, "untracked.txt")), "user file");
});

test("global review recovers after a tagged commit but before saving the published fingerprint", async (t) => {
  const f = fixture(t);
  const live = initReleaseFixture(t, f);
  const localIgnored = write(path.join(live, "local.aux"), "unrelated ignored");
  const stage = path.join(f.root, "staging");
  pack(stage, "1.0.1");
  write(path.join(stage, ".gitignore"), "*.aux\n");
  write(path.join(stage, "owned.aux"), "reviewed content");
  const review = publishReviewArtifact({ repoDir: live, stagedDir: stage, newVersion: "1.0.1",
    dateStr: DATE, reviewsDir: f.paths.reviewsDir, summary: "Fixture", proposal: proposal() });
  assert.equal(runGit(["show", review.reviewBranch + ":owned.aux"], { cwd: live }), "reviewed content");
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === review.reviewArtifactPath) throw new Error("fixture crash before recording fingerprint");
    return rename(from, to);
  });
  const apply = () => applyGlobalReview(f.config, f.paths, { reviewPath: review.reviewArtifactPath });
  try { await assert.rejects(apply(), /fixture crash/); }
  finally { fail.mock.restore(); }
  const head = gitHeadHash(live);
  assert.equal(gitTagExists(live, "v1.0.1"), true);
  assert.equal(JSON.parse(read(review.reviewArtifactPath)).publishedFingerprint, undefined);
  assert.equal(runGit(["show", "v1.0.1:owned.aux"], { cwd: live }), "reviewed content");
  assert.equal((await apply()).synced, true);
  assert.equal(gitHeadHash(live), head);
  assert.equal(read(localIgnored), "unrelated ignored");
  assert.ok(JSON.parse(read(review.reviewArtifactPath)).appliedAt);
});

test("blocked unmanaged skills are not recorded or counted as deployed and prevent review promotion", async (t) => {
  const f = fixture(t);
  const live = initReleaseFixture(t, f);
  const { paths, config } = f;
  config.targets.enabled = ["claude", "antigravity", "codex", "shared-agents", "dsh"];
  const blocked = [paths.claudeSkillsDir, path.join(paths.antigravityPluginDir, "skills"), paths.codexSkillsDir, paths.sharedAgentsSkillsDir];
  const unmanaged = blocked.map((dir) => write(path.join(dir, SKILL, "SKILL.md"), "untouched user skill"));
  const initialStats = unmanaged.map((file) => fs.statSync(file).ino);
  const first = syncNow(config, paths, { noPull: true, quiet: true });
  assert.deepEqual(first.syncedTargets, ["dsh"]);
  assert.deepEqual(first.incompleteTargets, ["claude", "antigravity", "codex", "shared-agents"]);
  assert.ok(first.skippedTargets.every((entry) => entry.reason.includes(SKILL)));
  assert.deepEqual(readJsonl<{ targets: string[] }>(paths.deploymentsFile).map((entry) => entry.targets), [["dsh"]]);
  assert.equal(syncNow(config, paths, { noPull: true, quiet: true }).skipped, false);
  assert.deepEqual(unmanaged.map(read), blocked.map(() => "untouched user skill"));
  assert.deepEqual(unmanaged.map((file) => fs.statSync(file).ino), initialStats);
  config.targets.enabled = ["shared-agents"];
  const manifest = pack(path.join(f.root, "review"), "1.0.1");
  const change = rule("P-VERF-02", "add");
  write(path.join(f.root, "review", "CORE.md"), read(path.join(f.root, "review", "CORE.md")) +
    read(path.join(live, "CORE.md")).slice(read(path.join(live, "CORE.md")).indexOf("###")).replace("P-VERF-01", change.id));
  manifest.principles.push(meta(change.id, "1.0.1"));
  writeManifest(path.join(f.root, "review"), manifest);
  saveCandidates(paths.candidatesFile, [{ mistakeClass: FIXTURE_CLASS, status: "ready", severity: "high",
    occurrences: 1, sessionIds: ["fixture-session"], firstSeen: DATE, lastSeen: DATE,
    proposedDomain: "verification", summary: "Fixture candidate" }]);
  const { reviewArtifactPath } = publishReviewArtifact({ repoDir: live, stagedDir: path.join(f.root, "review"), newVersion: "1.0.1",
    dateStr: DATE, reviewsDir: paths.reviewsDir, summary: "Fixture", proposal: proposal([change]) });
  const apply = () => applyGlobalReview(config, paths, { reviewPath: reviewArtifactPath });
  await assert.rejects(apply(), /Incomplete target sync: shared-agents/);
  assert.equal(JSON.parse(read(reviewArtifactPath)).appliedAt, undefined);
  assert.equal(loadCandidates(paths.candidatesFile)[0]?.status, "ready");
  assert.equal(readJsonl(paths.deploymentsFile).length, 1);
  fs.unlinkSync(unmanaged[3]!);
  fs.rmdirSync(path.dirname(unmanaged[3]!));
  const head = gitHeadHash(live);
  assert.equal((await apply()).synced, true);
  assert.equal(gitHeadHash(live), head);
  assert.equal(loadCandidates(paths.candidatesFile)[0]?.status, "promoted");
});

test("auto-publish compensates when an enabled skill target is blocked", async (t) => {
  const f = fixture(t);
  const live = initReleaseFixture(t, f);
  f.config.targets.enabled = ["shared-agents"];
  const custom = write(path.join(f.paths.sharedAgentsSkillsDir, SKILL, "SKILL.md"), "user skill fixture");
  const result = await runEvolve(f.config, f.paths, updateOptions);
  assert.equal(result.action, "rolled_back");
  assert.equal(result.newVersion, "1.0.2");
  assert.equal(result.rolledBackFromTag, "v1.0.0");
  assert.equal(gitTagExists(live, "v1.0.2"), true);
  assert.equal(read(custom), "user skill fixture");
  assert.match(read(result.retroPath), /Incomplete target sync/);
  assert.deepEqual(readManifest(live).revertedVersionRanges, [{ after: "1.0.0", before: "1.0.2" }]);
  assert.deepEqual(readJsonl(f.paths.deploymentsFile), []);
});

test("automatic regression rollback returns candidates while holding the global record-mistake lock", async (t) => {
  const f = fixture(t);
  const live = initReleaseFixture(t, f);
  const { paths, config } = f;
  const offender = meta("P-VERF-01", "1.0.0", "1.0.1");
  pack(live, "1.0.1", offender);
  gitCommitAll(live, "Fixture regression");
  gitTag(live, "v1.0.1", "Fixture regression");
  config.rollback.immediateMinSessions = 2;
  appendJsonl(paths.deploymentsFile, { host: os.hostname(), version: "1.0.1",
    deployedAt: DATE + "T00:00:00.000Z", targets: ["claude"] });
  for (const id of ["rollback-a", "rollback-b"]) {
    appendJsonl(path.join(paths.incidentsDir, DATE + ".jsonl"), {
      id, arcId: id, date: DATE, createdAt: TIME, occurredAt: TIME, sessionIds: [id], sources: ["claude"],
      effectiveVersion: "1.0.1", severity: "high", signalType: "USER_CORRECTION",
      suspectedOverridePrincipleId: offender.id, contextExcerpt: "Fixture issue", summary: "Fixture correction",
    });
  }
  const rename = fs.renameSync;
  let candidateWrites = 0;
  const check = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === paths.candidatesFile) {
      assert.equal(JSON.parse(read(paths.lockFile)).pid, process.pid);
      candidateWrites++;
    }
    return rename(from, to);
  });
  try {
    const result = await runEvolve(config, paths, { ...updateOptions, mockHandler: () => assert.fail("rollback must take precedence") });
    assert.equal(result.action, "rolled_back");
    assert.equal(candidateWrites, 1);
    assert.equal(loadCandidates(paths.candidatesFile)[0]?.status, "observing");
  } finally { check.mock.restore(); }
});

test("stale reap file and legacy directory do not permanently block either lock API", async (t) => {
  const { paths } = fixture(t);
  const options = { staleMs: 10, timeoutMs: 100, pollMs: 1 };
  const guard = paths.lockFile + ".reap";
  // An exited subprocess provides a real, known-dead PID.
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(child.status, 0);
  const stale = { pid: child.pid, createdAt: Date.now(), token: "fixture-dead" };
  json(paths.lockFile, stale);
  json(guard, stale);
  assert.equal(withFileLockSync(paths.lockFile, () => 1, options), 1);
  json(paths.lockFile, stale);
  fs.mkdirSync(guard);
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(guard, old, old);
  assert.equal(await withFileLock(paths.lockFile, () => 2, options), 2);
  json(paths.lockFile, stale);
  json(guard, { pid: process.pid, createdAt: old.getTime(), token: "fixture-aged" });
  assert.equal(withFileLockSync(paths.lockFile, () => 3, options), 3);
  assert.equal(fs.existsSync(guard), false);
  assert.equal(fs.existsSync(paths.lockFile), false);
});

test("previously collected missing inputs and zero-byte OpenCode DB are incomplete evidence", async (t) => {
  const f = fixture(t);
  f.config.sources.enabled = ["claude", "antigravity", "dsh", "codex", "opencode"];
  assert.deepEqual((await collectSessionsAndIncidents(f.config, f.paths, { dryRun: true })).failedSources, []);
  const watermark = { mtimeMs: 1, size: 1 };
  json(f.paths.watermarksFile, { schemaVersion: 1, entries: Object.fromEntries(
    ["claude:", "antigravity-full:", "dsh:", "codex:"].map((prefix) => [prefix + "fixture", watermark])) });
  write(f.paths.opencodeDb, "");
  for (const options of [{ dryRun: true }, {}, { ignoreWatermarks: true }]) {
    const result = await collectSessionsAndIncidents(f.config, f.paths, options);
    assert.deepEqual(result.failedSources.map(({ source }) => source), f.config.sources.enabled);
    assert.match(result.failedSources.at(-1)?.error ?? "", /OpenCode database is empty \(0 bytes\)/);
  }
});

test("eval excludes reverted evidence and rollback targets only after activating the rollback", (t) => {
  const { config } = fixture(t);
  config.rollback.immediateMinSessions = 2;
  config.rollback.windowMinSessions = 2;
  config.rollback.windowMinDays = 0;
  const item = meta("P-VERF-01", "1.0.0");
  const ranges = [{ after: "1.0.0", before: "1.1.1" }];
  const score = (activeVersion: string, exposure: string, principle = item) => {
    const incidents: RedactedIncident[] = ["a", "b"].map((id) => ({ id, date: DATE, createdAt: TIME,
      occurredAt: TIME, arcId: id, sessionIds: [id], sources: ["claude"], effectiveVersion: exposure,
      signalType: "USER_CORRECTION", severity: "high", summary: "Fixture correction", contextExcerpt: "Fixture",
      suspectedOverridePrincipleId: item.id, inferredMistakeClass: FIXTURE_CLASS }));
    return computeVersionScorecardCore({
      config, date: DATE, now: new Date(TIME), refNowMs: Date.parse(TIME),
      manifest: { updatedAt: TIME, principles: [principle], revertedVersionRanges: ranges },
      activeVersion, deployedTargets: [], deployments: [], incidents,
      sessionVersions: new Map(incidents.map(({ id }) => [id, exposure])), scannedSessions: [],
      listRollbackVersions: () => ["v0.9.0", "v1.0.0", "v1.1.0", "v1.1.1"],
    });
  };
  assert.equal(score("1.1.0", "1.1.0").rollbackDecision.shouldRollback, true);
  assert.equal(score("1.1.1", "1.1.0").rollbackDecision.shouldRollback, false);
  assert.equal(score("1.1.1", "1.0.0").rollbackDecision.shouldRollback, true);
  assert.equal(score("1.1.1", "1.1.1").rollbackDecision.shouldRollback, true);
  assert.equal(score("1.1.1", "1.1.1", meta(item.id, "1.1.1")).rollbackDecision.targetVersion, "v1.0.0");
});

test("project rollback unions abandoned version ranges and clears its private journal", (t) => {
  const f = fixture(t);
  const { project, priv, repo } = addProject(f);
  const stage = path.join(f.root, "staged-project");
  const base = stageCurrentProjectPack(project, stage);
  const old = { after: "0.0.1", before: "0.0.4" };
  const other = { after: "0.0.5", before: "0.0.7" };
  writeProjectManifest(path.join(stage, "manifest.json"), { ...base, packVersion: "1.0.0", revertedVersionRanges: [old] });
  syncProjectArtifacts(project, priv, stage);
  writeProjectManifest(path.join(stage, "manifest.json"), { ...base, packVersion: "1.1.0", revertedVersionRanges: [old, other] });
  syncProjectArtifacts(project, priv, stage);
  const rollback = rollbackProjectFromSnapshot(project, priv, { toVersion: "1.0.0" });
  assert.equal(rollback.newVersion, "1.1.1");
  assert.deepEqual(readProjectManifest(repo.manifestFile).revertedVersionRanges, [old, other, { after: "1.0.0", before: "1.1.1" }]);
  assert.equal(fs.existsSync(path.join(priv.rootDir, "pending-sync-journal")), false);
  const global = pack(path.join(f.root, "global"));
  writeManifest(path.join(f.root, "global"), { ...global, revertedVersionRanges: [{ after: "1.1.0", before: "1.0.0" }] });
  assert.ok(lintPack(path.join(f.root, "global")).issues.some((issue) => issue.code === "INVALID_REVERTED_VERSION_RANGES"));
});

test("config loading drops unknown legacy keys but updates only permit declared fields", (t) => {
  const { root, paths, config } = fixture(t);
  const repo = path.join(root, "custom pack");
  json(paths.configFile, { ...config, legacyRoot: true, pack: { ...config.pack, localRepo: repo, oldKey: 1 },
    runner: { ...config.runner, primary: { ...config.runner.primary, oldRunnerField: true } } });
  const loaded = loadConfig(paths);
  assert.equal(loaded.pack.localRepo, repo);
  assert.ok(!Object.hasOwn(loaded, "legacyRoot"));
  assert.ok(!Object.hasOwn(loaded.pack, "oldKey"));
  assert.ok(!Object.hasOwn(loaded.runner.primary, "oldRunnerField"));
  assert.equal(applyConfigPatch(config, JSON.stringify({ pack: { localRepo: repo } })).pack.localRepo, repo);
  assert.equal(setConfigByDotPath(config, "pack.localRepo", repo).pack.localRepo, repo);
  for (const invalid of [{ legacyRoot: true }, { pack: { oldKey: 1 } }, { runner: { primary: { oldRunnerField: true } } }]) {
    assert.throws(() => applyConfigPatch(config, JSON.stringify(invalid)), /Unknown or disallowed/);
  }
  assert.throws(() => setConfigByDotPath(config, "pack.oldKey", "1"), /Unknown or disallowed/);
  json(paths.configFile, { ...config, pack: { ...config.pack, syncTtlHours: "wrong" } });
  assert.throws(() => loadConfig(paths), /Invalid pack.syncTtlHours/);
});

test("project status lists readable reviews individually and accepts legacy changes without title", (t) => {
  const f = fixture(t);
  const { project, config, priv } = addProject(f);
  const bundle = path.join(priv.reviewsDir, "fixture-bundle");
  fs.mkdirSync(bundle, { recursive: true });
  const common = { projectId: project.id, newVersion: "1.2.0", reviewBundleDir: bundle };
  write(path.join(priv.reviewsDir, "bad-json.json"), "{");
  json(path.join(priv.reviewsDir, "bad-shape.json"), { ...common, reviewBundleDir: 17, createdAt: 42 });
  const legacy = json(path.join(priv.reviewsDir, "legacy.json"), { ...common,
    proposal: { principleChanges: [null, { id: "PP-VERF-01", action: "promote" }] } });
  const current = json(path.join(priv.reviewsDir, "current.json"), { ...common, createdAt: TIME, contentSha256: "a".repeat(64),
    proposal: { principleChanges: [{ id: "PP-VERF-02", action: "add", title: "Fixture" }] } });
  const result = getProjectStatus(config, f.paths, project.id);
  assert.equal(result.pendingReviewsCount, 2);
  assert.deepEqual(result.pendingReviews.map((item) => item.reviewArtifactPath), [current, legacy]);
  assert.deepEqual(result.pendingReviews[1]?.principles, [{ id: "PP-VERF-01", action: "promote" }]);
});

test("proposal validation rejects invalid hardening mechanisms and lint repair preserves operation order", () => {
  for (const value of ["null", "[]", '"text"', "0", "{broken"]) assert.equal(parseJsonObject(value), undefined);
  assert.deepEqual(parseJsonObject('{"key":"value"}'), { key: "value" });
  const change = rule();
  const original = proposal([change, rule("P-VERF-02")]);
  const suggestion = { title: "Automate a real check", targetMistakeClass: FIXTURE_CLASS, mechanism: "lint",
    description: "Verify a fixture result before publishing", relatedPrincipleId: change.id };
  assert.deepEqual(parseEvolutionProposal(JSON.stringify({ ...original, hardenSuggestions: [suggestion] })).hardenSuggestions, [suggestion]);
  for (const bad of [null, {}, { ...suggestion, mechanism: "prompt" }, { ...suggestion, description: " " },
    { ...suggestion, relatedPrincipleId: 12 }]) {
    assert.throws(() => parseEvolutionProposal(JSON.stringify({ ...original, hardenSuggestions: [bad] })), /hardenSuggestions/);
  }
  assert.throws(() => acceptLintRepair(original, { ...original, principleChanges: [...original.principleChanges].reverse() }),
    /principle order/);
  assert.equal(acceptLintRepair(original, { ...original,
    principleChanges: [{ ...change, selfCheck: "Check again" }, original.principleChanges[1]!] }).principleChanges[0]?.selfCheck, "Check again");
});

test("Codex BOM line parsing, active eval range exclusion, and default rollback skip of reverted versions", (t) => {
  const f = fixture(t);
  isolateGit(t, f.root);
  const rollout = write(path.join(f.root, "codex", "rollout.jsonl"),
    "\uFEFF" + JSON.stringify({ type: "session_meta", payload: { id: "bom-session", cwd: f.root } }) + "\n" +
    JSON.stringify({ type: "event_msg", timestamp: TIME, payload: { type: "user_message", message: "Verify fixture" } }) + "\n" +
    JSON.stringify({ type: "response_item", timestamp: TIME, payload: { type: "message", role: "assistant", content: "Checked." } }) + "\n");
  const sessions = collectCodexSessions(path.dirname(rollout), { schemaVersion: 1, entries: {} });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.sessionId, "bom-session");
  assert.equal(sessions[0]?.cwd, f.root);

  const activeRule: PrincipleMeta = { ...meta("P-VERF-01", "1.0.0", "1.0.0"), status: "active" };
  const ranges = [{ after: "1.0.0", before: "1.1.1" }];
  const revertedIncidents: RedactedIncident[] = ["a", "b", "c"].map((id) => ({
    id, date: DATE, createdAt: TIME, occurredAt: TIME, arcId: id, sessionIds: [id], sources: ["claude"],
    effectiveVersion: "1.1.0", signalType: "REPEAT_COMMAND_FAILURE", severity: "normal",
    summary: "Fixture failure", contextExcerpt: "Fixture failure", inferredMistakeClass: FIXTURE_CLASS,
  }));
  const scorecard = computeVersionScorecardCore({
    config: f.config, date: DATE, now: new Date(TIME), refNowMs: Date.parse(TIME),
    manifest: { updatedAt: TIME, principles: [activeRule], revertedVersionRanges: ranges },
    activeVersion: "1.1.1", deployedTargets: [], deployments: [], incidents: revertedIncidents,
    sessionVersions: new Map(revertedIncidents.map(({ id }) => [id, "1.1.0"])), scannedSessions: [],
    listRollbackVersions: () => ["v0.9.0", "v1.0.0", "v1.1.0", "v1.1.1"],
  });
  assert.equal(scorecard.verdicts[0]?.verdict, "keep");

  const globalRepo = path.join(f.root, "global-pack");
  pack(globalRepo, "1.0.0", activeRule);
  gitInit(globalRepo);
  gitCommitAll(globalRepo, "1.0.0");
  gitTag(globalRepo, "v1.0.0", "1.0.0");
  pack(globalRepo, "1.1.0", activeRule);
  gitCommitAll(globalRepo, "1.1.0");
  gitTag(globalRepo, "v1.1.0", "1.1.0");
  writeManifest(globalRepo, { ...readManifest(globalRepo), packVersion: "1.1.1", revertedVersionRanges: ranges });
  gitCommitAll(globalRepo, "1.1.1");
  gitTag(globalRepo, "v1.1.1", "1.1.1");
  const globalRb = rollbackPack(globalRepo, { autoGitCommitTag: true, autoGitPush: false, reason: "Next rollback" });
  assert.equal(globalRb.restoredFromTag, "v1.0.0");

  const { project, priv } = addProject(f);
  const stage = path.join(f.root, "proj-stage");
  const base = stageCurrentProjectPack(project, stage);
  for (const version of ["1.0.0", "1.1.0", "1.1.1"]) {
    writeProjectManifest(path.join(stage, "manifest.json"), {
      ...base, packVersion: version,
      ...(version === "1.1.1" ? { revertedVersionRanges: ranges } : {}),
    });
    syncProjectArtifacts(project, priv, stage);
  }
  const projRb = rollbackProjectFromSnapshot(project, priv, { reason: "Next project rollback" });
  assert.equal(projRb.restoredFromVersion, "1.0.0");
});
