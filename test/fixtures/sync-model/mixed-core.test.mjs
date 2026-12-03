import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { oldRoot, verifyOldCore } from "./old-core.mjs";

const candidateRoot = path.resolve(process.env.EVOLVER_CANDIDATE_ROOT ?? path.join(import.meta.dirname, "../../.."));
const skillA = "skills/methodology-verification/SKILL.md";
const skillB = "skills/methodology-diagnosis/SKILL.md";
const probe = { testFutureRoot: { marker: "root" }, testFutureBudget: { marker: "nested" }, testFutureEntry: { marker: "entry" } };
const present = (manifest) => ({
  testFutureRoot: manifest.testFutureRoot,
  testFutureBudget: manifest.coreBudget.testFutureBudget,
  testFutureEntry: manifest.principles.find((entry) => entry.id === "P-GOAL-01")?.testFutureEntry,
});
const absent = Object.fromEntries(Object.keys(probe).map((key) => [key, undefined]));
function addProbe(manifest) {
  manifest.testFutureRoot = probe.testFutureRoot;
  manifest.coreBudget.testFutureBudget = probe.testFutureBudget;
  manifest.principles.find((entry) => entry.id === "P-GOAL-01").testFutureEntry = probe.testFutureEntry;
}

verifyOldCore();
assert.notEqual(fs.realpathSync(candidateRoot), fs.realpathSync(oldRoot), "Candidate must be independently built");
const imports = async (root, modules) => Object.assign({}, ...await Promise.all(
  modules.map((file) => import(pathToFileURL(path.join(root, "dist", file + ".js")).href)),
));
const modules = ["config", "paths", "pack/manifest", "pack/lint", "pack/publish", "sync/syncer", "evolve/candidates"];
const old = { name: "v0.10.3", ...await imports(oldRoot, modules) };
const candidate = { name: "candidate", ...await imports(candidateRoot, modules) };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
const tip = (repo) => git(repo, "rev-parse", "refs/heads/main");
const committedManifest = (repo) => JSON.parse(git(repo, "show", "refs/heads/main:manifest.json"));
const noModel = () => assert.fail("Deterministic fixture must not call a model");

function fixture(t, first, second, withProbe = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-sync-model-"));
  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("GIT_")));
  for (const key of Object.keys(previous)) delete process.env[key];
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file", GIT_TEMPLATE_DIR: "", GIT_TERMINAL_PROMPT: "0",
  });
  t.after(() => {
    for (const key of Object.keys(process.env).filter((key) => key.startsWith("GIT_"))) delete process.env[key];
    Object.assign(process.env, previous);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const remote = path.join(root, "shared.git");
  const seed = path.join(root, "seed");
  git(root, "init", "--quiet", "--bare", "-b", "main", remote);
  fs.cpSync(path.join(oldRoot, "assets/starter-pack"), seed, { recursive: true });
  git(seed, "init", "--quiet", "-b", "main");
  if (withProbe) {
    const manifest = first.readManifest(seed);
    addProbe(manifest);
    first.writeManifest(seed, manifest);
  }
  const options = { autoGitCommitTag: true, branch: "main", remote };
  const seeded = first.publishPackChanges(seed, { ...options, autoGitPush: true });
  assert.equal(seeded.pushed, true);
  const host = (core, name) => {
    const paths = core.resolvePaths({ homeDir: path.join(root, name, "home"), evolverHome: path.join(root, name, "data") });
    const conf = core.createDefaultConfig(paths, { detectRunner: false });
    conf.targets.enabled = ["shared-agents", "claude"];
    conf.targets.syncHooks = false;
    conf.runner.primary = { adapter: "mock", model: "fixture", timeoutSeconds: 5 };
    core.subscribePack(remote, conf, paths);
    conf.pack.remoteUrl = remote;
    conf.publish.autoGitPush = true;
    const repo = conf.pack.localRepo;
    return {
      core, paths, repo,
      lint: () => core.lintPack(repo),
      sync: (push = false, mockHandler = noModel) => core.syncWithReconciliation(conf, paths, { quiet: true },
        { reason: "mixed-core fixture", push, mockHandler }),
      publish(version, file, marker, push, modify) {
        fs.appendFileSync(path.join(repo, file), "\n" + marker + "\n");
        const manifest = core.readManifest(repo);
        manifest.packVersion = version;
        modify?.(manifest);
        core.writeManifest(repo, manifest);
        const result = core.publishPackChanges(repo, { ...options, autoGitPush: push });
        assert.equal(result.committed, true);
        assert.equal(result.pushed, push);
        return tip(repo);
      },
      rollback: () => core.rollbackPack(repo, { ...options, autoGitPush: true, toTag: "v1.0.0", reason: "Fixture rollback" }),
    };
  };
  return { root, remote, a: host(first, "a"), b: host(second, "b") };
}

for (const [first, second] of [[old, candidate], [candidate, old]]) {
  for (const withProbe of [false, true]) {
    test(`${first.name} → ${second.name} → ${first.name}: ${withProbe ? "future-field probe" : "current shared schema"}`, async (t) => {
      const { remote, a, b } = fixture(t, first, second, withProbe);
      const seed = tip(remote);
      const bLocal = b.publish("1.0.1", skillB, "host B independent edit", false);
      const aRemote = a.publish("1.0.2", skillA, "host A first edit", true);
      assert.equal(tip(remote), aRemote);
      const bMerged = await b.sync(true);
      assert.equal(bMerged.reconcile?.status, "merged", JSON.stringify(bMerged));
      assert.equal(bMerged.reconcile.pushed, true);
      assert.deepEqual(bMerged.reconcile.aiMergedFiles, []);
      assert.equal(git(remote, "rev-parse", "main^"), aRemote);
      assert.equal(git(b.repo, "merge-base", bLocal, "main"), seed);
      assert.equal((await a.sync()).reconcile?.status, "fast-forward");

      a.publish("1.0.4", skillA, "host A second edit", false);
      const bRemote = b.publish("1.0.5", skillB, "host B second edit", true);
      const aMerged = await a.sync(true);
      assert.equal(aMerged.reconcile?.status, "merged", JSON.stringify(aMerged));
      assert.equal(aMerged.reconcile.pushed, true);
      assert.deepEqual(aMerged.reconcile.aiMergedFiles, []);
      assert.equal(git(remote, "rev-parse", "main^"), bRemote);
      assert.equal((await b.sync()).reconcile?.status, "fast-forward");
      const final = committedManifest(remote);
      assert.equal(final.schemaVersion, 1);
      assert.equal(final.packVersion, "1.0.6");
      assert.equal(git(remote, "rev-parse", "refs/tags/v1.0.6^{commit}"), tip(remote));
      assert.deepEqual(present(final), withProbe ? probe : absent);
      assert.match(git(remote, "show", "main:" + skillA), /host A first edit[\s\S]*host A second edit/);
      assert.match(git(remote, "show", "main:" + skillB), /host B independent edit[\s\S]*host B second edit/);
      for (const host of [a, b]) {
        assert.equal(tip(host.repo), tip(remote));
        assert.deepEqual(host.core.readManifest(host.repo), final);
        assert.equal(host.lint().ok, true);
        assert.match(fs.readFileSync(host.paths.claudeRulesFile, "utf8"), /v1\.0\.6[\s\S]*P-GOAL-01/);
        assert.match(fs.readFileSync(path.join(host.paths.sharedAgentsSkillsDir, skillA.slice("skills/".length)), "utf8"), /host A second edit/);
      }
      t.diagnostic(`remote ${tip(remote)} v${final.packVersion}, both checkouts lint/deploy, probes=${withProbe ? "3/3 retained" : "not injected"}`);
    });
  }
}

for (const [core, other] of [[old, candidate], [candidate, old]]) {
  test(`${core.name}: AI manifest repair baseline`, async (t) => {
    const { remote, a, b } = fixture(t, core, other, true);
    const valid = b.core.readManifest(b.repo);
    const draft = structuredClone(valid);
    delete draft.testFutureRoot;
    delete draft.coreBudget.testFutureBudget;
    delete draft.principles.find((entry) => entry.id === "P-GOAL-01").testFutureEntry;
    assert.deepEqual(present(committedManifest(remote)), probe);
    b.core.writeManifest(b.repo, { ...valid, principles: [...valid.principles, valid.principles[0]] });
    git(b.repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "Corrupt metadata fixture");
    git(b.repo, "push", "--quiet", remote, "main");
    const malformed = tip(remote);
    let calls = 0;
    const result = await a.sync(true, (prompt) => {
      calls++;
      assert.match(prompt, /"path":"manifest\.json"/);
      assert.match(prompt, /"context":\[\{"path":"CORE\.md"/);
      return JSON.stringify({ files: { "manifest.json": JSON.stringify(draft) } });
    });
    assert.equal(calls, 1);
    assert.equal(result.reconcile?.status, "merged", JSON.stringify(result));
    assert.deepEqual(result.reconcile.aiMergedFiles, ["manifest.json"]);
    assert.equal(result.reconcile.pushed, true);
    assert.equal(git(remote, "rev-parse", "main^"), malformed);
    assert.equal(a.lint().ok, true);
    assert.deepEqual(present(committedManifest(remote)), absent);
    assert.equal((await b.sync()).reconcile?.status, "fast-forward");
    assert.equal(b.lint().ok, true);
    t.diagnostic("Committed repair was accepted and consumed, but dropped 3/3 probes");
  });

  test(`${core.name}: old-tag rollback baseline`, async (t) => {
    const { remote, a, b } = fixture(t, core, other);
    const original = git(remote, "rev-parse", "refs/tags/v1.0.0^{commit}");
    a.publish("1.0.1", skillA, "Selected release", true);
    const later = a.publish("1.0.2", skillB, "Independent later change", true, addProbe);
    assert.deepEqual(present(committedManifest(remote)), probe);
    assert.equal((await b.sync()).reconcile?.status, "fast-forward");
    const result = a.rollback();
    assert.equal(result.newTag, "v1.0.3");
    assert.equal(git(remote, "rev-parse", "main^"), later);
    assert.equal(git(remote, "rev-parse", "refs/tags/v1.0.0^{commit}"), original);
    assert.deepEqual(present(committedManifest(remote)), absent);
    assert.doesNotMatch(git(remote, "show", "main:" + skillB), /Independent later change/);
    assert.equal((await b.sync()).reconcile?.status, "fast-forward");
    assert.equal(b.lint().ok, true);
    t.diagnostic("Real rollback push retained existing history, but replaced 3/3 probes and an independent later edit");
  });

  test(`${core.name}: private candidate YAML writeback baseline`, (t) => {
    const { a } = fixture(t, core, other);
    const file = a.paths.candidatesFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "schemaVersion: 1\ntestFutureRoot:\n  marker: root\ncandidates:\n  - mistakeClass: example-class\n    summary: before\n    testFutureEntry:\n      marker: entry\n");
    const items = core.loadCandidates(file);
    assert.equal(items.length, 1);
    assert.equal(items[0].mistakeClass, "example-class");
    assert.equal(items[0].summary, "before");
    items[0].summary = "after";
    core.saveCandidates(file, items);
    assert.equal(core.loadCandidates(file)[0].summary, "after");
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /testFutureRoot|testFutureEntry|marker:/);
    t.diagnostic("Private YAML rewrite dropped root, stable-entry and nested probe data");
  });
}
