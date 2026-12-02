import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { enableProject, uninstallProject } from "../dist/commands/project.js";
import { stageCurrentProjectPack, syncProjectArtifacts } from "../dist/pack/project-pack.js";
import { createDefaultConfig } from "../dist/config.js";
import { lintPack } from "../dist/pack/lint.js";
import { readManifest, writeManifest } from "../dist/pack/manifest.js";
import { publishPackChanges, syncStagingToRepo } from "../dist/pack/publish.js";
import { resolvePaths, resolveProjectPrivatePaths, resolveProjectRepoPaths } from "../dist/paths.js";
import { subscribePack, syncNow } from "../dist/sync/syncer.js";
import { uninstallTargets } from "../dist/sync/targets.js";
import { gitCommitAll, gitHeadHash, gitIndexTreeOid, gitInit, gitLsTrackedFiles, gitPush, gitTag,
  gitTreeOid, runGit } from "../dist/utils/git.js";
import { copyDirAtomic, extractManagedBlockBody, removeManagedBlock, upsertManagedBlock } from "../dist/utils/fs.js";
import { withFileLockSync } from "../dist/utils/lock.js";

function fixture(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-wave12a-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("CLI rejects a missing value before any writes and force-init recovers invalid JSON", (t) => {
  const home = fixture(t);
  const evolverHome = path.join(home, ".agent-evolver");
  const config = path.join(evolverHome, "config.json");
  const run = (...args: string[]) => spawnSync(process.execPath,
    [path.resolve("dist/cli.js"), ...args], {
      encoding: "utf8", env: { ...process.env, AGENT_EVOLVER_TEST_HOME: home, AGENT_EVOLVER_HOME: evolverHome },
    });
  const missing = run("record-mistake", "--summary", "--dry-run");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--summary requires a value/);
  assert.equal(fs.existsSync(evolverHome), false);
  assert.equal(run("init", "--force", "--no-scheduler").status, 0);
  fs.writeFileSync(config, "{invalid");
  assert.notEqual(run("init", "--force", "--dry-run", "--no-scheduler").status, 0);
  assert.equal(fs.readFileSync(config, "utf8"), "{invalid");
  assert.equal(run("init", "--force", "--no-scheduler").status, 0);
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(config, "utf8")));
});

test("leading UTF-8 BOM survives managed block extraction, replacement and removal", () => {
  const original = "\uFEFF<!-- AGENT-METHODOLOGY:BEGIN version=\"1.0.0\" -->\r\nold\r\n<!-- AGENT-METHODOLOGY:END -->\r\nuser\r\n";
  assert.equal(extractManagedBlockBody(original), "old");
  const updated = upsertManagedBlock(original, "1.0.1", "new");
  assert.ok(updated.startsWith("\uFEFF<!--"));
  assert.equal(extractManagedBlockBody(updated), "new");
  assert.equal(removeManagedBlock(updated).content, "\uFEFFuser\r\n");
  const inserted = upsertManagedBlock("\uFEFF", "1.0.1", "new");
  assert.ok(inserted.startsWith("\uFEFF<!--"));
  assert.equal(removeManagedBlock(inserted).content, "\uFEFF");
});

test("older live PID locks are not reclaimed and a foreign token is not released", (t) => {
  const lock = path.join(fixture(t), ".lock");
  const old = JSON.stringify({ pid: process.pid, createdAt: 1, token: "foreign" });
  fs.writeFileSync(lock, old);
  assert.throws(() => withFileLockSync(lock, () => assert.fail("stole live lock"),
    { timeoutMs: 5, staleMs: 1, pollMs: 1 }), /Timed out/);
  assert.equal(fs.readFileSync(lock, "utf8"), old);
  fs.unlinkSync(lock);
  withFileLockSync(lock, () => {
    const ours = JSON.parse(fs.readFileSync(lock, "utf8"));
    assert.ok(ours.token);
    fs.writeFileSync(lock, JSON.stringify({ ...ours, token: "replacement" }));
  });
  assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).token, "replacement");
});

function write(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function pack(root: string): void {
  write(path.join(root, "CORE.md"), ["# Core methodology","","### P-VERF-01 核对结果","- **触发**: Before delivery","- **动作**: Compare the expected output","- **反模式**: Do not guess","- **自检**: Was the output checked?",""].join("\n"));
  write(path.join(root, "CHANGELOG.md"), "# Changelog\n");
  write(path.join(root, "skills", "methodology-check", "SKILL.md"),
    "---\nname: methodology-check\ndescription: Verify recorded outcomes\n---\nCheck the output.\n");
  writeManifest(root, {
    schemaVersion: 1, packVersion: "1.0.0", updatedAt: "2026-01-01T00:00:00.000Z",
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
    principles: [{ id: "P-VERF-01", title: "核对结果", status: "active", domain: "verification",
      introducedIn: "1.0.0", lastTouchedIn: "1.0.0", targetMistakeClass: "wrong-result", playbook: "" }],
    skills: [{ name: "methodology-check", path: "skills/methodology-check/SKILL.md", description: "Verify recorded outcomes" }],
    changelogSummary: "Verification fixture",
  });
  const lint = lintPack(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.issues));
}

test("Git tree parity uses clean filters and leaves the original staging area intact", (t) => {
  const repo = path.join(fixture(t), "pack");
  pack(repo);
  gitInit(repo);
  runGit(["config", "core.autocrlf", "true"], { cwd: repo });
  write(path.join(repo, ".gitattributes"), "*.txt text\n");
  write(path.join(repo, ".gitignore"), "ignored.txt\n");
  const text = write(path.join(repo, " leading.txt"), "sample\n");
  gitCommitAll(repo, "Baseline");
  gitTag(repo, "v1.0.0", "Baseline");
  const index = path.join(repo, ".git", "index");
  fs.writeFileSync(text, "sample\r\n");
  write(path.join(repo, "ignored.txt"), "private notes\n");
  const original = fs.readFileSync(index);
  assert.ok(gitLsTrackedFiles(repo).includes(" leading.txt"));
  assert.equal(gitIndexTreeOid(repo), gitTreeOid(repo, "refs/tags/v1.0.0"));
  assert.deepEqual(fs.readFileSync(index), original);
  const policy = { autoGitCommitTag: true, autoGitPush: false };
  assert.equal(publishPackChanges(repo, policy).committed, false);
  fs.writeFileSync(text, "changed\r\n");
  assert.notEqual(gitIndexTreeOid(repo), gitTreeOid(repo, "HEAD"));
  assert.deepEqual(fs.readFileSync(index), original);
});

test("Git mirroring fails before mutation on collisions and prunes only stale tracked files", (t) => {
  const root = fixture(t);
  const repo = path.join(root, "repo");
  const stage = path.join(root, "stage");
  gitInit(repo);
  write(path.join(repo, ".gitignore"), "ignored/*\n");
  const old = write(path.join(repo, "old", "tracked.txt"), "obsolete");
  const keep = write(path.join(repo, "tracked.txt"), "old");
  gitCommitAll(repo, "Baseline");
  const note = write(path.join(repo, "ignored", "kept.txt"), "local data");
  const manual = write(path.join(repo, "manual.txt"), "untracked bytes");
  write(path.join(stage, ".gitignore"), "ignored/*\n");
  write(path.join(stage, "tracked.txt"), "new");
  const clash = write(path.join(stage, "ignored", "kept.txt"), "would overwrite");
  assert.throws(() => syncStagingToRepo(stage, repo), /untracked or ignored path/);
  assert.equal(fs.readFileSync(keep, "utf8"), "old");
  assert.ok(fs.existsSync(old));
  assert.equal(fs.readFileSync(note, "utf8"), "local data");
  fs.unlinkSync(clash);
  syncStagingToRepo(stage, repo);
  assert.equal(fs.readFileSync(keep, "utf8"), "new");
  assert.equal(fs.existsSync(path.dirname(old)), false);
  assert.equal(fs.readFileSync(note, "utf8"), "local data");
  assert.equal(fs.readFileSync(manual, "utf8"), "untracked bytes");
  assert.ok(fs.existsSync(path.join(repo, ".git", "index")));
});

test("configured bare remote advances without tags and invalid pulls preserve usable local HEAD", (t) => {
  const root = fixture(t);
  const upstream = path.join(root, "upstream");
  const remote = path.join(root, "remote");
  const paths = resolvePaths({ homeDir: path.join(root, "home") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.targets.enabled = ["shared-agents"];
  config.targets.syncHooks = false;
  pack(upstream);
  write(path.join(upstream, ".gitignore"), "keep-local.txt\n");
  gitInit(upstream);
  fs.mkdirSync(remote);
  runGit(["init", "--bare"], { cwd: remote });
  runGit(["remote", "add", "origin", remote], { cwd: upstream });
  gitCommitAll(upstream, "Baseline");
  gitTag(upstream, "v1.0.0", "Baseline");
  gitPush(upstream, "main", "v1.0.0");
  subscribePack(remote, config, paths);
  syncNow(config, paths);
  const local = paths.defaultPackRepo;
  runGit(["remote", "set-url", "origin", path.join(root, "unused-origin")], { cwd: local });
  const ignored = write(path.join(local, "keep-local.txt"), "keep");
  // This machine last synced before it had a ledger or a content digest.
  fs.unlinkSync(path.join(paths.sharedAgentsSkillsDir, "managed-targets.json"));
  const legacyState = JSON.parse(fs.readFileSync(paths.syncStateFile, "utf8"));
  delete legacyState.packContentDigest;
  delete legacyState.hadWarnings;
  write(paths.syncStateFile, JSON.stringify(legacyState));
  const skill = path.join(upstream, "skills", "methodology-check", "SKILL.md");
  fs.appendFileSync(skill, "New checked outcome.\n");
  gitCommitAll(upstream, "Update without a tag");
  gitPush(upstream);
  assert.equal(syncNow(config, paths).pulled, true);
  const installed = path.join(paths.sharedAgentsSkillsDir, "methodology-check", "SKILL.md");
  assert.match(fs.readFileSync(installed, "utf8"), /New checked outcome/);
  assert.equal(fs.readFileSync(ignored, "utf8"), "keep");
  const accepted = gitHeadHash(local);
  assert.equal(accepted, gitHeadHash(upstream));
  const state = () => JSON.parse(fs.readFileSync(paths.syncStateFile, "utf8"));
  assert.equal(state().lastRemoteTag, "v1.0.0");
  assert.equal(state().remoteHash, accepted);
  assert.equal(typeof state().packContentDigest, "string");
  assert.equal(state().hadWarnings, false);
  fs.unlinkSync(installed);
  assert.equal(syncNow(config, paths, { noPull: true }).skipped, false);
  assert.ok(fs.existsSync(installed));

  write(path.join(upstream, "manifest.json"), "bad JSON");
  gitCommitAll(upstream, "Invalid pack");
  gitPush(upstream);
  const rejected = syncNow(config, paths, { quiet: true });
  assert.equal(rejected.pulled, false);
  assert.match(rejected.warnings?.join("\n") ?? "", /Staged pack failed lint/);
  assert.equal(gitHeadHash(local), accepted);
  assert.equal(state().remoteHash, accepted);
  assert.equal(state().hadWarnings, true);
  assert.equal(lintPack(local).ok, true);
});

test("legacy skill adoption is conservative and Antigravity preserves unrelated helpers and hooks", (t) => {
  const root = fixture(t);
  const paths = resolvePaths({ homeDir: path.join(root, "home") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.targets.enabled = ["shared-agents", "antigravity"];
  config.targets.syncHooks = true;
  const packDir = paths.defaultPackRepo;
  pack(packDir);
  const skill = path.join(packDir, "skills", "methodology-check");
  const user = write(path.join(paths.sharedAgentsSkillsDir, "methodology-user", "SKILL.md"), "user skill");
  fs.cpSync(skill, path.join(paths.sharedAgentsSkillsDir, path.basename(skill)), { recursive: true });
  const helper = write(path.join(paths.antigravityPluginDir, "user-helper.txt"), "user helper");
  const hooks = path.join(paths.antigravityPluginDir, "hooks.json");
  const userEntry = { type: "command", command: 'node "' + path.join(root, "session-start-sync.mjs") + '"' };
  write(hooks, JSON.stringify({ user: { SessionStart: [userEntry] } }));
  syncNow(config, paths, { noPull: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(paths.sharedAgentsSkillsDir, "managed-targets.json"), "utf8")).skills,
    ["methodology-check"]);
  assert.equal(fs.readFileSync(helper, "utf8"), "user helper");
  assert.deepEqual(JSON.parse(fs.readFileSync(hooks, "utf8")).user.SessionStart, [userEntry]);

  fs.unlinkSync(path.join(paths.antigravityPluginDir, "session-start-sync.mjs"));
  assert.equal(syncNow(config, paths, { noPull: true }).skipped, false);
  assert.equal(syncNow(config, paths, { noPull: true }).skipped, true);
  fs.rmSync(skill, { recursive: true });
  writeManifest(packDir, { ...readManifest(packDir), skills: [] });
  syncNow(config, paths, { noPull: true });
  assert.equal(fs.existsSync(path.join(paths.sharedAgentsSkillsDir, "methodology-check")), false);
  uninstallTargets(paths);
  assert.equal(fs.readFileSync(user, "utf8"), "user skill");
  assert.equal(fs.readFileSync(helper, "utf8"), "user helper");
  assert.deepEqual(JSON.parse(fs.readFileSync(hooks, "utf8")), { user: { SessionStart: [userEntry] } });
});

test("nested skill links are rejected without traversal and directory copies preserve links", (t) => {
  const root = fixture(t);
  const source = path.join(root, "source");
  pack(source);
  const nesting = path.join(source, "skills", "methodology-check", "extra");
  fs.mkdirSync(nesting);
  fs.symlinkSync(nesting, path.join(nesting, "loop"), process.platform === "win32" ? "junction" : "dir");
  assert.ok(lintPack(source).issues.some((issue) => issue.code === "SKILL_SYMLINK" && issue.file.endsWith("loop")));
  const dest = path.join(root, "copy");
  copyDirAtomic(source, dest);
  assert.ok(fs.lstatSync(path.join(dest, "skills", "methodology-check", "extra", "loop")).isSymbolicLink());
});

test("project ledger prunes manifest-owned skills after migration but keeps user project skills", (t) => {
  const root = fixture(t);
  const paths = resolvePaths({ homeDir: path.join(root, "home") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  const dir = path.join(root, "project");
  fs.mkdirSync(dir);
  const { project, config: registered } = enableProject(config, paths, { dir, keepDefaultScope: true });
  const repo = resolveProjectRepoPaths(dir);
  const privatePaths = resolveProjectPrivatePaths(paths, project.id);
  const user = write(path.join(repo.projectSkillsDir, "project-user", "SKILL.md"), "user skill");
  const staged = path.join(root, "stage");
  const manifest = stageCurrentProjectPack(project, staged);
  const skill = { name: "project-check", path: "skills/project-check/SKILL.md", description: "Verify a project outcome" };
  write(path.join(staged, skill.path), "---\nname: project-check\ndescription: Verify a project outcome\n---\nCheck.\n");
  const stagedManifest = path.join(staged, "manifest.json");
  write(stagedManifest, JSON.stringify({ ...manifest, skills: [skill] }));
  syncProjectArtifacts(project, privatePaths, staged);
  const ledger = path.join(repo.evolverDir, "managed-targets.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger, "utf8")).skills, [skill.name]);
  const target = path.join(repo.projectSkillsDir, skill.name);
  assert.ok(fs.existsSync(target));

  fs.unlinkSync(ledger);
  fs.rmSync(path.join(staged, "skills"), { recursive: true });
  write(stagedManifest, JSON.stringify(manifest));
  syncProjectArtifacts(project, privatePaths, staged);
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger, "utf8")).skills, []);
  assert.equal(fs.readFileSync(user, "utf8"), "user skill");
  const uninstalled = uninstallProject(registered, paths, { dirOrId: project.id, removePrivate: true });
  assert.equal(uninstalled.removedPrivate, true);
  assert.equal(fs.existsSync(privatePaths.lockFile), false);
  assert.equal(fs.readFileSync(user, "utf8"), "user skill");
});

test("journal restores a write that failed after mutation and stays available if undo fails", (t) => {
  const root = fixture(t);
  const paths = resolvePaths({ homeDir: path.join(root, "home") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  const dir = path.join(root, "project");
  fs.mkdirSync(dir);
  const { project } = enableProject(config, paths, { dir, keepDefaultScope: true });
  const repo = resolveProjectRepoPaths(dir);
  const privatePaths = resolveProjectPrivatePaths(paths, project.id);
  const original = "\uFEFF# User rules\r\n";
  write(repo.agentsMdFile, original);
  const staged = path.join(root, "stage");
  stageCurrentProjectPack(project, staged);
  const rename = fs.renameSync;
  for (const failUndo of [false, true]) {
    let writes = 0;
    const inject = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to !== repo.agentsMdFile) return rename(from, to);
      if (++writes === 1) {
        rename(from, to);
        throw new Error("Injected error after replacing project rules");
      }
      if (failUndo) throw new Error("Injected undo failure");
      return rename(from, to);
    });
    try {
      assert.throws(() => syncProjectArtifacts(project, privatePaths, staged), (error) => {
        if (!failUndo) return (error as Error).message.includes("after replacing");
        assert.ok(error instanceof AggregateError);
        const match = /Recovery journal retained at (.+): Error:/.exec(error.message);
        assert.ok(match?.[1]);
        const journal = match[1];
        try {
          const record = JSON.parse(fs.readFileSync(path.join(journal, "entries.jsonl"), "utf8").trim());
          assert.equal(record.dest, repo.agentsMdFile);
          assert.equal(fs.readFileSync(path.join(journal, record.backup), "utf8"), original);
        } finally {
          fs.rmSync(journal, { recursive: true });
        }
        return true;
      });
    } finally { inject.mock.restore(); }
    if (!failUndo) assert.equal(fs.readFileSync(repo.agentsMdFile, "utf8"), original);
  }
});
