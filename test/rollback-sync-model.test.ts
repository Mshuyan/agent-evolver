import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig, saveConfig } from "../dist/config.js";
import { runProjectEvolve } from "../dist/evolve/project-evolver.js";
import { isRevertedVersion } from "../dist/pack/manifest.js";
import { renderProjectCharterMarkdown, stageCurrentProjectPack, syncProjectArtifacts } from "../dist/pack/project-pack.js";
import { readPendingProjectRollback, rollbackProjectReleaseLocked } from "../dist/pack/project/rollback.js";
import { resolvePaths, resolveProjectPrivatePaths, resolveProjectRepoPaths } from "../dist/paths.js";
import { readPendingRuleConflicts } from "../dist/sync/conflict-state.js";
import { listPackRecoveries } from "../dist/sync/recovery.js";
import { syncWithReconciliation } from "../dist/sync/syncer.js";
import { withFileLock } from "../dist/utils/lock.js";

const cliPath = path.resolve("dist/cli.js");
const starter = path.resolve("assets/starter-pack");
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");

function fixture(t: TestContext, options: { push?: boolean; overlap?: boolean; blockedApplication?: boolean; delaySecondTag?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-rollback-model-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), data = path.join(root, "data");
  const paths = resolvePaths({ homeDir: home, evolverHome: data });
  const local = paths.defaultPackRepo;
  const bare = path.join(root, "remote.git"), a = path.join(root, "host-a"), b = path.join(root, "host-b");
  // This file's fixtures run serially. Isolate direct-core Git calls as well as
  // the CLI subprocesses from the machine's Git configuration and hooks.
  const gitEntries = () => Object.entries(process.env).filter(([key]) => /^GIT_/i.test(key));
  const originalGit = gitEntries();
  for (const [key] of originalGit) delete process.env[key];
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"),
    GIT_TEMPLATE_DIR: "", GIT_ALLOW_PROTOCOL: "file" });
  t.after(() => {
    for (const [key] of gitEntries()) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(originalGit));
  });
  const env = { ...process.env, AGENT_EVOLVER_TEST_HOME: home, AGENT_EVOLVER_HOME: data };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, windowsHide: true, encoding: "utf8" }).trim();
  const cli = (...args: string[]) => spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 90_000,
  });
  const ok = (...args: string[]) => {
    const run = cli(...args);
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const identity = (cwd: string) => {
    git(cwd, "config", "user.name", "Fixture");
    git(cwd, "config", "user.email", "fixture@example.invalid");
  };
  const commit = (repo: string, tag: string, value: Record<string, unknown>, note?: string) => {
    const manifest = path.join(repo, "manifest.json"), core = path.join(repo, "CORE.md");
    write(manifest, { ...read(manifest), ...value, packVersion: tag.slice(1), changelogSummary: `Fixture ${tag}` });
    fs.writeFileSync(core, fs.readFileSync(core, "utf8").replace(/(`CORE\.md`\s+v)\d+\.\d+\.\d+/, `$1${tag.slice(1)}`));
    if (note) fs.writeFileSync(path.join(repo, note), note + "\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", `Publish ${tag}`);
    return git(repo, "rev-parse", "HEAD");
  };
  const publish = (repo: string, tag: string) => {
    git(repo, "tag", tag);
    git(repo, "push", "--quiet", bare, "main", `refs/tags/${tag}`);
  };
  git(root, "init", "--quiet", "--bare", "-b", "main", bare);
  fs.cpSync(starter, a, { recursive: true });
  git(a, "init", "--quiet", "-b", "main");
  identity(a);
  const base = commit(a, "v1.0.0", { future: { changed: "original" } });
  publish(a, "v1.0.0");
  const releaseA = commit(a, "v1.0.1", { future: { changed: "first" } }, "first.md");
  publish(a, "v1.0.1");
  git(root, "clone", "--quiet", bare, b);
  identity(b);
  const releaseB = commit(b, "v1.0.2", {
    future: { changed: options.overlap ? "later" : "first", independent: "second" },
  }, "second.md");
  if (options.delaySecondTag) git(b, "push", "--quiet", bare, "main");
  else publish(b, "v1.0.2");
  fs.mkdirSync(data, { recursive: true });
  git(data, "clone", "--quiet", bare, local);
  identity(local);
  if (options.blockedApplication) fs.mkdirSync(paths.claudeMdFile, { recursive: true });
  write(paths.configFile, { schemaVersion: 2, pack: {
    localRepo: local, remoteUrl: bare, branch: "main", credentials: { https: { mode: "system" }, ssh: { mode: "system" } },
  }, syncModel: { evolve: { enabled: true }, pull: { enabled: true, checkOnOpen: false }, push: { enabled: !!options.push } },
  targets: { enabled: options.blockedApplication ? ["claude"] : [] },
  runner: { primary: { adapter: "mock", model: "fixture", timeoutSeconds: 5 } },
  });
  const manifest = () => read(path.join(local, "manifest.json"));
  const remoteHead = () => git(bare, "rev-parse", "main");
  return { root, paths, local, bare, base, releaseA, releaseB, commit, git, cli, ok, manifest, remoteHead,
    finishSecondTag: () => publish(b, "v1.0.2") };
}

test("v2 CLI single revert preserves the other host's release and publishes only a forward commit and a new tag", (t) => {
  const f = fixture(t, { push: true });
  const output = f.ok("rollback", "--revert", "v1.0.1");
  assert.equal(output.pushed, true);
  assert.deepEqual(output.rollback.revertedReleases, ["v1.0.1"]);
  const head = f.remoteHead();
  assert.notEqual(head, f.releaseB);
  f.git(f.bare, "merge-base", "--is-ancestor", f.releaseB, head);
  assert.equal(f.git(f.bare, "rev-parse", "v1.0.1^{commit}"), f.releaseA);
  assert.equal(f.git(f.bare, "rev-parse", "v1.0.2^{commit}"), f.releaseB);
  const remoteManifest = JSON.parse(f.git(f.bare, "show", "main:manifest.json"));
  assert.deepEqual(remoteManifest.future, { changed: "original", independent: "second" });
  assert.equal(f.git(f.bare, "show", "main:second.md"), "second.md");
  assert.doesNotMatch(f.git(f.bare, "ls-tree", "--name-only", "main"), /first\.md/);
  assert.ok(isRevertedVersion("v1.0.1", remoteManifest.revertedVersionRanges));
  assert.ok(!isRevertedVersion("v1.0.2", remoteManifest.revertedVersionRanges));
  assert.equal(f.git(f.bare, "rev-parse", `v${remoteManifest.packVersion}^{commit}`), head);
});

test("v2 CLI --to previews remote releases and private applied releases, rejects a stale preview, and does not push with P off", (t) => {
  const f = fixture(t);
  const before = f.ok("rollback", "--to", "v1.0.0", "--preview");
  assert.deepEqual(before.releases, ["v1.0.1", "v1.0.2"]);
  assert.equal(f.git(f.local, "rev-parse", "HEAD"), f.releaseB);
  const privateRelease = f.commit(f.local, "v1.0.3", { future: { changed: "private" } });
  f.git(f.local, "update-ref", "refs/agent-evolver/local-releases/v1.0.3", privateRelease);
  const stale = f.cli("rollback", "--to", "v1.0.0", "--expect-preview", before.confirmation);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /changed since preview/i);
  const current = f.ok("rollback", "--to", "v1.0.0", "--preview");
  assert.deepEqual(current.releases, ["v1.0.1", "v1.0.2", "v1.0.3"]);
  const output = f.ok("rollback", "--to", "v1.0.0", "--expect-preview", current.confirmation);
  assert.deepEqual(output.rollback.revertedReleases, current.releases);
  assert.equal(output.pushed, false);
  assert.equal(f.remoteHead(), f.releaseB);
  assert.deepEqual(f.manifest().future, { changed: "original" });
  for (const tag of current.releases) assert.ok(isRevertedVersion(tag, f.manifest().revertedVersionRanges));
  assert.equal(f.git(f.bare, "tag", "--list"), "v1.0.0\nv1.0.1\nv1.0.2");
});

test("a failed local application does not push its rollback commit or tag", (t) => {
  const f = fixture(t, { push: true, blockedApplication: true });
  const output = f.cli("rollback", "--revert", "v1.0.1");
  assert.equal(output.status, 1);
  assert.match(output.stderr, /directory/i);
  assert.equal(f.remoteHead(), f.releaseB);
  assert.equal(f.git(f.bare, "tag", "--list"), "v1.0.0\nv1.0.1\nv1.0.2");
  assert.equal(f.git(f.local, "tag", "--list"), "v1.0.0\nv1.0.1\nv1.0.2");
});

test("--to preview detects a remote release tag which arrived after the branch was fetched", (t) => {
  const f = fixture(t, { delaySecondTag: true });
  const before = f.ok("rollback", "--to", "v1.0.0", "--preview");
  assert.deepEqual(before.releases, ["v1.0.1"]);
  f.finishSecondTag();
  const stale = f.cli("rollback", "--to", "v1.0.0", "--expect-preview", before.confirmation);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /changed since preview/i);
  const preview = f.ok("rollback", "--to", "v1.0.0", "--preview");
  assert.deepEqual(preview.releases, ["v1.0.1", "v1.0.2"]);
  assert.equal(f.git(f.local, "tag", "--list"), "v1.0.0\nv1.0.1");
  assert.equal(f.git(f.local, "rev-parse", "HEAD"), f.releaseB);
  assert.equal(f.remoteHead(), f.releaseB);
});

test("an unresolved global overlap leaves the effective tree and a private recovery, then safely retries via sync", async (t) => {
  const f = fixture(t, { overlap: true });
  const blocked = f.ok("rollback", "--revert", "v1.0.1");
  assert.equal(blocked.pending, true);
  assert.equal(f.git(f.local, "rev-parse", "HEAD"), f.releaseB);
  const pending = readPendingRuleConflicts(f.paths).rollback;
  assert.equal(pending?.target, f.releaseA);
  const recovery = listPackRecoveries(f.local).find((item) => item.id === pending?.recoveryId);
  assert.ok(recovery);
  assert.equal(f.git(f.local, "show", recovery.ref + ":second.md"), "second.md");
  assert.equal(f.remoteHead(), f.releaseB);
  const config = loadConfig(f.paths);
  config.runner.primary = { adapter: "codex-cli", model: "fixture", timeoutSeconds: 5 };
  saveConfig(f.paths, config);
  let calls = 0;
  await syncWithReconciliation(config, f.paths, { force: true, quiet: true }, {
    push: false,
    reason: "Retry an unresolved rollback in the fixture",
    execCli(command, args, opts) {
      calls++;
      assert.equal(command, "codex");
      assert.ok(args.includes("read-only"));
      const prompt = opts?.windowsPrompt?.text ?? args.join(" ");
      assert.match(prompt, /manifest\.future\.changed/);
      assert.doesNotMatch(prompt, /"independent":/);
      return '{"choice":"keep"}';
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(f.manifest().future, { changed: "later", independent: "second" });
  assert.ok(!fs.existsSync(path.join(f.local, "first.md")));
  assert.ok(isRevertedVersion("v1.0.1", f.manifest().revertedVersionRanges));
  assert.equal(readPendingRuleConflicts(f.paths).rollback, undefined);
  assert.equal(f.remoteHead(), f.releaseB);
});

test("Markdown decisions receive only one conflict hunk and preserve independent surrounding text", async (t) => {
  const f = fixture(t);
  const name = "appendix.md", file = path.join(f.local, name);
  const context = Array.from({ length: 14 }, (_, i) => `context ${i}`);
  const use = (a: string, b: string, tail: string) => fs.writeFileSync(file, [a, ...context, b, ...context, tail, ""].join("\n"));
  use("original first", "original second", "do not send ordinary text");
  f.commit(f.local, "v1.0.3", {});
  f.git(f.local, "tag", "v1.0.3");
  use("change first by A", "change second by A", "do not send ordinary text");
  f.commit(f.local, "v1.0.4", {});
  f.git(f.local, "tag", "v1.0.4");
  use("change first by B", "change second by B", "independent later ordinary text");
  f.commit(f.local, "v1.0.5", {});
  f.git(f.local, "tag", "v1.0.5");
  assert.equal(f.ok("rollback", "--revert", "v1.0.4").pending, true);
  const config = loadConfig(f.paths);
  config.runner.primary = { adapter: "codex-cli", model: "fixture", timeoutSeconds: 5 };
  saveConfig(f.paths, config);
  const prompts: string[] = [];
  await syncWithReconciliation(config, f.paths, { force: true, quiet: true }, { push: false, reason: "Retry separated fixture hunks", execCli(_command, args) {
    prompts.push(args.at(-1)!);
    return prompts.length === 1 ? '{"choice":"undo"}' : '{"choice":"keep"}';
  } });
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /change first by B/);
  assert.doesNotMatch(prompts[0]!, /change second by B|ordinary text/);
  assert.match(prompts[1]!, /change second by B/);
  assert.doesNotMatch(prompts[1]!, /change first by B|ordinary text/);
  const applied = fs.readFileSync(file, "utf8");
  assert.match(applied, /^original first/m);
  assert.match(applied, /^change second by B/m);
  assert.match(applied, /^independent later ordinary text/m);
  assert.equal(readPendingRuleConflicts(f.paths).rollback, undefined);
});

test("a project single revert preserves later project content without writing Git refs and retries an overlap automatically", async (t) => {
  const f = fixture(t, { push: true });
  const projectRoot = path.join(f.root, "project");
  fs.mkdirSync(projectRoot);
  f.git(projectRoot, "init", "--quiet", "-b", "main");
  f.git(projectRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "Project");
  const head = f.git(projectRoot, "rev-parse", "HEAD");
  f.ok("project", "enable", projectRoot, "--publish-mode", "auto");
  const config = loadConfig(f.paths);
  const project = config.projects!.registered[0]!;
  const privatePaths = resolveProjectPrivatePaths(f.paths, project.id);
  const repoPaths = resolveProjectRepoPaths(projectRoot);
  for (const [version, changed, independent] of [["1.0.0", "original"], ["1.0.1", "first"], ["1.0.2", "later", "second"]]) {
    const stage = fs.mkdtempSync(path.join(f.root, "project-stage-"));
    const manifest = stageCurrentProjectPack(project, stage);
    write(path.join(stage, "manifest.json"), { ...manifest, packVersion: version, future: { changed, independent } });
    fs.writeFileSync(path.join(stage, "CORE.md"), renderProjectCharterMarkdown(project.name, version!, []));
    syncProjectArtifacts(project, privatePaths, stage);
  }
  const preview = f.ok("project", "rollback", projectRoot, "--to", "v1.0.0", "--preview");
  assert.deepEqual(preview.releases, ["v1.0.1", "v1.0.2"]);
  const blocked = f.ok("project", "rollback", projectRoot, "--revert", "v1.0.1");
  assert.equal(blocked.pending, true);
  const status = f.ok("project", "status", projectRoot);
  assert.equal(status.rollbackPending?.version, "v1.0.1");
  assert.ok(status.rollbackPending?.recoveryId);
  assert.equal(read(repoPaths.manifestFile).packVersion, "1.0.2");
  assert.deepEqual(read(repoPaths.manifestFile).future, { changed: "later", independent: "second" });
  // The project evolution route is the automatic retry entry. A CLI without
  // a read-only runner cannot settle the overlap, so it must stop before generating.
  const retried = await runProjectEvolve(config, f.paths, project, { mode: "daily", skipCollect: true, force: true });
  assert.equal(retried.action, "no_change");
  assert.equal(f.ok("project", "status", projectRoot).rollbackPending?.recoveryId, status.rollbackPending.recoveryId);
  const recovery = path.join(privatePaths.rootDir, "rollback-recoveries", status.rollbackPending.recoveryId);
  assert.equal(read(path.join(recovery, "current", "manifest.json")).future.changed, "later");
  assert.equal(read(path.join(recovery, "publication", "manifest.json")).future.changed, "first");
  assert.equal(read(path.join(recovery, "predecessor", "manifest.json")).future.changed, "original");
  const pending = readPendingProjectRollback(privatePaths);
  assert.ok(pending);
  config.runner.primary = { adapter: "codex-cli", model: "fixture", timeoutSeconds: 5 };
  const done = await withFileLock(privatePaths.lockFile, () => rollbackProjectReleaseLocked(config, f.paths, project, privatePaths,
    pending, { execCli(_command, args) {
      assert.ok(args.includes("read-only"));
      assert.match(args.at(-1)!, /manifest\.future\.changed/);
      return '{"choice":"undo"}';
    } }, pending));
  assert.ok(!("pending" in done));
  assert.deepEqual(done.revertedReleases, ["v1.0.1"]);
  assert.deepEqual(read(repoPaths.manifestFile).future, { changed: "original", independent: "second" });
  assert.ok(!isRevertedVersion("v1.0.2", read(repoPaths.manifestFile).revertedVersionRanges));
  assert.equal(f.ok("project", "status", projectRoot).rollbackPending, null);
  assert.equal(f.git(projectRoot, "rev-parse", "HEAD"), head);
  assert.equal(f.git(projectRoot, "tag", "--list"), "");
  assert.equal(f.remoteHead(), f.releaseB);
});
