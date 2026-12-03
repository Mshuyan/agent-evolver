import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runDoctor } from "../dist/commands/doctor.js";
import { createDefaultConfig, saveConfig } from "../dist/config.js";
import { checkPackPushReadiness } from "../dist/pack/push-check.js";
import { resolvePaths } from "../dist/paths.js";
import { runGit } from "../dist/utils/git.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const starter = fileURLToPath(new URL("../assets/starter-pack", import.meta.url));
const enable = { publish: { autoGitPush: true } };
const disable = { publish: { autoGitPush: false } };
const forbiddenCli = /\b(?:gh|glab)\b/i;

function fixture(t: TestContext) {
  const temp = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, "evolver-push-check-"));
  const original = Object.entries(process.env).filter(([key]) => /^GIT_/i.test(key));
  for (const [key] of original) delete process.env[key];
  const gitConfig = path.join(home, "gitconfig");
  fs.writeFileSync(gitConfig, "");
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TEMPLATE_DIR: "",
    GIT_AUTHOR_NAME: "Push Fixture", GIT_COMMITTER_NAME: "Push Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key];
    for (const [key, value] of original) process.env[key] = value;
    assert.equal(path.dirname(fs.realpathSync(home)), temp);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const paths = resolvePaths({ homeDir: home, evolverHome: path.join(home, "evolver") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  const repo = paths.defaultPackRepo;
  config.pack.localRepo = repo;
  config.pack.remoteUrl = null;
  config.pack.branch = "main";
  config.publish.autoGitPush = false;
  config.paseo.enabled = "off";
  const git = (cwd: string, ...args: string[]) => runGit(args, { cwd });
  const cli = (...args: string[]) => spawnSync(process.execPath, [cliPath, ...args], {
    cwd: home, encoding: "utf8", timeout: 20_000,
    env: { ...process.env, AGENT_EVOLVER_HOME: paths.evolverHome, AGENT_EVOLVER_TEST_HOME: home },
  });
  const patch = (value: unknown, ...flags: string[]) => cli("config", "--patch", JSON.stringify(value), ...flags);
  function initRepo() {
    fs.cpSync(starter, repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "-c", "core.autocrlf=false", "add", "--all");
    const tree = git(repo, "write-tree");
    const head = git(repo, "commit-tree", tree, "-m", "Pack fixture");
    git(repo, "update-ref", "refs/heads/main", head);
    return { tree, head };
  }
  function initRemote() {
    const remote = path.join(home, "remote.git");
    git(home, "init", "--bare", "-b", "main", remote);
    config.pack.remoteUrl = remote;
    return remote;
  }
  return { config, paths, home, repo, git, cli, patch, initRepo, initRemote };
}

test("push config gate preserves config on no remote, can be bypassed, and never blocks disabling", (t) => {
  const { config, paths, cli, patch, initRepo } = fixture(t);
  initRepo();
  saveConfig(paths, config);
  const before = fs.readFileSync(paths.configFile, "utf8");
  const check = cli("config", "--check-push");
  assert.equal(check.status, 1, check.stderr);
  assert.equal(JSON.parse(check.stdout).code, "no_remote");
  const rejected = patch(enable);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /尚未配置远端规则仓库/);
  assert.equal(fs.readFileSync(paths.configFile, "utf8"), before);
  const bypassed = patch(enable, "--no-verify-push");
  assert.equal(bypassed.status, 0, bypassed.stderr);
  assert.equal(JSON.parse(fs.readFileSync(paths.configFile, "utf8")).publish.autoGitPush, true);
  assert.equal(patch(enable, "--verify-push").status, 1);
  const disabled = patch(disable, "--verify-push");
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(JSON.parse(fs.readFileSync(paths.configFile, "utf8")).publish.autoGitPush, false);
});

test("capabilities returns just the read-only contract and rejects mutations or a push check", (t) => {
  const { paths, cli } = fixture(t);
  const result = cli("config", "--capabilities");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, capabilities: { checkPush: true, verifyPush: true, syncModel: 1 } });
  assert.equal(fs.existsSync(paths.evolverHome), false);
  for (const flags of [
    ["save"], ["--patch", JSON.stringify(enable)], ["--set", "publish.autoGitPush=true"],
    ["--reload-scheduler"], ["--check-push"],
  ]) {
    const rejected = cli("config", "--capabilities", ...flags);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stderr, /--capabilities.*read-only/);
    assert.equal(fs.existsSync(paths.evolverHome), false);
  }
});

test("bare Git dry-run uses the named branch, skips pre-push hooks, and never updates the remote", (t) => {
  const { config, paths, repo, git, patch, initRepo, initRemote } = fixture(t);
  const { head, tree } = initRepo();
  const remote = initRemote();
  const hooks = path.join(repo, ".git", "hooks");
  const marker = path.join(repo, ".git", "pre-push-ran");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, "pre-push"),
    "#!/bin/sh\n: > .git/pre-push-ran\nexit 1\n", { mode: 0o755 });
  assert.throws(() => git(repo, "push", "--dry-run", remote, "HEAD:refs/heads/main"));
  assert.equal(fs.existsSync(marker), true);
  fs.unlinkSync(marker);

  saveConfig(paths, config);
  const result = checkPackPushReadiness(config, paths);
  assert.equal(result.code, "ok", result.detail);
  assert.match(result.detail, /dry-run/i);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(git(remote, "for-each-ref", "--format=%(refname)"), "");
  const saved = patch(enable);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(JSON.parse(fs.readFileSync(paths.configFile, "utf8")).publish.autoGitPush, true);

  git(remote, "fetch", "--no-tags", "--", repo, "refs/heads/main:refs/heads/main");
  const other = git(repo, "commit-tree", tree, "-m", "Unrelated current branch");
  git(repo, "update-ref", "refs/heads/other", other);
  git(repo, "symbolic-ref", "HEAD", "refs/heads/other");
  assert.equal(checkPackPushReadiness(config, paths).code, "ok");
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), head);

  const ahead = git(remote, "commit-tree", tree, "-p", head, "-m", "Remote advanced");
  git(remote, "update-ref", "refs/heads/main", ahead);
  const behind = checkPackPushReadiness(config, paths);
  assert.equal(behind.ok, true, behind.detail);
  assert.equal(behind.code, "ok_behind", behind.detail);
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), ahead);
  assert.equal(fs.existsSync(marker), false);
});

test("doctor only probes enabled auto-push and downgrades push failure to a warning", async (t) => {
  const { config, paths, initRepo, initRemote } = fixture(t);
  initRepo();
  const opts = { runnerTimeoutMs: 1000 };
  const off = await runDoctor(config, paths, opts);
  assert.equal(off.checks.some(({ name }) => name === "pack-push"), false);
  config.publish.autoGitPush = true;
  const failed = await runDoctor(config, paths, opts);
  const warn = failed.checks.find(({ name }) => name === "pack-push");
  assert.equal(warn?.status, "warn");
  assert.doesNotMatch(warn?.detail ?? "", forbiddenCli);
  assert.equal(failed.ok, true, JSON.stringify(failed.checks.filter(({ status }) => status === "fail")));
  initRemote();
  const passed = await runDoctor(config, paths, opts);
  assert.equal(passed.checks.find(({ name }) => name === "pack-push")?.status, "ok");
  assert.equal(passed.ok, true);
});

test("push errors are classified across transports without returning credentials or platform CLI suggestions", (t) => {
  const { config, paths, initRepo } = fixture(t);
  initRepo();
  const http = "https://fixture-user:fixture-pass@git.example.invalid/ghp_fixturePathSecret/rules.git?access_token=secret-query";
  const ssh = "git@git.example.invalid:team/rules.git";
  const auth = "Authorization: Bearer secret-bearer";
  const cases = [
    { code: "auth_required", remote: http, stderr: "could not read Username: terminal prompts disabled" },
    { code: "auth_required", remote: ssh, stderr: "Permission denied (publickey)" },
    { code: "host_key", remote: ssh, stderr: "Host key verification failed" },
    { code: "permission_denied", remote: http, stderr: "The requested URL returned error: 403" },
    { code: "timeout", remote: ssh, stderr: "", processCode: "ETIMEDOUT" },
    { code: "network", remote: http, stderr: "Could not resolve host: git.example.invalid" },
    { code: "error", remote: http, stderr: "Unknown helper error with raw-secret-from-helper" },
  ];
  for (const c of cases) {
    config.pack.remoteUrl = c.remote;
    const result = checkPackPushReadiness(config, paths, {
      runPushDryRun: ({ env, refspec }) => {
        assert.equal(env.GIT_TERMINAL_PROMPT, "0");
        assert.equal(env.GCM_INTERACTIVE, "never");
        assert.equal(refspec, "refs/heads/main:refs/heads/main");
        throw Object.assign(new Error(auth), { code: c.processCode, stderr: c.stderr + "\n" + http });
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, c.code, result.detail);
    assert.equal(result.protocol, c.remote === ssh ? "ssh" : "https");
    assert.doesNotMatch(JSON.stringify(result), /fixture-user|fixture-pass|fixturePathSecret|secret-query|secret-bearer|raw-secret-from-helper/);
    assert.doesNotMatch(result.detail + (result.guidance ?? ""), forbiddenCli);
  }
});

test("origin push endpoint and early repository failures have accurate sanitized results", (t) => {
  const { config, paths, repo, git, initRepo } = fixture(t);
  config.pack.remoteUrl = "https://fixture-user:fixture-pass@git.example.invalid/private.git";
  const missingRepo = checkPackPushReadiness(config, paths);
  assert.equal(missingRepo.code, "no_repo");
  assert.doesNotMatch(JSON.stringify(missingRepo), /fixture-user|fixture-pass/);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  assert.equal(checkPackPushReadiness(config, paths).code, "no_commits");
  initRepo();
  config.pack.remoteUrl = null;
  git(repo, "remote", "add", "origin", "https://read.example.invalid/rules.git");
  git(repo, "remote", "set-url", "--push", "origin", "git.example.invalid:team/rules.git");
  const probed = checkPackPushReadiness(config, paths, {
    runPushDryRun: ({ destination }) => assert.equal(destination, "origin"),
  });
  assert.equal(probed.ok, true, probed.detail);
  assert.equal(probed.protocol, "ssh");
  assert.equal(probed.remoteDisplay, "git.example.invalid:team/rules.git");
});
