import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig, loadSyncModelConfig } from "../dist/config.js";
import { runDoctor } from "../dist/commands/doctor.js";
import { resolvePaths } from "../dist/paths.js";
import { connectRuleSource, syncWithReconciliation } from "../dist/sync/syncer.js";
import { reconcilePackLocked, withPackReconcileLock } from "../dist/sync/reconcile.js";
import { isSandboxedHome } from "../dist/sync/scheduler.js";
import { carryAppliedRuleChange, publishAppliedRuleChangeLocked, recordAppliedRuleChange } from "../dist/sync/rule-publication.js";
import { gitClone, gitExportRefToDir, gitFetchAndPull, gitHasUntrackedFiles, gitIndexTreeOid, gitLsTrackedFiles, gitReadBlob, runGit } from "../dist/utils/git.js";
import type { EvolverConfig } from "../dist/types.js";
import type { execCliSync } from "../dist/utils/proc.js";

const cliPath = path.resolve("dist/cli.js");
const starter = path.resolve("assets/starter-pack");
const localNote = "local-rules.md";
const remoteNote = "remote-rules.md";

function fixture(t: TestContext, dataLength?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-safe-connection-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const data = path.join(root, dataLength ? "d".repeat(dataLength - root.length - 1) : "data");
  const local = path.join(data, "pack"), file = path.join(data, "config.json");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, { AGENT_EVOLVER_TEST_HOME: home, AGENT_EVOLVER_HOME: data, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"), GIT_TEMPLATE_DIR: "", GIT_ALLOW_PROTOCOL: "file" });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, windowsHide: true, encoding: "utf8" }).trim();
  const setup = (name: string, marker?: string, branch = "main") => {
    const remote = path.join(root, name + ".git");
    git(root, "init", "--quiet", "--bare", "-b", branch, remote);
    if (marker) {
      const seed = path.join(root, name);
      fs.cpSync(starter, seed, { recursive: true });
      fs.writeFileSync(path.join(seed, name === "first" ? "first-rules.md" : remoteNote), marker + "\n");
      git(seed, "init", "--quiet", "-b", branch);
      git(seed, "add", "-A");
      git(seed, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture rules");
      git(seed, "push", "--quiet", remote, branch);
    }
    return remote;
  };
  const configure = (remoteUrl: string | null) => {
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, pack: {
      localRepo: local, remoteUrl, branch: "main", credentials: { https: { mode: "system" }, ssh: { mode: "system" } },
    },
    syncModel: { evolve: { enabled: true }, pull: { enabled: Boolean(remoteUrl), checkOnOpen: false }, push: { enabled: false } },
    targets: { enabled: [] }, runner: { primary: { adapter: "mock", model: "fixture", timeoutSeconds: 5 } },
    }));
  };
  const cliInput = (input: string | undefined, ...args: string[]) => spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 180_000, input,
  });
  const cli = (...args: string[]) => cliInput(undefined, ...args);
  return { root, home, local, data, file, setup, git, configure, cli, cliInput };
}

test("Windows Git preserves a deep pack, its scratch index and binary export without setting repository config", {
  skip: process.platform !== "win32",
}, (t) => {
  const f = fixture(t, 230);
  const file = "a".repeat(32) + ".bin";
  const bytes = Buffer.from([0, 1, 10, 13, 32, 255]);
  fs.mkdirSync(f.local, { recursive: true });
  f.git(f.local, "-c", "core.longpaths=true", "init", "--quiet", "-b", "main");
  fs.writeFileSync(path.join(f.local, file), bytes);
  assert.ok(path.join(f.local, file).length > 260);
  const expected = f.git(f.local, "-c", "core.longpaths=true", "hash-object", file);
  assert.ok(path.join(f.local, ".git", "objects", expected.slice(0, 2), expected.slice(2)).length > 260);
  const before = fs.readFileSync(path.join(f.local, ".git", "config"));
  runGit(["add", "--", file], { cwd: f.local });
  runGit(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Deep pack"], { cwd: f.local });
  assert.deepEqual(gitLsTrackedFiles(f.local), [file]);
  assert.equal(gitIndexTreeOid(f.local), runGit(["rev-parse", "HEAD^{tree}"], { cwd: f.local }));
  fs.writeFileSync(path.join(f.local, "untracked-long-path.json"), "{}");
  assert.equal(gitHasUntrackedFiles(f.local), true);
  const output = path.join(f.data, "export");
  gitExportRefToDir(f.local, "HEAD", output);
  assert.deepEqual(fs.readFileSync(path.join(output, file)), bytes);
  assert.deepEqual(gitReadBlob(expected, { cwd: f.local }), bytes);
  const remote = f.setup("bare");
  runGit(["push", "--", remote, "HEAD:refs/heads/main"], { cwd: f.local });
  const clone = path.join(f.data, "clone");
  gitClone(remote, clone, "main");
  assert.deepEqual(fs.readFileSync(path.join(clone, file)), bytes);
  const updated = Buffer.concat([bytes, Buffer.from([129])]);
  fs.writeFileSync(path.join(f.local, file), updated);
  runGit(["add", "--", file], { cwd: f.local });
  runGit(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Deep pack update"], { cwd: f.local });
  runGit(["push", "--", remote, "HEAD:refs/heads/main"], { cwd: f.local });
  gitFetchAndPull(clone, "main", remote);
  assert.deepEqual(fs.readFileSync(path.join(clone, file)), updated);
  assert.deepEqual(fs.readFileSync(path.join(f.local, ".git", "config")), before);
});

test("Windows pull-only overwrite verifies and exports a near-limit snapshot with over-limit Git objects", {
  skip: process.platform !== "win32",
}, (t) => {
  const f = fixture(t, 199);
  const remote = f.setup("first", "Subscribed baseline");
  f.configure(remote);
  f.git(f.data, "clone", "--quiet", remote, f.local);
  fs.writeFileSync(path.join(f.local, localNote), "Local generated rule\n");
  f.git(f.local, "add", localNote);
  f.git(f.local, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "-qm", "chore(pack): evolve daily v1.0.1");
  const head = f.git(f.local, "rev-parse", "HEAD");
  const staged = "staged-rule.md";
  fs.writeFileSync(path.join(f.local, staged), "Staged data\n");
  f.git(f.local, "add", staged);
  const oid = f.git(f.local, "rev-parse", ":" + staged);
  const patch = '{"syncModel":{"evolve":{"enabled":false}}}';
  const preview = f.cli("config", "--patch", patch, "--preview");
  assert.equal(preview.status, 0, preview.stderr);
  const args = ["config", "--patch", patch, "--role-choice", "overwrite", "--confirm", JSON.parse(preview.stdout).confirmation];
  const applied = f.cli(...args);
  assert.equal(applied.status, 0, applied.stderr);
  const root = path.join(f.data, "private", "recovery");
  const [id] = fs.readdirSync(root);
  assert.ok(id && id.length <= 30, "new recovery names should limit path overhead");
  const backup = path.join(root, id, "pack");
  const object = path.join(backup, ".git", "objects", oid.slice(0, 2), oid.slice(2));
  assert.ok(object.length > 260);
  assert.equal(runGit(["show", ":" + staged], { cwd: backup }), "Staged data");
  const legacy = "1796348264935-connection-de5d3a15-6840-4359-8b8d-090a13a151da";
  const legacyRoot = path.join(root, legacy);
  fs.mkdirSync(path.join(legacyRoot, "pack"), { recursive: true });
  fs.writeFileSync(path.join(legacyRoot, "pack", "CORE.md"), "Legacy snapshot\n");
  fs.writeFileSync(path.join(legacyRoot, "snapshot.json"), JSON.stringify({ id: legacy, reason: "rule-source-connection" }));
  const listed = f.cli("recovery", "list", "--json");
  assert.equal(listed.status, 0, listed.stderr);
  const snapshots = JSON.parse(listed.stdout).snapshots;
  assert.ok(snapshots.some((entry: { id: string }) => entry.id === id));
  assert.ok(snapshots.some((entry: { id: string }) => entry.id === legacy));
  const output = path.join(f.root, "o".repeat(234 - f.root.length));
  const exported = f.cli("recovery", "export", id, output);
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(runGit(["rev-parse", "HEAD"], { cwd: output }), head);
  assert.equal(runGit(["show", ":" + staged], { cwd: output }), "Staged data");
  const previous = path.join(f.root, "legacy-export");
  const legacyExport = f.cli("recovery", "export", legacy, previous);
  assert.equal(legacyExport.status, 0, legacyExport.stderr);
  assert.equal(fs.readFileSync(path.join(previous, "CORE.md"), "utf8"), "Legacy snapshot\n");
});

test("v2 active source change binds confirmation to the local tree and incoming Git head", (t) => {
  const f = fixture(t);
  const first = f.setup("first", "first remote");
  const next = f.setup("second", "new remote", "next");
  f.configure(first);
  f.git(f.data, "clone", "--quiet", first, f.local);
  f.git(f.local, "branch", "next");
  fs.writeFileSync(path.join(f.local, "local-publication.md"), "Current branch rule\n");
  f.git(f.local, "add", "local-publication.md");
  f.git(f.local, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Local publication");
  const before = fs.readFileSync(f.file, "utf8");
  const initial = f.git(f.local, "rev-parse", "HEAD");
  const refused = f.cli("subscribe", next, "--branch", "next");
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /confirmation/i);
  assert.equal(fs.readFileSync(f.file, "utf8"), before);
  assert.equal(f.git(f.local, "rev-parse", "HEAD"), initial);
  const shown = f.cli("subscribe", next, "--branch", "next", "--preview");
  assert.equal(shown.status, 0, shown.stderr);
  const { confirmation } = JSON.parse(shown.stdout);
  assert.ok(confirmation);
  assert.equal(fs.readFileSync(f.file, "utf8"), before);
  fs.writeFileSync(path.join(f.local, "local-work.md"), "Keep this pending change\n");
  const stale = f.cli("subscribe", next, "--branch", "next", "--confirm", confirmation);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /preview.*changed|stale/i);
  assert.equal(fs.readFileSync(f.file, "utf8"), before);
  const fresh = f.cli("subscribe", next, "--branch", "next", "--preview");
  assert.equal(fresh.status, 0, fresh.stderr);
  const applied = f.cli("subscribe", next, "--branch", "next", "--confirm", JSON.parse(fresh.stdout).confirmation);
  assert.equal(applied.status, 0, applied.error?.message ?? applied.stderr);
  assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).pack.remoteUrl.replaceAll("\\", "/"), next.replaceAll("\\", "/"));
  assert.equal(f.git(f.local, "remote", "get-url", "origin").replaceAll("\\", "/"), next.replaceAll("\\", "/"));
  assert.equal(fs.readFileSync(path.join(f.local, "local-work.md"), "utf8"), "Keep this pending change\n");
  assert.equal(fs.readFileSync(path.join(f.local, "local-publication.md"), "utf8"), "Current branch rule\n");
  assert.equal(f.git(f.local, "branch", "--show-current"), "next");
  const status = path.join(f.data, "private", "sync-state.json");
  const lastPulledAt = JSON.parse(fs.readFileSync(status, "utf8")).lastPulledAt;
  assert.ok(Number.isFinite(Date.parse(lastPulledAt)));
  const deployment = f.cli("sync", "--no-pull", "--force");
  assert.equal(deployment.status, 0, deployment.stderr);
  assert.equal(JSON.parse(fs.readFileSync(status, "utf8")).lastPulledAt, lastPulledAt);
});

test("v2 non-Git subscribe and init cannot replace an active Git source", (t) => {
  const f = fixture(t);
  const remote = f.setup("first", "First pack");
  f.configure(remote);
  f.git(f.data, "clone", "--quiet", remote, f.local);
  const before = fs.readFileSync(f.file, "utf8");
  const candidate = path.join(f.root, "directory-pack");
  fs.cpSync(starter, candidate, { recursive: true });
  for (const args of [["subscribe", candidate], ["init", "--pack", candidate, "--no-scheduler"]]) {
    const rejected = f.cli(...args);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /must be a Git repository/);
    assert.equal(fs.readFileSync(f.file, "utf8"), before);
    assert.equal(path.normalize(f.git(f.local, "remote", "get-url", "origin")), path.normalize(remote));
  }
});

test("first v2 connection imports meaningful non-Git local content and preserves a recovery copy", (t) => {
  const f = fixture(t);
  const remote = f.setup("remote", "Independent remote entry");
  f.configure(null);
  fs.cpSync(starter, f.local, { recursive: true });
  fs.writeFileSync(path.join(f.local, localNote), "Independent local entry\n");
  const result = f.cli("subscribe", remote);
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(path.join(f.local, localNote), "utf8"), /Independent local entry/);
  assert.match(fs.readFileSync(path.join(f.local, remoteNote), "utf8"), /Independent remote entry/);
  assert.ok(fs.readdirSync(path.join(f.data, "private", "recovery")).length);
  assert.notEqual(f.git(f.local, "rev-parse", "HEAD"), f.git(remote, "rev-parse", "HEAD"));
});

test("v2 first connection distinguishes an empty remote from a missing configured branch", (t) => {
  const f = fixture(t);
  const empty = f.setup("empty"), missing = f.setup("missing", "other branch rules", "other");
  f.configure(null);
  const original = fs.readFileSync(f.file, "utf8");
  const rejected = f.cli("subscribe", missing);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /configured branch.*missing/i);
  assert.equal(fs.readFileSync(f.file, "utf8"), original);
  const accepted = f.cli("subscribe", empty);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).status, "waiting-for-initialization");
  assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).syncModel.pull.enabled, true);
  assert.ok(!fs.existsSync(f.local));
  assert.equal(f.git(empty, "for-each-ref"), "");
});

test("opening a host with checks disabled does not connect even when the local pack is absent", (t) => {
  const f = fixture(t);
  f.configure(path.join(f.root, "not-a-repo"));
  const before = fs.readFileSync(f.file, "utf8");
  const probe = f.cli("sync", "--if-stale");
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(JSON.parse(probe.stdout).reason, "pull-disabled");
  assert.equal(fs.readFileSync(f.file, "utf8"), before);
  assert.ok(!fs.existsSync(f.local));
});

test("disabled evolution gates collectors, previews and audit before session access", (t) => {
  const f = fixture(t);
  f.configure(null);
  const config = JSON.parse(fs.readFileSync(f.file, "utf8"));
  config.syncModel.evolve.enabled = false;
  fs.writeFileSync(f.file, JSON.stringify(config));
  fs.cpSync(starter, f.local, { recursive: true });
  const paths = resolvePaths({ homeDir: f.home, evolverHome: f.data });
  fs.mkdirSync(path.dirname(paths.watermarksFile), { recursive: true });
  fs.writeFileSync(paths.watermarksFile, "Unreachable invalid watermarks fixture");
  for (const args of [["collect", "--dry-run"], ["evolve", "--dry-run", "--force"], ["audit"]]) {
    const result = f.cli(...args);
    assert.equal(result.status, 1, args.join(" ") + ": " + result.stdout);
    assert.match(result.stderr, /evolution.*disabled/i, args.join(" "));
    assert.equal(fs.readFileSync(paths.watermarksFile, "utf8"), "Unreachable invalid watermarks fixture");
  }
});

test("v2 periodic sync publishes only a locally applied change and confirms branch before tagging", (t) => {
  const f = fixture(t);
  const remote = f.setup("first", "Remote independent note");
  f.configure(remote);
  const config = JSON.parse(fs.readFileSync(f.file, "utf8"));
  config.syncModel.push.enabled = true;
  fs.writeFileSync(f.file, JSON.stringify(config));
  f.git(f.data, "clone", "--quiet", remote, f.local);
  const before = f.git(remote, "rev-parse", "main");
  fs.writeFileSync(path.join(f.local, localNote), "Local rule generation fixture\n");
  f.git(f.local, "add", localNote);
  f.git(f.local, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Local effect");
  const head = f.git(f.local, "rev-parse", "HEAD");
  const synced = f.cli("sync");
  assert.equal(synced.status, 0, synced.stderr);
  assert.equal(f.git(remote, "rev-parse", "main"), before, "a generic ahead commit is not publish authority");
  const pending = path.join(f.data, "private", "pending-rule-publication.json");
  fs.mkdirSync(path.dirname(pending), { recursive: true });
  fs.writeFileSync(pending, JSON.stringify({ head, repo: f.local, appliedAt: new Date().toISOString(), kind: "generation" }));
  const published = f.cli("sync");
  assert.equal(published.status, 0, published.stderr);
  const confirmed = f.git(remote, "rev-parse", "main");
  assert.notEqual(confirmed, before);
  const manifest = JSON.parse(f.git(remote, "show", "main:manifest.json"));
  assert.equal(f.git(remote, "rev-parse", "refs/tags/v" + manifest.packVersion + "^{commit}"), confirmed);
  assert.equal(f.git(remote, "show", "main:" + localNote), "Local rule generation fixture");
  assert.equal(fs.existsSync(pending), false);
});

test("v2 opening push cannot skip the exact remote push gate", (t) => {
  const f = fixture(t);
  f.configure(path.join(f.root, "missing-fixture-remote.git"));
  const seed = f.setup("first", "Local initial content");
  f.git(f.data, "clone", "--quiet", seed, f.local);
  const before = fs.readFileSync(f.file, "utf8");
  const rejected = f.cli("config", "--patch", '{"syncModel":{"push":{"enabled":true}}}', "--no-verify-push");
  assert.equal(rejected.status, 1, rejected.stdout);
  assert.doesNotMatch(rejected.stderr, /Unknown or disallowed config patch key/i, "must reach the push gate, not fail to parse v2 settings");
  assert.match(rejected.stderr, /push|remote|remote URL/i);
  assert.equal(fs.readFileSync(f.file, "utf8"), before);
});

test("credential CLI rejects malformed private input and never echoes the fixture token", (t) => {
  const f = fixture(t);
  f.configure("https://example.invalid/team/rules.git");
  const cfg = JSON.parse(fs.readFileSync(f.file, "utf8"));
  cfg.pack.credentials.https.mode = "managed";
  fs.writeFileSync(f.file, JSON.stringify(cfg));
  const original = fs.readFileSync(f.file, "utf8");
  const fixtureToken = "fixture-secret-not-a-real-credential";
  const malformed = f.cliInput(`{"username":"fixture","token":"${fixtureToken}",`, "credentials", "https", "store");
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /private stdin/i);
  const argv = f.cli("credentials", "https", "store", "--token=" + fixtureToken);
  assert.equal(argv.status, 1);
  for (const result of [malformed, argv]) assert.ok(!(result.stdout + result.stderr).includes(fixtureToken));
  assert.equal(fs.readFileSync(f.file, "utf8"), original);
  assert.ok(!fs.existsSync(path.join(f.data, "private", "git-credentials")));
});

test("a credential submitted for an old source is rejected before the helper and never echoed", (t) => {
  const f = fixture(t);
  f.configure("https://new-source.invalid/rules.git");
  const cfg = JSON.parse(fs.readFileSync(f.file, "utf8"));
  cfg.pack.credentials.https.mode = "managed";
  fs.writeFileSync(f.file, JSON.stringify(cfg));
  const before = fs.readFileSync(f.file);
  const token = "fixture-secret-not-a-real-credential";
  const result = f.cliInput(JSON.stringify({ username: "fixture", token }), "credentials", "https", "store",
    "--expect-source", "https://old-source.invalid/rules.git");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /configured rule repository changed/);
  assert.doesNotMatch(result.stderr + result.stdout, /fixture-secret|old-source|new-source/);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.ok(!fs.existsSync(path.join(f.data, "private", "git-credentials")));
});

test("v2 explicit migration preserves the v1 document and unknown fields", (t) => {
  const f = fixture(t);
  f.configure(null);
  const old = { schemaVersion: 1, pack: { localRepo: f.local, remoteUrl: null, branch: "main" },
    runtimeExtension: { keep: true } };
  const original = JSON.stringify(old) + "\n";
  fs.writeFileSync(f.file, original);
  assert.equal(f.cli("config").status, 0);
  assert.equal(fs.readFileSync(f.file, "utf8"), original);
  const patched = f.cli("config", "--set", "syncModel.pull.checkOnOpen=false");
  assert.equal(patched.status, 0, patched.stderr);
  assert.equal(fs.readFileSync(path.join(f.data, "private", "migration", "config-before-v2.json"), "utf8"), original);
  const saved = JSON.parse(fs.readFileSync(f.file, "utf8"));
  assert.equal(saved.schemaVersion, 2);
  assert.deepEqual(saved.runtimeExtension, { keep: true });
  assert.equal(saved.syncModel.pull.checkOnOpen, false);
  assert.equal(Object.hasOwn(saved.publish, "autoGitPush"), false);
});

for (const existing of [false, true]) test(`v2 ${existing ? "existing pack" : "new seed"} applies before an authorized empty-remote publish`, (t) => {
  const f = fixture(t);
  const remote = f.setup("empty");
  f.configure(remote);
  if (existing) {
    const previous = f.setup("previous", "Previously applied local pack");
    f.git(f.data, "clone", "--quiet", previous, f.local);
    assert.equal(fs.existsSync(path.join(f.data, "private", "pending-rule-publication.json")), false);
  } else {
    const initial = f.cli("init", "--seed-pack", "--no-scheduler");
    assert.equal(initial.status, 0, initial.stderr);
  }
  assert.equal(f.git(f.local, "tag", "--list"), "");
  assert.equal(f.git(remote, "for-each-ref"), "");
  const waiting = f.cli("sync");
  assert.equal(waiting.status, 0, waiting.stderr);
  assert.equal(f.git(remote, "for-each-ref"), "");
  const enable = f.cli("config", "--set", "syncModel.push.enabled=true");
  assert.equal(enable.status, 0, enable.stderr);
  assert.equal(f.git(remote, "for-each-ref"), "");
  const published = f.cli("sync");
  assert.equal(published.status, 0, published.stderr);
  const result = JSON.parse(published.stdout);
  assert.equal(result.publication.pushed, true);
  assert.equal(f.git(remote, "rev-parse", `v${result.publication.version}^{commit}`), f.git(remote, "rev-parse", "main"));
});

for (const interveningPush of [false, true]) test(`branch and tag rejection remain retryable (${interveningPush ? "after another push" : "unchanged branch"})`, (t) => {
  const f = fixture(t);
  const remote = f.setup("first", "Baseline");
  f.configure(remote);
  const current = JSON.parse(fs.readFileSync(f.file, "utf8"));
  current.syncModel.push.enabled = true;
  fs.writeFileSync(f.file, JSON.stringify(current));
  f.git(f.data, "clone", "--quiet", remote, f.local);
  const base = f.git(remote, "rev-parse", "main");
  fs.writeFileSync(path.join(f.local, localNote), "Locally applied release\n");
  f.git(f.local, "add", localNote);
  f.git(f.local, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Applied release");
  const pending = path.join(f.data, "private", "pending-rule-publication.json");
  fs.mkdirSync(path.dirname(pending), { recursive: true });
  fs.writeFileSync(pending, JSON.stringify({ head: f.git(f.local, "rev-parse", "HEAD"), repo: f.local,
    appliedAt: new Date().toISOString(), kind: "generation" }));
  const hook = path.join(remote, "hooks", "pre-receive");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const sync = () => {
    const result = f.cli("sync");
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const denied = sync();
  assert.equal(denied.publication.pushed, false);
  assert.match(denied.publication.reason, /denied|rejected/i);
  assert.equal(f.git(remote, "rev-parse", "main"), base);
  assert.equal(f.git(f.local, "tag", "--list"), "");
  fs.writeFileSync(hook, "#!/bin/sh\nwhile read old new ref; do\n case $ref in refs/tags/*) exit 1;; esac\ndone\nexit 0\n", { mode: 0o755 });
  const partial = sync();
  assert.equal(partial.publication.status, "tag-pending");
  assert.equal(partial.publication.pushed, false);
  const branch = f.git(remote, "rev-parse", "main");
  assert.notEqual(branch, base);
  assert.equal(f.git(remote, "tag", "--list"), "");
  assert.equal(JSON.parse(fs.readFileSync(pending, "utf8")).release.branchConfirmed, true);
  fs.unlinkSync(hook);
  let expectedBranch = branch;
  if (interveningPush) {
    const other = path.join(f.data, "host-b");
    f.git(f.data, "clone", "--quiet", remote, other);
    fs.writeFileSync(path.join(other, "host-b.md"), "Independent rule from host B\n");
    f.git(other, "add", "host-b.md");
    f.git(other, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Host B rules");
    f.git(other, "push", "--quiet", remote, "main");
    expectedBranch = f.git(remote, "rev-parse", "main");
    assert.notEqual(expectedBranch, branch);
  }
  const recovered = sync();
  assert.equal(recovered.publication.pushed, true);
  assert.equal(f.git(remote, "rev-parse", "main"), expectedBranch);
  assert.equal(f.git(f.local, "rev-parse", "main"), expectedBranch);
  assert.equal(recovered.publication.version, partial.publication.version);
  assert.equal(f.git(remote, "rev-parse", `v${recovered.publication.version}^{commit}`), branch);
  assert.equal(fs.existsSync(pending), false);
});

for (const empty of [false, true]) test(`another host's ordinary branch push triggers reconcile and retry (${empty ? "empty" : "existing"} remote)`, async (t) => {
  const f = fixture(t);
  const remote = f.setup("first", empty ? undefined : "Base rules");
  f.configure(remote);
  const config = JSON.parse(fs.readFileSync(f.file, "utf8"));
  config.syncModel.push.enabled = true;
  fs.writeFileSync(f.file, JSON.stringify(config));
  const b = path.join(f.data, "host-b");
  for (const [clone, name] of [[f.local, "host-a"], [b, "host-b"]] as const) {
    if (empty) {
      fs.cpSync(starter, clone, { recursive: true });
      f.git(clone, "init", "--quiet", "-b", "main");
    } else f.git(f.data, "clone", "--quiet", remote, clone);
    fs.writeFileSync(path.join(clone, name + ".md"), "Independent rules from " + name + "\n");
    f.git(clone, "add", "--all");
    f.git(clone, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", name);
  }
  const bHead = f.git(b, "rev-parse", "HEAD");
  const paths = resolvePaths({ homeDir: f.home, evolverHome: f.data });
  const runtime = loadConfig(paths);
  let competingPush = false;
  let refreshed = 0;
  const before = empty ? null : f.git(remote, "rev-parse", "main");
  const deployed = await withPackReconcileLock(paths, async () => {
    recordAppliedRuleChange(runtime, paths, "generation");
    const incomplete = await publishAppliedRuleChangeLocked(runtime, paths, () => false, async () => false);
    assert.equal(incomplete?.pushed, false);
    assert.match(incomplete?.reason ?? "", /application did not complete/);
    assert.equal(empty ? f.git(remote, "for-each-ref") : f.git(remote, "rev-parse", "main"), before ?? "");
    assert.equal(f.git(f.local, "tag", "--list"), "");
    return publishAppliedRuleChangeLocked(runtime, paths, () => {
      if (!competingPush) {
        competingPush = true;
        f.git(b, "push", "--quiet", remote, "main");
      }
      return true;
    }, async () => {
      refreshed++;
      const before = f.git(f.local, "rev-parse", "HEAD");
      const merged = await reconcilePackLocked(runtime, paths, { push: false, reason: "fixture-race" });
      assert.equal(merged.result.status, "merged");
      carryAppliedRuleChange(paths, f.local, before, f.git(f.local, "rev-parse", "HEAD"));
      return true;
    });
  });
  assert.equal(refreshed, 1);
  assert.equal(deployed?.pushed, true, JSON.stringify(deployed));
  assert.equal(f.git(remote, "merge-base", bHead, "main"), bHead);
  for (const host of ["host-a", "host-b"]) assert.match(f.git(remote, "show", `main:${host}.md`), new RegExp(host));
  assert.equal(f.git(remote, "rev-parse", `v${deployed?.version}^{commit}`), f.git(remote, "rev-parse", "main"));
});

test("a tag stolen after the branch push is not moved and publication advances to a matching new version", (t) => {
  const f = fixture(t);
  const remote = f.setup("first", "Baseline");
  f.configure(remote);
  const cfg = JSON.parse(fs.readFileSync(f.file, "utf8"));
  cfg.syncModel.push.enabled = true;
  fs.writeFileSync(f.file, JSON.stringify(cfg));
  f.git(f.data, "clone", "--quiet", remote, f.local);
  const base = f.git(remote, "rev-parse", "main");
  const reserved = "v" + JSON.parse(f.git(f.local, "show", "HEAD:manifest.json")).packVersion;
  fs.writeFileSync(path.join(f.local, localNote), "Applied change\n");
  f.git(f.local, "add", localNote);
  f.git(f.local, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Local release");
  const paths = resolvePaths({ homeDir: f.home, evolverHome: f.data });
  recordAppliedRuleChange(loadConfig(paths), paths, "generation");
  const hook = path.join(remote, "hooks", "post-receive");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\nwhile read old new ref; do\nif test "$ref" = refs/heads/main && ! git show-ref --verify --quiet refs/tags/${reserved}; then\ngit update-ref refs/tags/${reserved} "$old"\nfi\ndone\n`, { mode: 0o755 });
  const result = f.cli("sync");
  assert.equal(result.status, 0, result.stderr);
  const synced = JSON.parse(result.stdout);
  assert.equal(synced.publication.pushed, true, JSON.stringify(synced.publication));
  assert.equal(f.git(remote, "rev-parse", reserved), base);
  const version = JSON.parse(f.git(remote, "show", "main:manifest.json")).packVersion;
  assert.notEqual("v" + version, reserved);
  assert.equal(f.git(remote, "rev-parse", `v${version}^{commit}`), f.git(remote, "rev-parse", "main"));
});

for (const choice of ["keep", "overwrite"] as const) {
  test(`v2 converting to pull-only binds and ${choice === "keep" ? "preserves" : "backs up"} local generation`, (t) => {
    const f = fixture(t);
    const remote = f.setup("first", "Subscribed baseline");
    f.configure(remote);
    f.git(f.data, "clone", "--quiet", remote, f.local);
    const base = f.git(f.local, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(f.local, localNote), "Local generated rules\n");
    f.git(f.local, "add", localNote);
    f.git(f.local, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "chore(pack): evolve daily v1.0.1");
    const local = f.git(f.local, "rev-parse", "HEAD");
    f.git(f.local, "update-ref", "refs/agent-evolver/local-releases/v1.0.1", local);
    const patch = '{"syncModel":{"evolve":{"enabled":false}}}';
    assert.equal(f.cli("config", "--patch", patch).status, 1);
    const show = () => {
      const cmd = f.cli("config", "--patch", patch, "--preview");
      assert.equal(cmd.status, 0, cmd.stderr);
      const preview = JSON.parse(cmd.stdout);
      assert.equal(preview.status, "role-preview");
      assert.equal(preview.confirmRequired, true);
      assert.ok(preview.localGeneration.commits.includes(local));
      return preview.confirmation as string;
    };
    const token = show();
    fs.writeFileSync(path.join(f.local, "staged-rule.md"), "Staged local content\n");
    f.git(f.local, "add", "staged-rule.md");
    fs.writeFileSync(path.join(f.local, "unstaged-rule.md"), "Untracked local content\n");
    const args = ["config", "--patch", patch, "--role-choice", choice];
    const stale = f.cli(...args, "--confirm", token);
    assert.equal(stale.status, 1, stale.stdout);
    assert.match(stale.stderr, /preview.*changed|stale/i);
    assert.equal(f.git(f.local, "rev-parse", "HEAD"), local);
    const applied = f.cli(...args, "--confirm", show());
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).syncModel.evolve.enabled, false);
    assert.equal(f.git(remote, "rev-parse", "main"), base);
    if (choice === "keep") {
      assert.equal(f.git(f.local, "rev-parse", "HEAD"), local);
      assert.equal(f.git(f.local, "show", ":staged-rule.md"), "Staged local content");
      assert.ok(fs.existsSync(path.join(f.local, "unstaged-rule.md")));
    } else {
      assert.equal(f.git(f.local, "rev-parse", "HEAD"), base);
      assert.ok(!fs.existsSync(path.join(f.local, localNote)));
      const root = path.join(f.data, "private", "recovery");
      const [id] = fs.readdirSync(root);
      assert.ok(id);
      const backup = path.join(root, id!, "pack");
      assert.equal(f.git(backup, "rev-parse", "HEAD"), local);
      assert.equal(f.git(backup, "show", ":staged-rule.md"), "Staged local content");
      assert.equal(fs.readFileSync(path.join(backup, "unstaged-rule.md"), "utf8"), "Untracked local content\n");
      const listed = f.cli("recovery", "list", "--json");
      assert.equal(listed.status, 0, listed.stderr);
      assert.ok(JSON.parse(listed.stdout).snapshots.some((item: { id: string; kind: string }) =>
        item.id === id && item.kind === "directory"));
      const exported = path.join(f.root, "restored-checkout");
      const result = f.cli("recovery", "export", id!, exported);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(f.git(exported, "rev-parse", "HEAD"), local);
      assert.equal(f.git(exported, "show", ":staged-rule.md"), "Staged local content");
      assert.equal(fs.readFileSync(path.join(exported, "unstaged-rule.md"), "utf8"), "Untracked local content\n");
      assert.equal(f.git(f.local, "rev-parse", "HEAD"), base);
    }
  });
}

for (const [host, adapter, command] of [
  ["Cage", "antigravity-cli", "agy"], ["Windows", "codex-cli", "codex"],
] as const) {
  test(`${host} config auto-decides a first connection and a fork through its restricted CLI`, async (t) => {
    const f = fixture(t);
    const previousRelDir = process.env.ANTIGRAVITY_CONFIG_REL_DIR;
    delete process.env.ANTIGRAVITY_CONFIG_REL_DIR;
    // Hide the real ~/.gemini/config with an empty host home that differs from paths.homeDir.
    // Equal homes would make isSandboxedHome() false and let connection retries touch real schedulers.
    const hostHome = path.join(f.root, "host-home");
    fs.mkdirSync(hostHome, { recursive: true });
    t.mock.method(os, "homedir", () => hostHome);
    t.after(() => {
      if (previousRelDir === undefined) delete process.env.ANTIGRAVITY_CONFIG_REL_DIR;
      else process.env.ANTIGRAVITY_CONFIG_REL_DIR = previousRelDir;
    });
    const remote = f.setup("first", "Remote independent note");
    const seed = path.join(f.root, "first");
    const note = "semantic-rules.md";
    const commitNote = (dir: string, value: string) => {
      fs.writeFileSync(path.join(dir, note), value + "\n");
      f.git(dir, "add", note);
      f.git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", value);
    };
    commitNote(seed, "Remote independently authored policy");
    f.git(seed, "push", "--quiet", remote, "main");
    f.configure(null);
    const configured = JSON.parse(fs.readFileSync(f.file, "utf8")) as EvolverConfig;
    configured.runner.primary.adapter = adapter;
    configured.runner.fallback = { ...configured.runner.primary, adapter: "claude-cli" };
    fs.writeFileSync(f.file, JSON.stringify(configured));
    fs.cpSync(starter, f.local, { recursive: true });
    fs.writeFileSync(path.join(f.local, note), "Local independently authored policy\n");
    const paths = resolvePaths({ homeDir: f.home, evolverHome: f.data });
    assert.equal(isSandboxedHome(paths), true, "fixture must never reach the host scheduler");
    let calls = 0;
    let reachable = host !== "Windows";
    const failed: string[] = [];
    const execCli: typeof execCliSync = (invoked, args, opts) => {
      if (!reachable) {
        failed.push(invoked);
        throw Object.assign(new Error("simulated child failure"), { status: 23, stderr: "fixture unavailable" });
      }
      calls++;
      assert.equal(invoked, command);
      assert.equal(path.dirname(String(opts?.cwd)), path.join(paths.privateDir, "runner-work"));
      assert.ok(args.includes(adapter === "antigravity-cli" ? "--settings" : "read-only"));
      if (host === "Windows") assert.ok(args.includes("replacement-model"));
      return JSON.stringify({ files: { [note]: "Combined policy for pass " + calls + "\n" } });
    };
    const target = loadSyncModelConfig(paths);
    target.syncModel.push.enabled = true;
    target.syncModel.pull.enabled = true;
    const initial = await connectRuleSource(remote, paths, {
      runnerOptions: { execCli }, ...(host === "Windows" ? { target, persist: false } : {}),
    });
    if (host === "Windows") {
      assert.equal(initial.status, "pending-conflict");
      assert.deepEqual(failed, ["codex", "claude"]);
      assert.equal(loadConfig(paths).pack.remoteUrl, null);
      assert.equal(fs.readFileSync(path.join(f.local, note), "utf8"), "Local independently authored policy\n");
      assert.ok(fs.readdirSync(path.join(paths.privateDir, "recovery")).length);
      const doctor = await runDoctor(loadConfig(paths), paths, { pathEnv: "", skipPushCheck: true });
      assert.match(doctor.checks.find((check) => check.name === "pending-rule-conflicts")?.detail ?? "", /automatic retry/i);
      const repaired = JSON.parse(fs.readFileSync(f.file, "utf8")) as EvolverConfig;
      repaired.runner.primary.model = "replacement-model";
      fs.writeFileSync(f.file, JSON.stringify(repaired));
      reachable = true;
      await syncWithReconciliation(loadConfig(paths), paths, {}, { push: false, reason: "sync", execCli });
      assert.ok(loadConfig(paths).pack.remoteUrl);
      assert.equal(loadConfig(paths).syncModel?.push.enabled, true);
      assert.equal(loadConfig(paths).runner.primary.model, "replacement-model");
    } else assert.equal(initial.status, "connected");
    assert.equal(fs.readFileSync(path.join(f.local, note), "utf8"), "Combined policy for pass 1\n");
    commitNote(f.local, "Local fork change");
    commitNote(seed, "Remote fork change");
    f.git(seed, "push", "--quiet", remote, "main");
    if (host === "Cage") {
      reachable = false;
      const previousHead = f.git(f.local, "rev-parse", "HEAD");
      const pending = await syncWithReconciliation(loadConfig(paths), paths, {}, { push: false, reason: "sync", execCli });
      assert.equal(pending.reconcile?.reason, "ai-conflict-pending");
      assert.deepEqual(failed, ["agy", "claude"]);
      assert.equal(f.git(f.local, "rev-parse", "HEAD"), previousHead);
      assert.ok(f.git(f.local, "for-each-ref", "refs/agent-evolver/recovery/").includes("ai-conflict-pending"));
      reachable = true;
    }
    const merged = await syncWithReconciliation(loadConfig(paths), paths, {}, { push: false, reason: "sync", execCli });
    assert.equal(merged.reconcile?.status, "merged");
    assert.equal(fs.readFileSync(path.join(f.local, note), "utf8"), "Combined policy for pass 2\n");
    assert.equal(calls, 2);
  });
}
