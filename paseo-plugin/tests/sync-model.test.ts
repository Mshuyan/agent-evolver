import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import * as control from "../server/control-plane.ts";
import * as bridge from "../server/rule-settings.ts";
import { scheduleStartupUpdateCheck, syncMethodology } from "../server/remote-sync.ts";
import { linkedSyncModel, syncModelSchema } from "../shared/sync-model.ts";

const remote = "https://example.invalid/rules.git";
const confirmation = "a".repeat(64);
const model = (evolve: boolean, pull: boolean, push: boolean) => ({ evolve: { enabled: evolve },
  pull: { enabled: pull, checkOnOpen: true }, push: { enabled: push } });

async function fixture(t: TestContext, ready = true, active = true) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "evolver-plugin-v2-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cliPath = path.join(dir, "cli.mjs");
  const invocations = path.join(dir, "calls.jsonl");
  await fs.writeFile(cliPath, `import fs from "node:fs";
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(invocations)}, JSON.stringify(args) + "\\n");
    const out = x => console.log(JSON.stringify(x));
    const has = f => args.some(a => a === f || a.startsWith(f + "="));
    const config = ${JSON.stringify({ schemaVersion: 2, pack: { remoteUrl: remote, branch: "main" }, syncModel: model(true, active, active) })};
    if (has("--capabilities")) out(${JSON.stringify({ ok: true, capabilities: { verifyPush: true, ...(ready ? { syncModel: 1 } : {}) } })});
    else if (args[0] === "subscribe") {
      if (has("--preview")) out({ status: "preview", local: "local-head", incoming: "new-head", confirmRequired: true, confirmation: "${confirmation}" });
      else if (has("--confirm")) out({ status: "connected", version: "1.2.3" });
      else process.exitCode = 2;
    } else if (args[0] === "rollback" && has("--preview")) out({ head: "rollback-head", target: "v1.0.0", releases: ["v1.0.2", "v1.0.1"], confirmation: "${confirmation}" });
    else if (args[0] === "rollback") out({ rollback: { restoredFromTag: "v1.0.0", newVersion: "1.0.3" }, synced: {} });
    else if (args[0] === "project" && args[1] === "rollback" && has("--preview")) out({ current: "1.0.3", target: "v1.0.0", releases: ["v1.0.2"], confirmation: "${confirmation}" });
    else if (args[0] === "project" && args[1] === "rollback") out({ restoredFromVersion: "1.0.0", newVersion: "1.0.4" });
    else if (args[0] === "sync") out({ skipped: false, pulled: true, version: "1.0.2", syncedTargets: ["codex"],
      publication: { status: "tag-pending" }, warnings: ["publish tag still pending"] });
    else if (args[0] === "credentials" && args[2] === "store") {
      let stdin = "";
      for await (const chunk of process.stdin) stdin += chunk;
      const input = JSON.parse(stdin);
      if (args.includes(input.token)) throw new Error("token was passed as an argument");
      if (input.username === "failure") { console.error(input.token); process.exitCode = 7; }
      else if (input.username === "malformed") console.log(input.token);
      else out({ configured: true, username: input.username, storage: "helper", token: input.token });
    } else if (has("--preview")) out({ status: "role-preview", confirmRequired: true, local: "local-head", incoming: null,
      remoteStatus: "unreachable", confirmation: "${confirmation}", choices: ["keep"],
      localGeneration: { commits: ["gen-head"], pendingPublication: null, reviews: ["private filename"], worktree: true } });
    else out(config);
  `);
  return { opts: { cliPath, evolverHome: dir }, calls: async (): Promise<string[][]> =>
    (await fs.readFile(invocations, "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line)) };
}

test("only the five legal switch shapes parse and dependent switches are linked", () => {
  let count = 0;
  for (const e of [false, true]) for (const l of [false, true]) for (const p of [false, true]) {
    const parsed = syncModelSchema.safeParse(model(e, l, p));
    assert.equal(parsed.success, !p || e && l);
    count += Number(parsed.success);
  }
  assert.equal(count, 5);
  assert.deepEqual(linkedSyncModel(model(true, false, false), "push", true), model(true, true, true));
  assert.deepEqual(linkedSyncModel(model(true, true, true), "pull", false), model(true, false, false));
  assert.deepEqual(linkedSyncModel(model(true, true, true), "evolve", false), model(false, true, false));
  assert.deepEqual(linkedSyncModel(model(false, false, false), "push", true), model(false, false, false));
});

test("a legacy capability response cannot authorize new config, source, rollback, or credential writes", async (t) => {
  const { opts, calls } = await fixture(t, false);
  assert.notEqual((await control.getEvolverConfig(opts)).capabilities?.syncModel, 1);
  assert.equal((await bridge.saveEvolverPluginConfig({ patch: { syncModel: model(true, true, true) } }, opts)).ok, false);
  assert.equal((await bridge.saveEvolverPluginConfig({ source: { remoteUrl: remote, branch: "next" } }, opts)).ok, false);
  assert.equal((await bridge.runEvolverReleaseRollback({ operation: "revert", revertTag: "v1.0.1", reason: "test" }, opts)).ok, false);
  assert.equal((await bridge.writeEvolverHttpsCredential({ source: remote, username: "user", token: "fixture-secret" }, opts)).ok, false);
  assert.equal((await calls()).every(args => args[0] === "config" && (args.length === 1 || args[1] === "--capabilities")), true);
});

test("source and role confirmation use core previews, send the bound evidence, and do not echo private review names", async t => {
  const { opts, calls } = await fixture(t);
  const source = { remoteUrl: remote, branch: "next" };
  const preview = await bridge.saveEvolverPluginConfig({ source }, opts);
  assert.equal(preview.preview?.status, "preview");
  assert.equal(preview.preview?.confirmation, confirmation);
  assert.equal((await calls()).filter(args => args[0] === "subscribe").length, 1);
  const applied = await bridge.saveEvolverPluginConfig({ source, confirmation }, opts);
  assert.equal(applied.ok, true);
  const role = await bridge.saveEvolverPluginConfig({ patch: { syncModel: model(false, true, false) }, rolePreview: true }, opts);
  assert.equal(role.preview?.status, "role-preview");
  assert.doesNotMatch(JSON.stringify(role), /private filename/);
  const declined = await bridge.saveEvolverPluginConfig({ patch: { syncModel: model(false, true, false) },
    roleChoice: "keep", confirmation }, opts);
  assert.equal(declined.ok, true);
  const argv = (await calls()).flat();
  assert.ok(argv.includes("--confirm=" + confirmation));
  assert.ok(argv.includes("--role-choice=keep"));
});

test("inactive repository edits are config only and never forward embedded credentials", async t => {
  const { opts, calls } = await fixture(t, true, false);
  const result = await bridge.saveEvolverPluginConfig({ source: { remoteUrl: remote, branch: "next" } }, opts);
  assert.equal(result.ok, true);
  const invalid = await bridge.saveEvolverPluginConfig({ source: { remoteUrl: "https://x:do-not-forward@example.invalid/rules", branch: "main" } }, opts);
  const invalidPatch = await bridge.saveEvolverPluginConfig({ patch: { pack: { credentials: { https: { mode: "managed", token: "do-not-forward" } } } } }, opts);
  assert.equal(invalid.ok, false);
  assert.equal(invalidPatch.ok, false);
  const argv = await calls();
  assert.deepEqual(argv.find(args => args[1] === "--patch"), ["config", "--patch", JSON.stringify({ syncModel: {}, pack: { remoteUrl: remote, branch: "next" } })]);
  assert.equal(argv.some(args => args[0] === "subscribe"), false);
  assert.doesNotMatch(JSON.stringify([argv, invalid, invalidPatch]), /do-not-forward/);
});

test("whole restore forwards preview binding; single release revert never falls through to --to", async t => {
  const { opts, calls } = await fixture(t);
  assert.equal((await bridge.runEvolverReleaseRollback({ operation: "revert", revertTag: "v1.0.1", reason: "test" }, opts)).ok, true);
  const preview = await bridge.runEvolverReleaseRollback({ operation: "preview", toTag: "v1.0.0" }, opts);
  assert.deepEqual(preview.preview?.releases, ["v1.0.2", "v1.0.1"]);
  assert.ok(preview.preview);
  const result = await bridge.runEvolverReleaseRollback({ operation: "restore", toTag: "v1.0.0", reason: "test",
    expectedHead: preview.preview.head, confirmation: preview.preview.confirmation }, opts);
  assert.equal(result.ok, true);
  const rollbacks = (await calls()).filter(args => args[0] === "rollback");
  assert.deepEqual(rollbacks, [["rollback", "--revert=v1.0.1", "--reason=test"],
    ["rollback", "--to=v1.0.0", "--preview"], ["rollback", "--to=v1.0.0", "--reason=test", "--expect-head=rollback-head", "--expect-preview=" + confirmation]]);
});

test("project rollback uses the same confirmations but sends the Core project snapshot binding", async t => {
  const { opts, calls } = await fixture(t);
  const projectId = "fixture-project";
  const preview = await bridge.runEvolverReleaseRollback({ operation: "preview", projectId, toTag: "v1.0.0" }, opts);
  assert.equal(preview.preview?.current, "1.0.3");
  assert.deepEqual(preview.preview?.releases, ["v1.0.2"]);
  assert.equal((await bridge.runEvolverReleaseRollback({ operation: "revert", projectId, revertTag: "v1.0.2", reason: "revert" }, opts)).ok, true);
  assert.equal((await bridge.runEvolverReleaseRollback({ operation: "restore", projectId, toTag: "v1.0.0", reason: "restore", confirmation }, opts)).ok, true);
  const prefix = ["project", "rollback", "--project=" + projectId];
  assert.deepEqual((await calls()).filter(args => args[0] === "project"), [
    [...prefix, "--to=v1.0.0", "--preview"], [...prefix, "--revert=v1.0.2", "--reason=revert"],
    [...prefix, "--to=v1.0.0", "--reason=restore", "--expect-preview=" + confirmation],
  ]);
});

test("v2 startup checks follow the two effective flags and legacy Core cannot sync v2 data", async t => {
  const { opts, calls } = await fixture(t, false);
  async function withModel(flags: ReturnType<typeof model>) {
    await fs.writeFile(path.join(opts.evolverHome, "config.json"), JSON.stringify({ schemaVersion: 2, syncModel: flags }));
    const seen: string[] = [];
    const stop = scheduleStartupUpdateCheck({ delayMs: 1, readOptions: async () => opts,
      run: async ({ ifStale }) => { seen.push(String(ifStale)); return { ok: true, skipped: true, reason: "ttl-fresh",
        version: null, syncedTargets: [], warnings: [], error: null }; } });
    try { await new Promise(resolve => setTimeout(resolve, 25)); } finally { stop(); }
    return seen;
  }
  assert.deepEqual(await withModel(model(true, false, false)), []);
  const on = model(false, true, false);
  assert.deepEqual(await withModel({ ...on, pull: { ...on.pull, checkOnOpen: false } }), []);
  assert.deepEqual(await withModel(on), ["true"]);
  assert.equal((await syncMethodology(opts)).ok, false);
  assert.equal((await calls()).some(args => args[0] === "sync"), false);
});

test("branch success with a pending tag is not a successful sync receipt", async t => {
  const { opts } = await fixture(t);
  const result = await syncMethodology(opts);
  assert.equal(result.ok, false);
  assert.equal(result.pulled, true);
  assert.equal(result.publication, "tag-pending");
  assert.match(result.error ?? "", /标签尚未发布/);
});

test("HTTPS credentials travel over stdin only and never survive in RPC success or failure output", async t => {
  const { opts, calls } = await fixture(t);
  const token = "literal-secret-media-fixture";
  const bad = await bridge.writeEvolverHttpsCredential({ source: remote, username: "failure", token }, opts);
  const malformed = await bridge.writeEvolverHttpsCredential({ source: remote, username: "malformed", token }, opts);
  const ok = await bridge.writeEvolverHttpsCredential({ source: remote, username: "user", token }, opts);
  assert.equal(bad.ok, false);
  assert.equal(malformed.ok, false);
  assert.equal(ok.ok, true);
  const invocations = await calls();
  assert.ok(invocations.filter(args => args[0] === "credentials").every(args => args.includes("--expect-source=" + remote)));
  assert.doesNotMatch(JSON.stringify([bad, malformed, ok, invocations]), new RegExp(token));
});
