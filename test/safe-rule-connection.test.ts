import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

const cliPath = path.resolve("dist/cli.js");
const starter = path.resolve("assets/starter-pack");
const localNote = "local-rules.md";
const remoteNote = "remote-rules.md";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-safe-connection-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), data = path.join(root, "data");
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
  const cli = (...args: string[]) => spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 180_000,
  });
  return { root, home, local, data, file, setup, git, configure, cli };
}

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
