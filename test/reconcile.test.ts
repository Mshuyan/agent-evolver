import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createDefaultConfig, saveConfig } from "../dist/config.js";
import { applyGlobalReview, runEvolve } from "../dist/evolve/evolver.js";
import { lintPack } from "../dist/pack/lint.js";
import { prependChangelogEntry, readManifest, writeManifest } from "../dist/pack/manifest.js";
import { resolvePaths } from "../dist/paths.js";
import { reconcilePack, type ReconcileResult } from "../dist/sync/reconcile.js";
import { listPackRecoveries, prunePackRecoveries } from "../dist/sync/recovery.js";
import { subscribePack, syncWithReconciliation } from "../dist/sync/syncer.js";
import { gitCommitAll, gitHeadHash, gitInit, gitPush, gitTag, gitTagExists, runGit } from "../dist/utils/git.js";

const core = "CORE.md";
const skill = "skills/methodology-verification/SKILL.md";
const otherSkill = "skills/methodology-diagnosis/SKILL.md";
const marker = "# Test rules";
const options = { reason: "test", push: false };
const noModel = () => assert.fail("deterministic reconciliation must not call a runner");

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-reconcile-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gitEnv = {
    GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file", GIT_TEMPLATE_DIR: "",
  };
  const restore = new Map(Object.keys(gitEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, gitEnv);
  t.after(() => {
    for (const [key, previous] of restore) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
  const upstream = path.join(root, "upstream");
  const remote = path.join(root, "remote.git");
  fs.cpSync(path.resolve("assets/starter-pack"), upstream, { recursive: true });
  put(upstream, ".gitignore", "ignored.txt\n");
  put(upstream, "paragraphs.md", "# Notes\n\nfirst\n\nsecond\n\nthird\n\nfourth\n\nfifth\n");
  put(upstream, "conflict.txt", "base line\n");
  gitInit(upstream);
  gitCommitAll(upstream, "seed");
  gitTag(upstream, "v1.0.0", "seed");
  runGit(["init", "--bare", "-b", "main", remote], { cwd: root });
  gitPush(upstream, "main", "v1.0.0", remote);
  const paths = resolvePaths({ homeDir: path.join(root, "home"), evolverHome: path.join(root, "data") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.targets.enabled = ["shared-agents", "claude"];
  config.targets.syncHooks = false;
  config.runner.primary = { adapter: "mock", model: "fixture", timeoutSeconds: 5 };
  subscribePack(remote, config, paths);
  const local = config.pack.localRepo;
  put(local, "ignored.txt", "keep ignored bytes\r\n");
  function publish(repo: string, version: string, note: string, tag = true) {
    writeManifest(repo, { ...readManifest(repo), packVersion: version, changelogSummary: note });
    prependChangelogEntry(path.join(repo, "CHANGELOG.md"), version, "2026-12-02", [note]);
    gitCommitAll(repo, note);
    if (tag) gitTag(repo, "v" + version, note);
    if (repo === upstream) gitPush(upstream, "main", tag ? "v" + version : undefined, remote);
  }
  function cli(...args: string[]) {
    const res = spawnSync(process.execPath, [path.resolve("dist/cli.js"), ...args], {
      env: { ...process.env, AGENT_EVOLVER_HOME: paths.evolverHome, AGENT_EVOLVER_TEST_HOME: paths.homeDir },
      encoding: "utf8", timeout: 90_000, windowsHide: true,
    });
    assert.equal(res.status, 0, res.stderr || String(res.error));
    return JSON.parse(res.stdout) as { skipped: boolean; reason?: string; reconcile?: ReconcileResult };
  }
  return { local, remote, upstream, paths, config, root, publish, cli };
}

function put(repo: string, file: string, text: string) {
  const dest = path.join(repo, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text);
}

const get = (repo: string, file: string) => fs.readFileSync(path.join(repo, file), "utf8");
const append = (repo: string, file: string, text: string) => put(repo, file, get(repo, file) + text);
const head = (repo: string) => gitHeadHash(repo);
const status = (cwd: string) => runGit(["--no-optional-locks", "status", "--porcelain=v1", "--ignored"], { cwd });
const blob = (cwd: string, object: string) => execFileSync("git", ["cat-file", "blob", object], { cwd, windowsHide: true });
const savedRef = (warnings: string[] = []) => {
  const ref = warnings.join("\n").match(/refs\/agent-evolver\/recovery\/[^\s，。]+/)?.[0];
  assert.ok(ref, warnings.join("\n"));
  assert.match(warnings.join("\n"), /已自动/);
  return ref;
};

function snapshot(cwd: string) {
  const tree = (dir: string): unknown[] => fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.name !== ".git")
    .map((entry) => [entry.name, entry.isDirectory() ? tree(path.join(dir, entry.name)) : fs.readFileSync(path.join(dir, entry.name))]);
  return {
    head: head(cwd), branch: runGit(["symbolic-ref", "HEAD"], { cwd }), status: status(cwd), tree: tree(cwd),
    refs: runGit(["for-each-ref", "--format=%(refname) %(objectname)"], { cwd }),
    index: fs.readFileSync(path.join(cwd, ".git", "index")),
  };
}

function conflict(f: ReturnType<typeof fixture>) {
  put(f.local, "conflict.txt", "local line\n");
  put(f.upstream, "conflict.txt", "remote line\n");
  f.publish(f.local, "1.1.0", "Local conflicting release");
  f.publish(f.upstream, "1.2.0", "Remote conflicting release");
}

test("fast-forwards and imports tags, then pushes an ahead branch only when enabled", async (t) => {
  const f = fixture(t);
  append(f.upstream, skill, "\nRemote skills improvement.\n");
  f.publish(f.upstream, "1.2.0", "Remote release");
  const ff = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(ff.status, "fast-forward", JSON.stringify(ff));
  assert.equal(ff.version, "1.2.0");
  assert.equal(head(f.local), head(f.remote));
  assert.equal(gitTagExists(f.local, "v1.2.0"), true);
  assert.equal(get(f.local, "ignored.txt"), "keep ignored bytes\r\n");
  append(f.local, skill, "\nLocal skills improvement.\n");
  f.publish(f.local, "1.2.1", "Local release");
  const before = snapshot(f.local);
  assert.deepEqual(await reconcilePack(f.config, f.paths, { ...options, push: true, mockHandler: noModel }),
    { status: "ahead", aiMergedFiles: [], autoMergedFiles: [], pushed: false, warnings: [] });
  assert.notEqual(head(f.local), head(f.remote));
  assert.deepEqual(snapshot(f.local), before);
  f.config.publish.autoGitPush = true;
  const pushed = await reconcilePack(f.config, f.paths, { ...options, push: true, mockHandler: noModel });
  assert.equal(pushed.status, "ahead", JSON.stringify(pushed));
  assert.equal(pushed.pushed, true, JSON.stringify(pushed));
  assert.equal(head(f.local), head(f.remote));
  assert.equal(gitTagExists(f.remote, "v1.2.1"), true);
});

test("merges different files linearly, retains changelog entries and allocates above both tag sets", async (t) => {
  const f = fixture(t);
  const original = head(f.local)!;
  append(f.local, skill, "\nLocal release note.\n");
  append(f.upstream, otherSkill, "\nRemote release note.\n");
  f.publish(f.local, "1.1.0", "Local changelog entry");
  f.publish(f.upstream, "1.2.0", "Remote changelog entry");
  gitTag(f.local, "v2.0.0");
  gitTag(f.upstream, "v2.1.0", "Reserve remote number");
  gitPush(f.upstream, "main", "v2.1.0", f.remote);
  const remoteBefore = head(f.remote);
  const localBefore = head(f.local);
  f.config.publish.autoGitPush = true;
  const outcome = await syncWithReconciliation(f.config, f.paths, { quiet: true },
    { ...options, push: true, mockHandler: noModel });
  assert.equal(outcome.reconcile?.status, "merged", JSON.stringify(outcome));
  assert.equal(outcome.version, "2.1.1");
  assert.deepEqual(outcome.reconcile.aiMergedFiles, []);
  assert.ok(outcome.reconcile.autoMergedFiles.includes(skill));
  assert.equal(outcome.reconcile.pushed, true);
  assert.equal(runGit(["rev-list", "--parents", "-1", "HEAD"], { cwd: f.local }), head(f.local) + " " + remoteBefore);
  assert.equal(head(f.local), head(f.remote));
  assert.equal(runGit(["merge-base", localBefore!, "HEAD"], { cwd: f.local }), original);
  assert.equal(gitTagExists(f.local, "v2.0.0"), true);
  assert.equal(gitTagExists(f.remote, "v2.0.0"), false);
  assert.equal(gitTagExists(f.remote, "v2.1.1"), true);
  assert.match(get(f.local, "CHANGELOG.md"), /合并本机 v1\.1\.0 与仓库 v1\.2\.0[\s\S]*Remote changelog entry[\s\S]*Local changelog entry/);
  assert.match(get(f.paths.sharedAgentsSkillsDir, "methodology-verification/SKILL.md"), /Local release note/);
  assert.match(get(f.paths.sharedAgentsSkillsDir, "methodology-diagnosis/SKILL.md"), /Remote release note/);
});

test("Git merges non-overlapping edits in the same file without the runner", async (t) => {
  const f = fixture(t);
  put(f.local, "paragraphs.md", get(f.local, "paragraphs.md").replace("first", "local first"));
  put(f.upstream, "paragraphs.md", get(f.upstream, "paragraphs.md").replace("fifth", "remote fifth"));
  f.publish(f.local, "1.1.0", "Local");
  f.publish(f.upstream, "1.2.0", "Remote");
  const merged = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(merged.status, "merged", JSON.stringify(merged));
  assert.deepEqual(merged.aiMergedFiles, []);
  assert.ok(merged.autoMergedFiles.includes("paragraphs.md"));
  assert.match(get(f.local, "paragraphs.md"), /local first[\s\S]*remote fifth/);
});

test("acceptance: one bundle resolves colliding principle IDs and related files, retrying an invalid envelope", async (t) => {
  const f = fixture(t);
  const base = readManifest(f.local);
  const baseCore = get(f.local, core);
  const card = (id: string, title: string) => [
    "### " + id + " " + title, "- **触发**：遇到相关任务时。", "- **动作**：核对实际证据。",
    "- **反模式**：不要跳过核对。", "- **自检**：是否完成核对？", "",
  ].join("\n");
  const entry = (title: string) => ({ ...base.principles[0]!, id: "P-VERF-42", title, domain: "verification" });
  const local = entry("本机核对规则");
  const remote = entry("远端核对规则");
  for (const [repo, principal, contents] of [[f.local, local, "Local evidence"], [f.upstream, remote, "Remote evidence"]] as const) {
    put(repo, core, baseCore + "\n" + card(principal.id, principal.title));
    put(repo, "conflict.txt", contents + "\n");
    writeManifest(repo, { ...base, principles: [...base.principles, principal] });
    f.publish(repo, "1.0.1", contents);
  }
  const before = snapshot(f.local);
  const renamed = { ...local, id: "P-VERF-43" };
  const mockFiles = {
    [core]: baseCore + "\n" + card(remote.id, remote.title) + "\n" + card(renamed.id, renamed.title),
    "conflict.txt": "Local evidence and remote evidence.\n",
    "manifest.json": JSON.stringify({ ...base, principles: [...base.principles, remote, renamed],
      packVersion: "ignored", updatedAt: "ignored", changelogSummary: "ignored" }),
  };
  const prompts: string[] = [];
  const merged = await reconcilePack(f.config, f.paths, { ...options, mockHandler(prompt) {
    prompts.push(prompt);
    const during = snapshot(f.local);
    assert.deepEqual({ ...during, refs: during.refs.split("\n").filter((line) => !line.startsWith("refs/agent-evolver/fetch/")).join("\n") }, before);
    if (prompts.length === 1) return JSON.stringify({ files: { ...mockFiles, "unexpected.md": "do not write" } });
    if (prompts.length === 2) return JSON.stringify({ files: { ...mockFiles, "manifest.json": '{ "principles": [] }' } });
    return "Result\n```json\n" + JSON.stringify({ files: mockFiles }) + "\n```";
  } });
  assert.equal(merged.status, "merged", JSON.stringify(merged));
  assert.deepEqual(merged.aiMergedFiles, [core, "conflict.txt", "manifest.json"]);
  assert.equal(prompts.length, 3, "each attempt must send all three paths in one call");
  assert.match(prompts[0]!, /principles\.P-VERF-42/);
  assert.match(prompts[1]!, /Previous attempt failed: .*unexpected/i);
  assert.match(prompts[2]!, /Previous attempt failed: .*manifest/i);
  const applied = readManifest(f.local);
  assert.equal(applied.packVersion, "1.0.2");
  assert.notEqual(applied.updatedAt, "ignored");
  assert.notEqual(applied.changelogSummary, "ignored");
  assert.deepEqual(applied.principles, [...base.principles, remote, renamed]);
  assert.equal(lintPack(f.local).ok, true);
  assert.ok(!fs.existsSync(path.join(f.local, "unexpected.md")));
});

test("acceptance: same-version changelog retains remote section and carries distinct local bullets into merge entry", async (t) => {
  const f = fixture(t);
  const notes = (repo: string, detail: string) => {
    prependChangelogEntry(path.join(repo, "CHANGELOG.md"), "1.0.1", "2026-12-02", ["Shared bullet", detail]);
    f.publish(repo, "1.0.1", detail);
  };
  notes(f.local, "Local unique bullet\n  Additional local context.");
  notes(f.upstream, "Remote unique bullet");
  const merged = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(merged.status, "merged", JSON.stringify(merged));
  const log = get(f.local, "CHANGELOG.md");
  assert.equal((log.match(/^## \[1\.0\.1\]/gm) ?? []).length, 1);
  assert.equal((log.match(/Shared bullet/g) ?? []).length, 1);
  assert.match(log, /## \[1\.0\.2\][\s\S]*本机 v1\.0\.1 的改动[\s\S]*Local unique bullet[\s\S]*Additional local context[\s\S]*## \[1\.0\.1\][\s\S]*Remote unique bullet/);
});

test("acceptance: identical metadata does not hide a collision between newly added principle bodies", async (t) => {
  const f = fixture(t);
  const base = readManifest(f.local);
  const baseCore = get(f.local, core);
  const entry = { ...base.principles[0]!, id: "P-VERF-42", title: "核对证据", domain: "verification" };
  const card = (id: string, detail: string) =>
    "\n### " + id + " 核对证据\n- **触发**：交付前。\n- **动作**：" + detail +
    "\n- **反模式**：不要跳过验证。\n- **自检**：是否完成核对？\n";
  put(f.local, core, baseCore + card(entry.id, "核对本机记录。"));
  put(f.upstream, core, baseCore + card(entry.id, "核对仓库记录。"));
  for (const repo of [f.local, f.upstream]) {
    writeManifest(repo, { ...base, principles: [...base.principles, entry] });
    f.publish(repo, "1.0.1", "Conflicting new card");
  }
  const renamed = { ...entry, id: "P-VERF-43" };
  const merged = await reconcilePack(f.config, f.paths, { ...options, mockHandler: () => JSON.stringify({
    type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ files: {
      [core]: baseCore + card(entry.id, "核对仓库记录。") + card(renamed.id, "核对本机记录。"),
      "manifest.json": JSON.stringify({ ...base, principles: [...base.principles, entry, renamed] }),
    } }) },
  }) });
  assert.equal(merged.status, "merged", JSON.stringify(merged));
  assert.deepEqual(merged.aiMergedFiles, [core, "manifest.json"]);
  assert.deepEqual(readManifest(f.local).principles.slice(-2), [entry, renamed]);
  assert.equal(lintPack(f.local).ok, true);
});

test("CLI --if-stale never fetches inside TTL and resolves a real conflict once stale", (t) => {
  const f = fixture(t);
  const response = path.join(f.root, "mock-response.json");
  const trace = path.join(f.root, "git.trace");
  fs.writeFileSync(response, JSON.stringify({ files: { "conflict.txt": "local and remote\n" } }));
  f.config.runner.primary.mockResponsePath = response;
  saveConfig(f.paths, f.config);
  assert.equal(f.cli("sync").reconcile?.status, "up-to-date");
  const savedTrace = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  t.after(() => { if (savedTrace === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = savedTrace; });
  assert.equal(f.cli("sync", "--if-stale").reason, "ttl-fresh");
  conflict(f);
  const localRepair = f.cli("sync", "--if-stale");
  assert.equal(localRepair.skipped, false);
  assert.equal(localRepair.reconcile, undefined);
  assert.equal(f.cli("sync", "--dry-run").reconcile, undefined);
  assert.equal(f.cli("sync", "--no-pull").reconcile, undefined);
  assert.doesNotMatch(fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "", /built-in: git fetch /);
  const state = JSON.parse(fs.readFileSync(f.paths.syncStateFile, "utf8"));
  fs.writeFileSync(f.paths.syncStateFile, JSON.stringify({ ...state, lastCheckedAt: "2000-01-01T00:00:00Z" }));
  const merged = f.cli("sync", "--if-stale").reconcile;
  assert.equal(merged?.status, "merged", JSON.stringify(merged));
  assert.deepEqual(merged.aiMergedFiles, ["conflict.txt"]);
  assert.equal(get(f.local, "conflict.txt"), "local and remote\n");
});

test("a failed validation feeds back into a retry, and concurrent callers do not repeat the merge", async (t) => {
  const f = fixture(t);
  conflict(f);
  const prompts: string[] = [];
  const runner = (prompt: string) => {
    prompts.push(prompt);
    return JSON.stringify({ files: { "conflict.txt": prompts.length === 1
      ? "<<<<<<< LEFT\n=======\n>>>>>>> RIGHT\n" : "Both sides\n" } });
  };
  const outcomes = await Promise.all([1, 2].map(() => reconcilePack(f.config, f.paths, { ...options, mockHandler: runner })));
  assert.deepEqual(outcomes.map((r) => r.status), ["merged", "ahead"]);
  assert.deepEqual(outcomes[0]!.aiMergedFiles, ["conflict.txt"]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /"path":"conflict\.txt","base":"base line\\n","local":"local line\\n","remote":"remote line\\n"/);
  assert.match(prompts[1]!, /Previous attempt failed: .*conflict markers/);
  assert.equal(lintPack(f.local).ok, true);
});

for (const failure of ["markers", "empty", "prose", "lint"] as const) {
  test("three " + failure + " failures leave exact Git and worktree state; next stale check retries", async (t) => {
    const f = fixture(t);
    const output = (repo: string, text: string) => put(repo, core, get(repo, core) + "\n" + text + "\n");
    output(f.local, "Local note");
    output(f.upstream, "Remote note");
    f.publish(f.local, "1.3.0", "Local colliding version");
    f.publish(f.upstream, "1.3.0", "Remote colliding version");
    const before = snapshot(f.local);
    const prompts: string[] = [];
    const mockHandler = (prompt: string) => {
      prompts.push(prompt);
      if (failure === "prose") return 'Explanation\n{"content":"text"}';
      return JSON.stringify({ files: { [core]: failure === "lint" ? marker : failure === "empty" ? "" : "<<<<<<< conflict\n" } });
    };
    const failed = await syncWithReconciliation(f.config, f.paths, { quiet: true }, { ...options, mockHandler });
    assert.equal(failed.reconcile?.status, "failed", JSON.stringify(failed));
    assert.equal(prompts.length, 3);
    assert.match(prompts[2]!, /Previous attempt failed:/);
    assert.deepEqual(snapshot(f.local), before);
    const recovered = await syncWithReconciliation(f.config, f.paths, { quiet: true, ifStale: true },
      { ...options, mockHandler: () => JSON.stringify({ files: { [core]: get(f.local, core) + "Remote note\n" } }) });
    assert.equal(recovered.reconcile?.status, "merged", JSON.stringify(recovered));
    assert.equal(recovered.version, "1.3.1");
    assert.equal(gitTagExists(f.local, "v1.3.0"), false);
    assert.equal((await syncWithReconciliation(f.config, f.paths, { quiet: true }, options)).reconcile?.status, "ahead");
  });
}

test("an unavailable runner and a deterministic lint failure preserve all local state", async (t) => {
  const f = fixture(t);
  conflict(f);
  const before = snapshot(f.local);
  const failed = await reconcilePack(f.config, f.paths, options);
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.match(failed.warnings.join("\n"), /runner/);
  assert.deepEqual(snapshot(f.local), before);
  // Independent changes can still violate pack invariants, without being AI conflicts.
  put(f.local, "conflict.txt", "remote line\n");
  gitCommitAll(f.local, "Resolve fixture conflict independently");
  put(f.upstream, core, marker);
  gitCommitAll(f.upstream, "Invalid remote core");
  gitPush(f.upstream, "main", undefined, f.remote);
  const invalid = snapshot(f.local);
  let called = 0;
  const lint = await reconcilePack(f.config, f.paths, { ...options, mockHandler(prompt) {
    assert.deepEqual(snapshot(f.local).tree, invalid.tree);
    assert.match(prompt, /failed lint/i);
    called++;
    const text = get(f.local, core);
    return JSON.stringify({ files: { [core]: text, "manifest.json": get(f.local, "manifest.json") } });
  } });
  assert.equal(lint.status, "merged", JSON.stringify(lint));
  assert.ok(called > 0);
  assert.equal(lintPack(f.local).ok, true);
});

test("a local ref lock fails after candidate writes and restores branch, index, files and tags", async (t) => {
  const f = fixture(t);
  append(f.local, skill, "\nLocal skill.\n");
  append(f.upstream, otherSkill, "\nRemote skill.\n");
  f.publish(f.local, "1.3.0", "Local version");
  f.publish(f.upstream, "1.3.0", "Remote version");
  const refLock = path.join(f.local, ".git", "refs", "heads", "main.lock");
  fs.writeFileSync(refLock, "held");
  try {
    const before = snapshot(f.local);
    const failed = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
    assert.equal(failed.status, "failed", JSON.stringify(failed));
    assert.match(failed.warnings.join("\n"), /cannot lock ref|main\.lock/);
    assert.deepEqual(snapshot(f.local), before);
  } finally {
    fs.unlinkSync(refLock);
  }
});

test("A2: dirty checkout is saved and unrelated histories reconcile as two-way input", async (t) => {
  const f = fixture(t);
  const previous = get(f.local, "conflict.txt");
  put(f.local, "conflict.txt", "uncommitted\n");
  const healed = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(healed.status, "ahead", JSON.stringify(healed));
  assert.equal(get(f.local, "conflict.txt"), "uncommitted\n");
  assert.deepEqual(blob(f.local, savedRef(healed.warnings) + ":conflict.txt"), Buffer.from("uncommitted\n"));
  const ref = runGit(["rev-parse", "HEAD^{tree}"], { cwd: f.upstream });
  const unrelated = runGit(["-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit-tree", ref, "-m", "Unrelated"], { cwd: f.upstream });
  runGit(["push", f.remote, "+" + unrelated + ":refs/heads/main"], { cwd: f.upstream });
  const clean = snapshot(f.local);
  const recovered = await reconcilePack(f.config, f.paths, { ...options, mockHandler(prompt) {
    assert.match(prompt, /"path":"conflict\.txt","base":null/);
    return JSON.stringify({ files: { "conflict.txt": previous + "uncommitted\n" } });
  } });
  assert.equal(recovered.status, "merged", JSON.stringify(recovered));
  assert.equal(runGit(["rev-parse", "HEAD^"], { cwd: f.local }), unrelated);
  assert.equal(runGit(["rev-parse", savedRef(recovered.warnings) + "^"], { cwd: f.local }), clean.head);
  assert.equal(get(f.local, "conflict.txt"), previous + "uncommitted\n");
});

test("A2: detached edits self-heal with exact worktree and staged bytes anchored in recovery", async (t) => {
  const f = fixture(t);
  runGit(["checkout", "--detach"], { cwd: f.local });
  const original = head(f.local);
  append(f.local, skill, "\nStaged manual guidance.\n");
  runGit(["add", "--", skill], { cwd: f.local });
  const stagedOid = runGit(["rev-parse", ":" + skill], { cwd: f.local });
  append(f.local, skill, "\nUnstaged manual guidance.\n");
  const before = get(f.local, skill);
  put(f.local, "new-notes.md", "Untracked manual guidance.\n");
  append(f.upstream, otherSkill, "\nNew remote guidance.\n");
  f.publish(f.upstream, "1.2.0", "Remote release");
  const synced = await syncWithReconciliation(f.config, f.paths, { quiet: true }, { ...options, mockHandler: noModel });
  assert.equal(synced.reconcile?.status, "merged", JSON.stringify(synced));
  const ref = synced.warnings?.join("\n").match(/refs\/agent-evolver\/recovery\/[^\s，。]+/)?.[0];
  assert.ok(ref);
  assert.match(synced.warnings!.join("\n"), /已自动/);
  assert.equal(runGit(["rev-parse", ref + "^"], { cwd: f.local }), original);
  assert.deepEqual(blob(f.local, ref + ":" + skill), Buffer.from(before));
  assert.deepEqual(blob(f.local, ref + ":new-notes.md"), Buffer.from("Untracked manual guidance.\n"));
  const metadata = ref.replace("/recovery/", "/recovery-data/");
  assert.equal(runGit(["rev-parse", metadata + ":staged/" + stagedOid], { cwd: f.local }), stagedOid);
  assert.equal(runGit(["branch", "--show-current"], { cwd: f.local }), "main");
  assert.equal(get(f.local, skill), before);
  assert.match(get(f.paths.sharedAgentsSkillsDir, "methodology-verification/SKILL.md"), /Unstaged manual guidance/);
  assert.match(get(f.paths.sharedAgentsSkillsDir, "methodology-diagnosis/SKILL.md"), /New remote guidance/);
});

test("A2: hidden edits are preserved, recovery list and restore replay a new release, and old refs expire together", async (t) => {
  const f = fixture(t);
  runGit(["update-index", "--skip-worktree", skill], { cwd: f.local });
  runGit(["update-index", "--assume-unchanged", otherSkill], { cwd: f.local });
  append(f.local, skill, "\nHidden local verification.\n");
  append(f.local, otherSkill, "\nHidden local diagnosis.\n");
  fs.writeFileSync(path.join(f.local, "ignored.txt"), Buffer.from([0, 1, 2, 255]));
  const healed = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(healed.status, "ahead", JSON.stringify(healed));
  const ref = savedRef(healed.warnings);
  assert.deepEqual(blob(f.local, ref + ":" + skill), fs.readFileSync(path.join(f.local, skill)));
  assert.deepEqual(blob(f.local, ref + ":" + otherSkill), fs.readFileSync(path.join(f.local, otherSkill)));
  const data = ref.replace("/recovery/", "/recovery-data/");
  const meta = JSON.parse(runGit(["show", data + ":snapshot.json"], { cwd: f.local }));
  assert.deepEqual(blob(f.local, data + ":" + meta.privateFiles["worktree/ignored.txt"]), Buffer.from([0, 1, 2, 255]));
  saveConfig(f.paths, f.config);
  const response = f.cli("recovery", "list", "--json") as unknown as { snapshots: Array<{ id: string; ref: string; files: string[] }> };
  assert.equal(response.snapshots[0]?.ref, ref);
  assert.ok(response.snapshots[0]?.files.includes(skill));
  put(f.local, skill, get(f.local, skill).replace("Hidden local verification.", "Later release change."));
  f.publish(f.local, "1.1.0", "Later release");
  const restored = f.cli("recovery", "restore", response.snapshots[0]!.id);
  assert.equal(restored.reconcile?.status, "ahead", JSON.stringify(restored));
  assert.equal(readManifest(f.local).packVersion, "1.1.1");
  assert.match(get(f.paths.sharedAgentsSkillsDir, "methodology-verification/SKILL.md"), /Hidden local verification/);
  const old = (Date.now() - 31 * 86400_000) + "-old-fixture-0123456789ab";
  runGit(["update-ref", "refs/agent-evolver/recovery/" + old, ref], { cwd: f.local });
  runGit(["update-ref", "refs/agent-evolver/recovery-data/" + old, data], { cwd: f.local });
  prunePackRecoveries(f.local);
  assert.doesNotMatch(runGit(["for-each-ref", "refs/agent-evolver"], { cwd: f.local }), new RegExp(old));
  assert.ok(listPackRecoveries(f.local).some((item) => item.ref === ref));
});

test("A2: a different attached branch is archived without moving that branch", async (t) => {
  const f = fixture(t);
  runGit(["switch", "-c", "personal"], { cwd: f.local });
  const personalBase = head(f.local);
  append(f.local, skill, "\nPersonal branch commit.\n");
  gitCommitAll(f.local, "Personal branch");
  const original = head(f.local);
  append(f.upstream, otherSkill, "\nRemote update.\n");
  f.publish(f.upstream, "1.2.0", "Remote update");
  const healed = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(healed.status, "fast-forward", JSON.stringify(healed));
  assert.equal(runGit(["rev-parse", "refs/heads/personal"], { cwd: f.local }), original);
  assert.notEqual(original, personalBase);
  assert.equal(runGit(["rev-parse", savedRef(healed.warnings) + "^"], { cwd: f.local }), original);
  assert.equal(runGit(["branch", "--show-current"], { cwd: f.local }), "main");
});

test("A2: unfinished activation with broken worktree archives the interrupted bytes and resumes from a valid revision", async (t) => {
  const f = fixture(t);
  const previous = head(f.local);
  const broken = Buffer.from("{partially written");
  fs.writeFileSync(path.join(f.local, "manifest.json"), broken);
  const markerPath = path.join(f.local, ".git", "agent-evolver-activation.json");
  fs.writeFileSync(markerPath, JSON.stringify({ schema: 1, previous, next: previous, branch: "main" }));
  append(f.upstream, otherSkill, "\nRemote stable update.\n");
  f.publish(f.upstream, "1.2.0", "Remote release");
  f.config.pack.remoteUrl = path.join(f.root, "temporarily-unavailable.git");
  const offline = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(offline.status, "failed", JSON.stringify(offline));
  assert.deepEqual(blob(f.local, savedRef(offline.warnings) + ":manifest.json"), broken);
  assert.equal(head(f.local), previous);
  assert.equal(lintPack(f.local).ok, true);
  f.config.pack.remoteUrl = f.remote;
  const healed = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(healed.status, "fast-forward", JSON.stringify(healed));
  assert.equal(readManifest(f.local).packVersion, "1.2.0");
  assert.equal(fs.existsSync(markerPath), false);
});

test("A2: unfinished Git merge retains all index stages before aborting and pulling", async (t) => {
  const f = fixture(t);
  runGit(["switch", "-c", "topic"], { cwd: f.local });
  put(f.local, "conflict.txt", "Topic\n");
  gitCommitAll(f.local, "topic");
  runGit(["switch", "main"], { cwd: f.local });
  put(f.local, "conflict.txt", "Main\n");
  gitCommitAll(f.local, "main edit");
  assert.throws(() => runGit(["-c", "user.name=Fixture", "-c", "user.email=fixture@local", "merge", "topic"], { cwd: f.local }),
    (error) => {
      assert.match((error as { stdout?: string }).stdout ?? "", /CONFLICT/);
      return true;
    });
  const stages = runGit(["ls-files", "-u"], { cwd: f.local });
  const broken = fs.readFileSync(path.join(f.local, "conflict.txt"));
  append(f.upstream, skill, "\nRemote manual.\n");
  f.publish(f.upstream, "1.2.0", "Remote release");
  const healed = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(healed.status, "merged", JSON.stringify(healed));
  const ref = savedRef(healed.warnings);
  assert.deepEqual(blob(f.local, ref + ":conflict.txt"), broken);
  for (const line of stages.split("\n")) {
    const oid = line.split(" ")[1]!;
    assert.equal(runGit(["rev-parse", ref.replace("/recovery/", "/recovery-data/") + ":staged/" + oid], { cwd: f.local }), oid);
  }
  assert.equal(get(f.local, "conflict.txt"), "Main\n");
  assert.equal(fs.existsSync(path.join(f.local, ".git", "MERGE_HEAD")), false);
});

test("A2: criss-cross histories converge using a Git-selected merge base", async (t) => {
  const f = fixture(t);
  const original = head(f.local)!;
  const git = (args: string[]) => runGit(["-c", "user.name=Fixture", "-c", "user.email=fixture@local", ...args], { cwd: f.upstream });
  const tree = git(["rev-parse", "HEAD^{tree}"]);
  const a = git(["commit-tree", tree, "-p", original, "-m", "base A"]);
  const b = git(["commit-tree", tree, "-p", original, "-m", "base B"]);
  const local = git(["commit-tree", tree, "-p", a, "-p", b, "-m", "cross local"]);
  const remote = git(["commit-tree", tree, "-p", b, "-p", a, "-m", "cross remote"]);
  git(["push", f.remote, local + ":refs/heads/cross"]);
  runGit(["fetch", f.remote, "refs/heads/cross"], { cwd: f.local });
  runGit(["reset", "--hard", local], { cwd: f.local });
  git(["push", f.remote, remote + ":refs/heads/main"]);
  assert.equal(runGit(["merge-base", "--all", local, remote], { cwd: f.upstream }).split("\n").length, 2);
  const merged = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(merged.status, "merged", JSON.stringify(merged));
  assert.equal(runGit(["rev-parse", "HEAD^"], { cwd: f.local }), remote);
  assert.equal(runGit(["rev-parse", savedRef(merged.warnings) + "^"], { cwd: f.local }), local);
});

test("A2: binary conflicts retain the remote bytes and anchor the exact local bytes", async (t) => {
  const f = fixture(t);
  const bytes = Buffer.from([0, 1, 255, 4]);
  const incoming = Buffer.from([0, 8, 7, 255]);
  fs.writeFileSync(path.join(f.local, "asset.bin"), bytes);
  fs.writeFileSync(path.join(f.upstream, "asset.bin"), incoming);
  f.publish(f.local, "1.1.0", "Local binary");
  f.publish(f.upstream, "1.2.0", "Remote binary");
  const healed = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(healed.status, "merged", JSON.stringify(healed));
  assert.deepEqual(blob(f.local, savedRef(healed.warnings) + ":asset.bin"), bytes);
  assert.deepEqual(fs.readFileSync(path.join(f.local, "asset.bin")), incoming);
});

test("A2: a committed malformed or duplicate manifest is given to the runner with content context", async (t) => {
  const f = fixture(t);
  const valid = readManifest(f.upstream);
  writeManifest(f.upstream, { ...valid, principles: [...valid.principles, valid.principles[0]!] });
  gitCommitAll(f.upstream, "Accidental duplicate metadata");
  gitPush(f.upstream, "main", undefined, f.remote);
  const bad = head(f.remote);
  const repaired = await reconcilePack(f.config, f.paths, { ...options, mockHandler(prompt) {
    assert.match(prompt, /"path":"manifest\.json"/);
    assert.match(prompt, /"context":\[\{"path":"CORE\.md"/);
    return JSON.stringify({ files: { "manifest.json": JSON.stringify(valid) } });
  } });
  assert.equal(repaired.status, "merged", JSON.stringify(repaired));
  assert.deepEqual(repaired.aiMergedFiles, ["manifest.json"]);
  assert.equal(runGit(["rev-parse", "HEAD^"], { cwd: f.local }), bad);
  assert.equal(lintPack(f.local).ok, true);
});

test("A2: two failed checks preserve checkout and the third falls back with a recoverable local conflict", async (t) => {
  const f = fixture(t);
  conflict(f);
  const before = snapshot(f.local);
  let calls = 0;
  const mockHandler = () => { calls++; return "{}"; };
  for (let attempt = 0; attempt < 2; attempt++) {
    const failed = await reconcilePack(f.config, f.paths, { ...options, mockHandler });
    assert.equal(failed.status, "failed");
    assert.deepEqual(snapshot(f.local), before);
  }
  const recovered = await reconcilePack(f.config, f.paths, { ...options, mockHandler });
  assert.equal(recovered.status, "merged", JSON.stringify(recovered));
  assert.equal(calls, 9);
  assert.deepEqual(blob(f.local, savedRef(recovered.warnings) + ":conflict.txt"), Buffer.from("local line\n"));
  assert.equal(get(f.local, "conflict.txt"), "remote line\n");
});

test("A2: failure to write recovery refs forbids any destructive checkout step", async (t) => {
  const f = fixture(t);
  append(f.local, skill, "\nKeep the pending edit.\n");
  runGit(["update-ref", "refs/agent-evolver/recovery", "HEAD"], { cwd: f.local });
  const before = snapshot(f.local);
  const failed = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(failed.status, "failed");
  assert.deepEqual(snapshot(f.local), before);
});

test("A2: an ignored file that obstructs checkout is recoverable without losing its original bytes", async (t) => {
  const f = fixture(t);
  const oldBytes = fs.readFileSync(path.join(f.local, "ignored.txt"));
  put(f.upstream, "ignored.txt", "A newly tracked file\n");
  runGit(["add", "-f", "ignored.txt"], { cwd: f.upstream });
  f.publish(f.upstream, "1.2.0", "Remote begins tracking this filename");
  const healed = await reconcilePack(f.config, f.paths, { ...options, mockHandler: noModel });
  assert.equal(healed.status, "fast-forward", JSON.stringify(healed));
  const data = savedRef(healed.warnings).replace("/recovery/", "/recovery-data/");
  const meta = JSON.parse(runGit(["show", data + ":snapshot.json"], { cwd: f.local }));
  assert.deepEqual(blob(f.local, data + ":" + meta.privateFiles["worktree/ignored.txt"]), oldBytes);
  assert.equal(get(f.local, "ignored.txt"), "A newly tracked file\n");
});

test("A2: bootstrap archives an existing non-Git directory before taking it over", async (t) => {
  const f = fixture(t);
  f.config.pack.localRepo = path.join(f.root, "old-pack");
  put(f.config.pack.localRepo, "unmanaged-note.txt", "Existing unmanaged data\r\n");
  const synced = await syncWithReconciliation(f.config, f.paths, { quiet: true }, { ...options, mockHandler: noModel });
  assert.equal(synced.reconcile?.status, "fast-forward", JSON.stringify(synced));
  assert.match(synced.warnings!.join("\n"), /已自动.*备份至 /);
  const backup = synced.warnings!.find((w) => w.includes("备份至 "))!.split("备份至 ")[1]!;
  assert.deepEqual(fs.readFileSync(path.join(backup, "pack", "unmanaged-note.txt")), Buffer.from("Existing unmanaged data\r\n"));
  assert.equal(head(f.config.pack.localRepo), head(f.remote));
});

test("a push race re-fetches once and pushes a fast-forward release", async (t) => {
  const f = fixture(t);
  f.config.publish.autoGitPush = true;
  append(f.local, skill, "\nLocal release.\n");
  f.publish(f.local, "1.1.0", "Local release");
  append(f.upstream, otherSkill, "\nRacing release.\n");
  gitCommitAll(f.upstream, "Remote race");
  const racing = head(f.upstream);
  const markerFile = path.join(f.root, "raced");
  const shell = (file: string) => "'" + file.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
  const hook = path.join(f.local, ".git", "hooks", "pre-push");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\nif test ! -e " + shell(markerFile) + "; then\n  : > " + shell(markerFile) +
    "\n  git -C " + shell(f.upstream) + " push " + shell(f.remote) + " main:main || exit 1\nfi\n", { mode: 0o755 });
  const merged = await reconcilePack(f.config, f.paths, { ...options, push: true, mockHandler: noModel });
  assert.equal(merged.status, "merged", JSON.stringify(merged));
  assert.equal(merged.pushed, true, JSON.stringify(merged));
  assert.equal(head(f.local), head(f.remote));
  assert.equal(runGit(["rev-parse", "HEAD^"], { cwd: f.remote }), racing);
  assert.ok(fs.existsSync(markerFile));
});

test("formal evolution refreshes and deploys before reading the pack, but dry-run does not pull", async (t) => {
  const f = fixture(t);
  append(f.upstream, skill, "\nNew remote guidance.\n");
  f.publish(f.upstream, "1.2.0", "Remote release");
  const peek = await runEvolve(f.config, f.paths, { mode: "daily", skipCollect: true, dryRun: true, mockHandler: noModel });
  assert.equal(peek.scorecard.activeVersion, "1.0.0");
  assert.notEqual(head(f.local), head(f.remote));
  const real = await runEvolve(f.config, f.paths, { mode: "daily", skipCollect: true, mockHandler: noModel });
  assert.equal(real.scorecard.activeVersion, "1.2.0");
  assert.equal(head(f.local), head(f.remote));
  assert.match(get(f.paths.sharedAgentsSkillsDir, "methodology-verification/SKILL.md"), /New remote guidance/);
});

const proposal = JSON.stringify({
  bumpLevel: "patch", changelogSummary: "Improve local verification guidance",
  principleChanges: [], skillUpdates: [{ name: "methodology-verification",
    appendSectionMarkdown: "## New verification guidance\n\nLocal proposal from the verification pass." }],
  hardenSuggestions: [],
});

for (const rejectPush of [false, true]) {
  test("publication deploys locally first and " + (rejectPush ? "keeps the release on push failure" : "reconciles a racing release"), async (t) => {
    const f = fixture(t);
    f.config.publish.autoGitPush = true;
    if (rejectPush) {
      const hook = path.join(f.remote, "hooks", "pre-receive");
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }
    const evolved = await runEvolve(f.config, f.paths, {
      mode: "daily", force: true, skipCollect: true,
      mockHandler: () => {
        if (!rejectPush) {
          append(f.upstream, otherSkill, "\nRemote release while the model analyzed.\n");
          f.publish(f.upstream, "1.1.0", "Remote release during evolution");
        }
        return proposal;
      },
    });
    assert.equal(evolved.action, "published", JSON.stringify(evolved));
    assert.equal(evolved.push?.pushed, !rejectPush, JSON.stringify(evolved.push));
    assert.equal(evolved.push.status, rejectPush ? "ahead" : "merged", JSON.stringify(evolved.push));
    assert.match(get(f.paths.sharedAgentsSkillsDir, "methodology-verification/SKILL.md"), /Local proposal/);
    if (rejectPush) {
      assert.notEqual(head(f.local), head(f.remote));
      assert.match(evolved.push.warnings.join("\n"), /push could not be confirmed/);
    } else {
      assert.equal(evolved.push.version, "1.1.1");
      assert.equal(head(f.local), head(f.remote));
      assert.match(get(f.paths.sharedAgentsSkillsDir, "methodology-diagnosis/SKILL.md"), /Remote release while the model analyzed/);
    }
  });
}

test("approval publishes the reviewed version locally before reconciling and deploying remote changes", async (t) => {
  const f = fixture(t);
  f.config.publish.autoGitPush = true;
  f.config.publish.mode = "review";
  const pending = await runEvolve(f.config, f.paths, { mode: "daily", force: true, skipCollect: true, mockHandler: () => proposal });
  assert.equal(pending.action, "review_pending", JSON.stringify(pending));
  append(f.upstream, otherSkill, "\nRemote approval-time guidance.\n");
  f.publish(f.upstream, "1.1.0", "Remote before approval");
  const approved = await applyGlobalReview(f.config, f.paths);
  assert.equal(approved.appliedVersion, "1.0.1");
  assert.equal(approved.push?.status, "merged", JSON.stringify(approved));
  assert.equal(approved.push.pushed, true);
  assert.equal(head(f.local), head(f.remote));
  assert.match(get(f.paths.sharedAgentsSkillsDir, "methodology-diagnosis/SKILL.md"), /Remote approval-time guidance/);
});
