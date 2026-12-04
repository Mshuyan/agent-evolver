import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const unavailableRemote = "https://migration-fixture.invalid/rules.git";
const schedule = { timezone: "Asia/Shanghai", dailyEvolveCron: "17 4 * * *", weeklyEvolveCron: "21 5 * * 6", syncCron: "7 */8 * * *" };
const rows = [
  { remoteUrl: unavailableRemote, autoGitPush: true, mode: "review", tags: false, hooks: true },
  { remoteUrl: unavailableRemote, autoGitPush: false, mode: "auto", tags: true, hooks: false },
  { remoteUrl: null, autoGitPush: false, mode: "review", tags: true, hooks: true },
  { remoteUrl: null, autoGitPush: true, mode: "auto", tags: false, hooks: false },
] as const;

for (const row of rows) test(`legacy migration is inert (remote=${!!row.remoteUrl}, push=${row.autoGitPush})`, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ae-migrate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, "profile");
  const home = path.join(root, "data");
  const localRepo = path.join(home, "pack");
  fs.mkdirSync(localRepo, { recursive: true });
  fs.mkdirSync(profile, { recursive: true });
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    AGENT_EVOLVER_TEST_HOME: profile, AGENT_EVOLVER_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "empty.gitconfig"),
    GIT_TEMPLATE_DIR: "", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: localRepo, env, encoding: "utf8", windowsHide: true });
  git("init", "--quiet", "-b", "rules");
  fs.writeFileSync(path.join(localRepo, "CORE.md"), "Locally applied rules\n");
  git("add", "CORE.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  git("remote", "add", "origin", path.join(root, "unchanged-origin"));
  const refs = git("show-ref");
  const originalGitConfig = fs.readFileSync(path.join(localRepo, ".git", "config"));
  const review = path.join(home, "private", "reviews", "legacy.json");
  fs.mkdirSync(path.dirname(review), { recursive: true });
  fs.writeFileSync(review, '{"status":"unreviewed","legacy":true}\n');
  const task = path.join(profile, "task-definition.xml");
  fs.writeFileSync(task, "<Enabled>false</Enabled>");
  const configFile = path.join(home, "config.json");
  const before = JSON.stringify({
    schemaVersion: 1, pack: { localRepo, remoteUrl: row.remoteUrl, branch: "rules" },
    publish: { autoGitPush: row.autoGitPush, autoGitCommitTag: row.tags, mode: row.mode },
    targets: { syncHooks: row.hooks }, schedule, retainedExtension: { version: 7 },
  }, null, 2) + "\n";
  fs.writeFileSync(configFile, before);
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, "config", ...args], {
    cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 30000,
  });
  const backup = path.join(home, "private", "migration", "config-before-v2.json");
  const view = invoke("--sync-model");
  assert.equal(view.status, 0, view.stderr);
  const expected = { evolve: { enabled: true }, pull: { enabled: Boolean(row.remoteUrl), checkOnOpen: row.hooks },
    push: { enabled: Boolean(row.remoteUrl) && row.autoGitPush } };
  const check = (data: ReturnType<typeof JSON.parse>) => {
    assert.equal(data.schemaVersion, 2);
    assert.deepEqual(data.syncModel, expected);
    assert.equal(data.pack.remoteUrl, row.remoteUrl);
    assert.equal(data.pack.branch, "rules");
    assert.deepEqual(data.pack.credentials, { https: { mode: "system" }, ssh: { mode: "system" } });
    assert.deepEqual(data.schedule, schedule);
    assert.equal(data.publish.mode, row.mode);
    assert.equal(data.publish.autoGitCommitTag, row.tags);
    assert.equal(Object.hasOwn(data.publish, "autoGitPush"), false);
    assert.deepEqual(data.retainedExtension, { version: 7 });
  };
  check(JSON.parse(view.stdout));
  const ambiguous = invoke("--sync-model", "--patch", '{"syncModel":{}}');
  assert.notEqual(ambiguous.status, 0);
  assert.match(ambiguous.stderr, /read-only/);
  assert.equal(fs.readFileSync(configFile, "utf8"), before);
  assert.equal(fs.existsSync(backup), false);
  const changed = invoke("--patch", '{"syncModel":{}}');
  assert.equal(changed.status, 0, changed.stderr);
  check(JSON.parse(fs.readFileSync(configFile, "utf8")));
  assert.equal(fs.readFileSync(backup, "utf8"), before);
  assert.equal(git("show-ref"), refs);
  assert.deepEqual(fs.readFileSync(path.join(localRepo, ".git", "config")), originalGitConfig);
  assert.equal(fs.readFileSync(path.join(localRepo, "CORE.md"), "utf8"), "Locally applied rules\n");
  assert.equal(fs.readFileSync(review, "utf8"), '{"status":"unreviewed","legacy":true}\n');
  assert.equal(fs.readFileSync(task, "utf8"), "<Enabled>false</Enabled>");
  assert.equal(fs.existsSync(path.join(home, "private", "deployments.jsonl")), false);
  assert.equal(fs.existsSync(path.join(home, "private", "runtime.json")), false);
});
