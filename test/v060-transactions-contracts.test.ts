import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { applyProjectReview, enableProject, getProjectStatus, rollbackProject } from "../dist/commands/project.js";
import { applyConfigPatch, createDefaultConfig, loadConfig, saveConfig, setConfigByDotPath } from "../dist/config.js";
import { loadCandidates, saveCandidates } from "../dist/evolve/candidates.js";
import { inspectGlobalPack } from "../dist/evolve/evolver.js";
import { readManifest, writeManifest } from "../dist/pack/manifest.js";
import { applyProjectChangesToStaging, lintProjectPack, readProjectManifest, saveProjectReviewArtifact, stageCurrentProjectPack } from "../dist/pack/project-pack.js";
import { listGlobalReviews, publishPackChanges, publishReviewArtifact, rollbackPack } from "../dist/pack/publish.js";
import { fingerprintPackTree } from "../dist/pack/review-content.js";
import { resolvePaths, resolveProjectPrivatePaths, resolveProjectRepoPaths } from "../dist/paths.js";
import { installAntigravityHooks, installClaudeHook, removeAntigravityHooks, removeClaudeHook } from "../dist/sync/hooks.js";
import { installScheduler } from "../dist/sync/scheduler.js";
import { syncTargets } from "../dist/sync/targets.js";
import type { EvolutionProposal, PackManifest, ProposedPrincipleChange } from "../dist/types.js";
import { gitCommitAll, gitHeadHash, gitInit, gitTag, runGit } from "../dist/utils/git.js";

const NOW = "2026-01-05T00:00:00.000Z";
const DATE = NOW.slice(0, 10);
const cli = path.resolve(import.meta.dirname, "../dist/cli.js");
const proposal: EvolutionProposal = {
  analysisSummary: "Verify the exact reviewed content.",
  bumpLevel: "patch", l0ToL3Findings: [], changelogBullets: [],
  principleChanges: [], skillUpdates: [],
  selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "Fixture" },
};
const skill = { name: "project-verify", description: "Verify the expected output in context.", appendSectionMarkdown: "## Check\n\nLook up the completed output." };
const change: ProposedPrincipleChange = {
  id: "PP-VERF-01", action: "add", title: "核对结果", domain: "verification", playbook: skill.name,
  targetMistakeClass: "wrong-result", trigger: "准备交付时", actionText: "比对约定输出", antiPattern: "凭印象检查", selfCheck: "是否核对过输出",
};

function write(file: string, data: string | Buffer): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

function data(file: string) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-v060-transactions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const paths = resolvePaths({ homeDir: home, evolverHome: path.join(home, "custom evolver") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.paseo.enabled = "off";
  config.sources.enabled = [];
  config.targets.enabled = [];
  config.targets.syncHooks = false;
  config.publish.autoGitCommitTag = false;
  config.publish.autoGitPush = false;
  saveConfig(paths, config);
  const call = (...args: string[]) => spawnSync(process.execPath, [cli, "--evolver-home", paths.evolverHome, ...args], {
    cwd: root, encoding: "utf8", env: {
      ...process.env, AGENT_EVOLVER_TEST_HOME: home,
      AGENT_EVOLVER_HOME: path.join(root, "unused environment home"),
      GIT_CONFIG_GLOBAL: path.join(root, "isolated-git-config"), GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  return { root, home, paths, config, call };
}

function pack(root: string, version = "1.0.0"): string {
  write(path.join(root, "CORE.md"), [
    "# Core methodology", "", "### P-VERF-01 核对结果",
    "- **触发**：准备交付时", "- **动作**：比对约定输出",
    "- **反模式**：凭印象检查", "- **自检**：是否核对过输出", "",
  ].join("\n"));
  write(path.join(root, "CHANGELOG.md"), "# Changelog\n");
  const manifest: PackManifest = {
    schemaVersion: 1, packVersion: version, updatedAt: NOW,
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
    principles: [{ id: "P-VERF-01", title: "核对结果", status: "active", domain: "verification",
      introducedIn: "1.0.0", lastTouchedIn: "1.0.0", targetMistakeClass: "wrong-result", playbook: "" }],
    skills: [], changelogSummary: "Verification fixture",
  };
  writeManifest(root, manifest);
  return root;
}

test("Antigravity swaps preserve corrupt JSON bytes and unrelated hook groups with hooks off", (t) => {
  const f = fixture(t);
  f.config.targets.enabled = ["antigravity"];
  const live = f.paths.antigravityPluginDir;
  const packDir = pack(f.paths.defaultPackRepo);
  const file = path.join(live, "hooks.json");
  const script = path.join(live, "session-start-sync.mjs");
  const corrupt = Buffer.from(" {\r\n\tbroken");
  write(file, corrupt);
  for (const syncHooks of [true, false]) {
    f.config.targets.syncHooks = syncHooks;
    write(script, "Old script");
    const result = syncTargets(packDir, f.config, f.paths, { cliEntryPath: cli });
    assert.match(result.warnings.join(" "), /Antigravity.*hooks.json/);
    assert.deepEqual(fs.readFileSync(file), corrupt);
    assert.equal(fs.existsSync(script), false);
  }
  const user = { type: "command", command: "echo keep-agent-evolver-session-sync-mention" };
  write(file, JSON.stringify({ user: { SessionStart: [user] } }));
  f.config.targets.syncHooks = true;
  syncTargets(packDir, f.config, f.paths, { cliEntryPath: cli });
  const mixed = data(file);
  mixed["agent-evolver-sync"].SessionStart.push(user);
  write(file, JSON.stringify(mixed));
  f.config.targets.syncHooks = false;
  syncTargets(packDir, f.config, f.paths, { cliEntryPath: cli });
  assert.deepEqual(data(file), { user: { SessionStart: [user] }, "agent-evolver-sync": { SessionStart: [user] } });
  const untouched = Buffer.from('  {"user" : {"SessionStart":[]}} \r\n');
  write(file, untouched);
  syncTargets(packDir, f.config, f.paths, { cliEntryPath: cli });
  assert.deepEqual(fs.readFileSync(file), untouched);
  write(file, corrupt);
  assert.throws(() => removeAntigravityHooks(live), /Refusing to modify/);
  assert.deepEqual(fs.readFileSync(file), corrupt);
});

test("POSIX hook arguments quote dollar and apostrophe literally, and Claude only removes its own executable", (t) => {
  const f = fixture(t);
  const settings = path.join(f.home, "settings.json");
  const user = { type: "command", command: 'node "/scripts/user-agent-evolver-session-sync-audit.mjs"' };
  write(settings, JSON.stringify({ hooks: { SessionStart: [{ matcher: "", hooks: [user] }] } }));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const script = path.join(f.root, "cash$ROOT's", "agent-evolver-session-sync.mjs");
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    installClaudeHook(settings, { cliEntryPath: cli, evolverHome: f.paths.evolverHome, hookScriptPath: script });
    const command = data(settings).hooks.SessionStart[1].hooks[0].command;
    assert.ok(command.endsWith("'" + script.replaceAll("'", "'\\''") + "'"));
    if (platform.value !== "win32") {
      const actual = spawnSync("sh", ["-c", "set -- " + command + '; printf "%s" "$2"'], { encoding: "utf8" });
      assert.equal(actual.stdout, script);
    }
    assert.equal(removeClaudeHook(settings), true);
    assert.deepEqual(data(settings).hooks.SessionStart[0].hooks, [user]);
    const ag = path.join(f.home, "plugin$ROOT's");
    installAntigravityHooks({ pluginDir: ag, cliEntryPath: cli, homeDir: f.home, evolverHome: f.paths.evolverHome,
      syncStateFile: f.paths.syncStateFile, ttlHours: 1 });
    assert.match(data(path.join(ag, "hooks.json"))["agent-evolver-sync"].SessionStart[0].command, /'\\''/);
    assert.equal(removeAntigravityHooks(ag), true);
    assert.equal(fs.existsSync(path.join(ag, "hooks.json")), false);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("publish rejects branch mismatch and same-tag drift, and rollback restores paths outside skills", (t) => {
  const f = fixture(t);
  const repo = pack(f.paths.defaultPackRepo);
  const remote = path.join(f.root, "bare");
  fs.mkdirSync(remote);
  runGit(["init", "--bare"], { cwd: remote });
  gitInit(repo, "releases");
  runGit(["config", "core.autocrlf", "false"], { cwd: repo });
  runGit(["remote", "add", "origin", remote], { cwd: repo });
  const policy = { autoGitCommitTag: true, autoGitPush: true, branch: "releases" };
  const original = write(path.join(repo, "docs", "original.bin"), Buffer.from([0, 255, 5]));
  assert.throws(() => publishPackChanges(repo, { ...policy, branch: "wrong" }), /Checked-out branch/);
  assert.equal(gitHeadHash(repo), null);
  gitCommitAll(repo, "Fixture baseline");
  gitTag(repo, "unrelated", "Unrelated annotated fixture tag");
  runGit(["config", "push.followTags", "true"], { cwd: repo });
  assert.equal(publishPackChanges(repo, policy).pushed, true);
  assert.deepEqual(runGit(["tag", "--list"], { cwd: remote }).split("\n"), ["v1.0.0"]);
  assert.equal(publishPackChanges(repo, policy).committed, false);
  const stale = write(path.join(repo, "docs", "obsolete.txt"), "Not in the tag");
  assert.throws(() => publishPackChanges(repo, policy), /Refusing idempotent publish/);
  const localEdit = Buffer.from([9, 8, 7]);
  fs.writeFileSync(original, localEdit);
  const before = gitHeadHash(repo);
  assert.throws(() => rollbackPack(repo, { reason: "Fixture", toTag: "v1.0.0", ...policy }), /dirty/);
  assert.equal(gitHeadHash(repo), before);
  assert.deepEqual(fs.readFileSync(original), localEdit);
  assert.equal(fs.readFileSync(stale, "utf8"), "Not in the tag");
  fs.unlinkSync(original);
  write(path.join(repo, "extra", "nested", "later"), "later");
  writeManifest(repo, { ...readManifest(repo), packVersion: "1.0.1" });
  publishPackChanges(repo, policy);
  const config = { ...f.config, publish: { ...f.config.publish, autoGitCommitTag: true, autoGitPush: true },
    pack: { ...f.config.pack, branch: "releases" } };
  saveConfig(f.paths, config);
  const rolledBack = f.call("rollback", "--to", "v1.0.0", "--reason", "- restore fixture");
  assert.equal(rolledBack.status, 0, rolledBack.stderr);
  assert.equal(JSON.parse(rolledBack.stdout).rollback.newTag, "v1.0.2");
  assert.deepEqual(fs.readFileSync(original), Buffer.from([0, 255, 5]));
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(path.join(repo, "extra")), false);
  assert.deepEqual(runGit(["tag", "--list"], { cwd: remote }).split("\n"), ["v1.0.0", "v1.0.1", "v1.0.2"]);
});

test("global reviews retain both same-day payloads, expose binding, and reject digest, bundle and base drift", (t) => {
  const f = fixture(t);
  const base = pack(f.paths.defaultPackRepo);
  const staged = pack(path.join(f.root, "stage"), "1.0.1");
  const notes = write(path.join(staged, "notes.txt"), "Reviewed text one.");
  const publish = () => publishReviewArtifact({
    repoDir: base, stagedDir: staged, reviewsDir: f.paths.reviewsDir, newVersion: "1.0.1", dateStr: DATE,
    summary: proposal.analysisSummary, proposal,
  });
  const first = publish();
  const firstBytes = fs.readFileSync(first.reviewArtifactPath);
  write(notes, "Reviewed text two.");
  const second = publish();
  const record = data(second.reviewArtifactPath);
  assert.notEqual(second.reviewArtifactPath, first.reviewArtifactPath);
  assert.ok(second.reviewArtifactPath.includes(record.contentSha256.slice(0, 8)));
  assert.deepEqual(fs.readFileSync(first.reviewArtifactPath), firstBytes);
  assert.equal(fs.readFileSync(path.join(data(first.reviewArtifactPath).reviewBundleDir, "notes.txt"), "utf8"), "Reviewed text one.");
  assert.equal(record.contentSha256, fingerprintPackTree(staged));
  assert.equal(record.baseVersion, "1.0.0");
  assert.equal(record.baseFingerprint, fingerprintPackTree(base));
  assert.deepEqual(inspectGlobalPack(f.config, f.paths).pendingReviews, listGlobalReviews(f.paths));
  const apply = (digest: string) => f.call("review", "apply", "--review", second.reviewArtifactPath, "--digest", digest);
  assert.match(apply(data(first.reviewArtifactPath).contentSha256).stderr, /digest/);
  const bundleNotes = path.join(record.reviewBundleDir, "notes.txt");
  write(bundleNotes, "Changed after approval.");
  assert.match(apply(record.contentSha256).stderr, /content changed/);
  write(bundleNotes, "Reviewed text two.");
  const liveNotes = write(path.join(base, "live.txt"), "Live change.");
  assert.match(apply(record.contentSha256).stderr, /stale/);
  fs.unlinkSync(liveNotes);
  fs.mkdirSync(f.paths.runsLogFile, { recursive: true });
  const result = apply(record.contentSha256);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Failed to record run/);
  assert.equal(fs.readFileSync(path.join(base, "notes.txt"), "utf8"), "Reviewed text two.");
});

function projectFixture(t: TestContext) {
  const f = fixture(t);
  const root = path.join(f.root, "project");
  const repo = resolveProjectRepoPaths(root);
  write(repo.agentsMdFile, "# User-owned rules\n");
  const enabled = enableProject(f.config, f.paths, { dir: root, syncClaudeProjectRules: true });
  const project = enabled.project;
  return { ...f, config: enabled.config, project, repo, priv: resolveProjectPrivatePaths(f.paths, project.id) };
}

test("project enable leaves config bytes intact on corrupt manifest; status and doctor use the live layout", (t) => {
  const f = fixture(t);
  const root = path.join(f.root, "project");
  const paths = resolveProjectRepoPaths(root);
  const raw = fs.readFileSync(f.paths.configFile);
  write(paths.manifestFile, "{broken");
  assert.throws(() => enableProject(f.config, f.paths, { dir: root }), /Corrupt project manifest/);
  assert.deepEqual(fs.readFileSync(f.paths.configFile), raw);
  assert.equal(loadConfig(f.paths).projects?.defaultScope, "global");
  fs.unlinkSync(paths.manifestFile);
  const enabled = enableProject(f.config, f.paths, { dir: root, keepDefaultScope: true });
  assert.equal(loadConfig(f.paths).projects?.defaultScope, "global");
  assert.ok(fs.existsSync(path.join(enabled.snapshotDir, "manifest.json")));
  write(path.join(root, "manifest.json"), "{unrelated");
  assert.equal(getProjectStatus(enabled.config, f.paths, enabled.project.id).lint.ok, true);
  const doctor = f.call("doctor");
  const checks: Array<{name: string; status: string; detail: string}> = JSON.parse(doctor.stdout).checks;
  const projectCheck = checks.find((check) => check.name === "registered-projects");
  assert.ok(projectCheck, JSON.stringify(checks));
  assert.equal(projectCheck.status, "ok", projectCheck.detail);
});

test("project lint scans nested declared files for limits and leakage, rejecting escaping links", (t) => {
  const f = projectFixture(t);
  const stage = path.join(f.root, "stage");
  stageCurrentProjectPack(f.project, stage);
  applyProjectChangesToStaging(stage, [], [skill], "1.0.1");
  const nested = path.join(stage, "skills", skill.name, "references");
  write(path.join(nested, "deny.txt"), "fixture-prohibited-term");
  write(path.join(nested, "secret.txt"), "token=ghp_" + "0".repeat(36));
  write(path.join(nested, "large.bin"), Buffer.alloc(512 * 1024 + 1));
  const outside = write(path.join(f.root, "outside", "readme"), "not a pack file");
  fs.symlinkSync(path.dirname(outside), path.join(nested, "outside"), process.platform === "win32" ? "junction" : "dir");
  const lint = lintProjectPack(stage, { layout: "staged", extraDenylist: ["fixture-prohibited-term"] });
  assert.equal(lint.ok, false);
  assert.ok(lint.issues.some((issue) => issue.code === "LEAK_CUSTOM_DENYLIST" && issue.file.endsWith("deny.txt")));
  assert.ok(lint.issues.some((issue) => issue.file.endsWith("secret.txt")));
  assert.ok(lint.issues.some((issue) => issue.code === "SKILL_FILE_TOO_LARGE"));
  assert.ok(lint.issues.some((issue) => issue.code === "SKILL_SYMLINK_ESCAPE"));
});

test("project approval is content-bound, retries failed writes, syncs declared skills and promotes candidates", (t) => {
  const f = projectFixture(t);
  const stage = path.join(f.root, "stage");
  stageCurrentProjectPack(f.project, stage);
  const version = "1.0.1";
  applyProjectChangesToStaging(stage, [change], [skill], version);
  write(path.join(stage, "skills", "project-undeclared", "SKILL.md"), "Never copy this.");
  const publish = () => saveProjectReviewArtifact({
    project: f.project, privatePaths: f.priv, stagedDir: stage, newVersion: version,
    dateStr: DATE, summary: proposal.analysisSummary, proposal: { ...proposal, principleChanges: [change] },
  });
  const first = publish();
  const firstRecord = data(first.reviewArtifactPath);
  write(path.join(stage, "notes.txt"), "Alternative.");
  const second = publish();
  const record = data(second.reviewArtifactPath);
  assert.notEqual(first.reviewArtifactPath, second.reviewArtifactPath);
  assert.equal(data(first.reviewArtifactPath).contentSha256, firstRecord.contentSha256);
  assert.ok(getProjectStatus(f.config, f.paths, f.project.id).pendingReviews.some((review) =>
    review.contentSha256 === record.contentSha256 && review.baseVersion === record.baseVersion));
  const apply = (digest: string) => applyProjectReview(f.config, f.paths, {
    dirOrId: f.project.id, reviewPath: second.reviewArtifactPath, expectedDigest: digest,
  });
  assert.throws(() => apply(firstRecord.contentSha256), /digest/);
  const notes = path.join(second.reviewBundleDir, "notes.txt");
  write(notes, "Tampered.");
  assert.throws(() => apply(record.contentSha256), /content changed/);
  write(notes, "Alternative.");
  const manifestBytes = fs.readFileSync(f.repo.manifestFile);
  write(f.repo.manifestFile, Buffer.concat([manifestBytes, Buffer.from("\n")]));
  assert.throws(() => apply(record.contentSha256), /stale/);
  write(f.repo.manifestFile, manifestBytes);

  // Force a failure after writing AGENTS.md, the Claude rule and a declared skill.
  const agentsBytes = fs.readFileSync(f.repo.agentsMdFile);
  const backup = path.join(f.root, "saved snapshots");
  fs.renameSync(f.priv.snapshotsDir, backup);
  write(f.priv.snapshotsDir, "blocked");
  assert.throws(() => apply(record.contentSha256));
  assert.deepEqual(fs.readFileSync(f.repo.manifestFile), manifestBytes);
  assert.deepEqual(fs.readFileSync(f.repo.agentsMdFile), agentsBytes);
  assert.equal(fs.existsSync(f.repo.claudeProjectRulesFile), false);
  assert.equal(fs.existsSync(path.join(f.repo.projectSkillsDir, skill.name)), false);
  fs.unlinkSync(f.priv.snapshotsDir);
  fs.renameSync(backup, f.priv.snapshotsDir);
  saveCandidates(f.priv.candidatesFile, [{
    mistakeClass: change.targetMistakeClass, severity: "high", occurrences: 1, sessionIds: ["fixture"],
    firstSeen: DATE, lastSeen: DATE, status: "ready", proposedDomain: change.domain, summary: "Wrong result",
  }]);
  assert.equal(apply(record.contentSha256).version, version);
  assert.ok(fs.existsSync(path.join(f.repo.projectSkillsDir, skill.name, "SKILL.md")));
  assert.equal(fs.existsSync(path.join(f.repo.projectSkillsDir, "project-undeclared")), false);
  assert.equal(loadCandidates(f.priv.candidatesFile)[0]?.status, "promoted");
});

test("disabled project skill mirroring blocks apply and rollback edits and preserves existing manifest paths", (t) => {
  const f = projectFixture(t);
  const stage = path.join(f.root, "stage");
  stageCurrentProjectPack(f.project, stage);
  applyProjectChangesToStaging(stage, [], [skill], "1.0.1");
  const save = (project = f.project, version = "1.0.1") => saveProjectReviewArtifact({
    project, privatePaths: f.priv, stagedDir: stage, newVersion: version, dateStr: DATE, summary: "Skill fixture", proposal,
  });
  const first = save();
  const disableSkills = () => {
    f.project.syncSkills = false;
    saveConfig(f.paths, f.config);
  };
  disableSkills();
  const args = ["project", "apply", f.project.id, "--review", first.reviewArtifactPath];
  assert.match(f.call(...args, "--digest", "0".repeat(64)).stderr, /digest/);
  assert.match(f.call(...args).stderr, /require project Skill syncing/);
  f.project.syncSkills = true;
  applyProjectReview(f.config, f.paths, { dirOrId: f.project.id, reviewPath: first.reviewArtifactPath });
  disableSkills();
  assert.throws(() => rollbackProject(f.config, f.paths, { dirOrId: f.project.id }), /require project Skill syncing/);

  const current = readProjectManifest(f.repo.manifestFile);
  const alternate = path.join(f.project.rootPath, "custom-skills", skill.name);
  fs.mkdirSync(path.dirname(alternate), { recursive: true });
  fs.renameSync(path.join(f.repo.projectSkillsDir, skill.name), alternate);
  const rel = "custom-skills/" + skill.name + "/SKILL.md";
  current.skills[0]!.path = rel;
  write(f.repo.manifestFile, JSON.stringify(current));
  const fresh = path.join(f.root, "next");
  stageCurrentProjectPack(f.project, fresh);
  applyProjectChangesToStaging(fresh, [], [], "1.0.2");
  const next = saveProjectReviewArtifact({
    project: f.project, privatePaths: f.priv, stagedDir: fresh, newVersion: "1.0.2", dateStr: DATE, summary: "Metadata only", proposal,
  });
  const ok = f.call("project", "apply", f.project.id, "--review", next.reviewArtifactPath,
    "--digest", data(next.reviewArtifactPath).contentSha256);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readProjectManifest(f.repo.manifestFile).skills[0]?.path, rel);
  assert.equal(fs.existsSync(path.join(f.repo.projectSkillsDir, skill.name)), false);
});

test("typed CLI values and loaded config share one schema; an audit write failure is non-fatal", (t) => {
  const f = fixture(t);
  const loaded = setConfigByDotPath(f.config, "runner.fallback", '{"adapter":"mock","model":"m","timeoutSeconds":5}');
  assert.equal(setConfigByDotPath(loaded, "runner.fallback", "null").runner.fallback, null);
  assert.equal(setConfigByDotPath({ ...loaded, runner: { ...loaded.runner, reviewer: loaded.runner.fallback } }, "runner.reviewer", "null").runner.reviewer, null);
  assert.equal(setConfigByDotPath(f.config, "pack.remoteUrl", "null").pack.remoteUrl, null);
  assert.throws(() => setConfigByDotPath(f.config, "sources.enabled", "claude,unknown"), /sources.enabled/);
  assert.throws(() => setConfigByDotPath(f.config, "targets.enabled", "unknown"), /targets.enabled/);
  assert.throws(() => setConfigByDotPath(f.config, "runner.primary.timeoutSeconds", "false"), /timeoutSeconds/);
  assert.throws(() => setConfigByDotPath(f.config, "targets.unknown", "false"), /targets.unknown/);
  assert.deepEqual(setConfigByDotPath(f.config, "targets.enabled", "claude,codex"),
    applyConfigPatch(f.config, '{"targets":{"enabled":["claude","codex"]}}'));
  write(f.paths.configFile, '{"runner":{"primary":{"model":"fixture"}},"schedule":{"timezone":"UTC"}}');
  assert.equal(loadConfig(f.paths).runner.primary.timeoutSeconds, 600);
  write(f.paths.configFile, '{"sources":{"arcStitching":{"enabled":"true"}}}');
  assert.throws(() => loadConfig(f.paths), /sources.arcStitching.enabled/);
  saveConfig(f.paths, f.config);
  assert.equal(f.call("evolve", "--scope", "--dry-run").status, 1);
  for (const args of [
    ["record-mistake", "--summary", "- bullet item", "--context", "- step 1", "--scope", "global"],
    ["record-mistake", "--summary=0", "--context=false", "--scope", "global"],
  ]) assert.equal(f.call(...args).status, 0);
  const incidents = fs.readdirSync(f.paths.incidentsDir).flatMap((file) =>
    fs.readFileSync(path.join(f.paths.incidentsDir, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
  assert.ok(incidents.some((incident) => incident.summary === "- bullet item" && incident.contextExcerpt === "- step 1"));
  assert.ok(incidents.some((incident) => incident.summary === "0" && incident.contextExcerpt === "false"));
  assert.match(f.call("config", "--patch", "-invalid").stderr, /expected valid JSON/);
  assert.match(f.call("config", "--set", "-invalid").stderr, /--set/);

  fs.mkdirSync(f.paths.runsLogFile, { recursive: true });
  const project = path.join(f.root, "project");
  fs.mkdirSync(project);
  const enabled = f.call("project", "enable", project, "--name", "- fixture", "--keep-default-scope");
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stderr, /Failed to record run/);
  assert.equal(loadConfig(f.paths).projects?.registered[0]?.name, "- fixture");
  assert.equal(fs.existsSync(path.join(f.root, "unused environment home")), false);
});

test("Windows task re-install restores the original XML and removes only newly registered tasks", (t) => {
  const f = fixture(t);
  const command: string[][] = [];
  const original = '<Task><Actions><Exec><Command>previous.exe</Command></Exec></Actions></Task>';
  let restored = "";
  const r = installScheduler(f.config, f.paths, {
    backend: "windows-task", platform: "win32", cliEntryPath: cli,
    schtasksExec(args) {
      command.push(args);
      const [action, , task] = args;
      if (action === "/Query") {
        if (task?.endsWith("\\Sync") && args.includes("/XML")) return original;
        throw new Error("Task not found");
      }
      if (args.includes("/XML")) restored = fs.readFileSync(args[args.indexOf("/XML") + 1]!, "utf16le");
      else if (action === "/Create" && task?.endsWith("Weekly")) throw new Error("Injected failure");
      return "";
    },
  });
  assert.equal(r.backend, "none");
  assert.ok(restored.includes(original));
  const creates = command.filter((args) => args[0] === "/Create" && args.includes("/TR"));
  assert.equal(creates.length, 3);
  assert.ok(creates.every((args) => args[args.indexOf("/TR") + 1]?.endsWith(' --evolver-home "' + f.paths.evolverHome + '"')));
  const deletes = command.filter((args) => args[0] === "/Delete").map((args) => args[2]);
  assert.match(creates[0]![2]!, /^\\AgentEvolver-[0-9a-f]{12}\\Sync$/);
  assert.deepEqual(deletes, [creates[1]![2]]);
  assert.equal(creates[1]![2], creates[0]![2]!.replace(/\\Sync$/, "\\EvolveDaily"));
  assert.ok(command.findIndex((args) => args[0] === "/Create") > command.findLastIndex((args) => args[0] === "/Query"));
});

test("systemd and launchd re-install failure restores prior definitions and exact prior state", (t) => {
  const f = fixture(t);
  const linux = path.join(f.root, "systemd");
  const syncTimer = "agent-evolver-sync.timer";
  const dailyTimer = "agent-evolver-daily.timer";
  const weeklyTimer = "agent-evolver-weekly.timer";
  const oldTimer = write(path.join(linux, syncTimer), "[Timer]\nOriginal=true\n");
  const oldService = write(path.join(linux, "agent-evolver-sync.service"), "[Service]\nOriginal=true\n");
  const oldDailyTimer = write(path.join(linux, dailyTimer), "[Timer]\nOriginal=daily\n");
  const states = new Map([[syncTimer, "disabled"], [dailyTimer, "enabled-runtime"]]);
  const active = new Set([syncTimer]); // Disabled and running are independent.
  const calls: string[][] = [];
  const systemd = installScheduler(f.config, f.paths, {
    backend: "systemd", platform: "linux", cliEntryPath: cli, systemdUserDir: linux,
    systemctlExec(args) {
      calls.push(args);
      const timer = args.at(-1)!;
      switch (args[0]) {
        case "is-enabled": return states.get(timer) ?? "not-found";
        case "is-active": return active.has(timer) ? "active" : "inactive";
        case "enable":
          states.set(timer, args.includes("--runtime") ? "enabled-runtime" : "enabled");
          if (args.includes("--now")) active.add(timer);
          if (timer === weeklyTimer) throw new Error("Injected partial activation failure");
          break;
        case "disable": states.set(timer, "disabled"); break;
        case "start": active.add(timer); break;
        case "stop": active.delete(timer); break;
      }
      return "";
    },
  });
  assert.equal(systemd.backend, "none");
  assert.deepEqual(fs.readdirSync(linux).sort(), [oldService, oldTimer, oldDailyTimer].map((file) => path.basename(file)).sort());
  assert.match(fs.readFileSync(oldService, "utf8"), /Original=true/);
  assert.match(fs.readFileSync(oldTimer, "utf8"), /Original=true/);
  assert.match(fs.readFileSync(oldDailyTimer, "utf8"), /Original=daily/);
  assert.equal(states.get(syncTimer), "disabled");
  assert.equal(states.get(dailyTimer), "enabled-runtime");
  assert.notEqual(states.get(weeklyTimer), "enabled");
  assert.deepEqual([...active], [syncTimer]);
  assert.equal(calls.filter((args) => args[0] === "daemon-reload").length, 2);
  assert.ok(calls.findIndex((args) => args[0] === "enable") > calls.findIndex((args) => args[0] === "is-active"));

  const mac = path.join(f.root, "LaunchAgents");
  const syncLabel = "com.agent-evolver.sync";
  const dailyLabel = "com.agent-evolver.evolve-daily";
  const weeklyLabel = "com.agent-evolver.evolve-weekly";
  const original = write(path.join(mac, syncLabel + ".plist"), "<plist>Previous unloaded configuration</plist>");
  const loadedPlist = write(path.join(mac, dailyLabel + ".plist"), "<plist>Previous loaded configuration</plist>");
  const loaded = new Set([dailyLabel]);
  const disabled = new Set([syncLabel]);
  const loads: string[] = [];
  const launchd = installScheduler(f.config, f.paths, {
    backend: "launchd", platform: "darwin", cliEntryPath: cli, launchAgentsDir: mac,
    launchctlExec(args) {
      const [verb, name] = args;
      if (verb === "print-disabled") return [...disabled].map((label) => '"' + label + '" => disabled').join("\n");
      if (verb === "list") return loaded.has(name!) ? "{ loaded = true; }" : "";
      if (verb === "disable") { disabled.add(name!.split("/").at(-1)!); return ""; }
      const file = args.at(-1)!;
      const label = path.basename(file, ".plist");
      if (verb === "unload") loaded.delete(label);
      if (verb === "load") {
        loads.push(fs.readFileSync(file, "utf8"));
        loaded.add(label);
        if (args.includes("-w")) disabled.delete(label);
        if (label === weeklyLabel) throw new Error("Injected partial load failure");
      }
      return "";
    },
  });
  assert.equal(launchd.backend, "none");
  assert.deepEqual(fs.readdirSync(mac).sort(), [original, loadedPlist].map((file) => path.basename(file)).sort());
  assert.equal(fs.readFileSync(original, "utf8"), "<plist>Previous unloaded configuration</plist>");
  assert.equal(loads.at(-1), "<plist>Previous loaded configuration</plist>");
  assert.deepEqual([...loaded], [dailyLabel]);
  assert.deepEqual([...disabled], [syncLabel]);
});
