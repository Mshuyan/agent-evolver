import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createDefaultConfig, loadConfig, loadSyncModelConfig, validateSyncModel } from "../dist/config.js";
import { resolvePaths } from "../dist/paths.js";
import type { EvolverConfigV2 } from "../dist/types.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-v2-config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: path.join(root, "home"), evolverHome: path.join(root, "data") });
  const legacy = createDefaultConfig(paths, { detectRunner: false });
  const persist = (config: object) => {
    const bytes = JSON.stringify(config, null, 4) + "\r\n";
    fs.mkdirSync(paths.evolverHome, { recursive: true });
    fs.writeFileSync(paths.configFile, bytes);
    return () => {
      assert.equal(fs.readFileSync(paths.configFile, "utf8"), bytes);
      assert.deepEqual(fs.readdirSync(paths.evolverHome), ["config.json"]);
      assert.ok(!fs.existsSync(paths.homeDir));
    };
  };
  return { paths, legacy, persist };
}

const remote = "https://example.invalid/team/rules.git";
const modes = { https: { mode: "system" }, ssh: { mode: "system" } } as const;
const switches = (evolve: boolean, pull: boolean, push: boolean, checkOnOpen = true) => ({
  evolve: { enabled: evolve }, pull: { enabled: pull, checkOnOpen }, push: { enabled: push },
});

for (const [name, url, autoGitPush, checkOnOpen, publishMode, expected] of [
  ["address with push", remote, true, false, "review", switches(true, true, true, false)],
  ["address without push", remote, false, true, "auto", switches(true, true, false)],
  ["no address without push", null, false, true, "auto", switches(true, false, false)],
  ["no address with stale push intent", null, true, false, "review", switches(true, false, false, false)],
] as const) {
  test("read-only v1 mapping: " + name, (t) => {
    const { paths, legacy, persist } = fixture(t);
    const schedule = { ...legacy.schedule, syncCron: "12 */4 * * *", timezone: "UTC" };
    const unchanged = persist({
      ...legacy,
      pack: { ...legacy.pack, remoteUrl: url, branch: "release/rules", localFuture: { retained: 7 } },
      publish: { mode: publishMode, autoGitPush, autoGitCommitTag: false },
      targets: { ...legacy.targets, syncHooks: checkOnOpen },
      schedule,
      localFuture: { retained: true },
    });
    const view = loadSyncModelConfig(paths);
    assert.equal(view.schemaVersion, 2);
    assert.deepEqual(view.syncModel, expected);
    assert.deepEqual(view.pack, {
      ...legacy.pack, remoteUrl: url, branch: "release/rules", credentials: modes, localFuture: { retained: 7 },
    });
    assert.deepEqual(view.publish, { mode: publishMode, autoGitCommitTag: false });
    assert.equal(Object.hasOwn(view.targets, "syncHooks"), false);
    assert.deepEqual(view.schedule, schedule);
    assert.deepEqual((view as EvolverConfigV2 & { localFuture: object }).localFuture, { retained: true });
    assert.equal(loadConfig(paths).schemaVersion, 1, "phase one does not switch the runtime loader");
    unchanged();
  });
}

test("read-only view handles missing configuration and legacy partial documents", (t) => {
  const { paths, persist } = fixture(t);
  assert.deepEqual(loadSyncModelConfig(paths).syncModel, switches(true, false, false));
  assert.ok(!fs.existsSync(paths.evolverHome));
  const unchanged = persist({ pack: { remoteUrl: remote }, targets: { syncHooks: false } });
  assert.deepEqual(loadSyncModelConfig(paths).syncModel, switches(true, true, false, false));
  unchanged();
});

for (const [e, l, p, legal] of [
  [false, false, false, true],
  [false, false, true, false],
  [false, true, false, true],
  [false, true, true, false],
  [true, false, false, true],
  [true, false, true, false],
  [true, true, false, true],
  [true, true, true, true],
] as const) {
  test(`v2 core switch matrix E=${+e} L=${+l} P=${+p} (${legal ? "accepted" : "rejected"})`, (t) => {
    const { paths, legacy, persist } = fixture(t);
    const syncModel = switches(e, l, p);
    const pack = { ...legacy.pack, credentials: modes, remoteUrl: remote };
    const unchanged = persist({ schemaVersion: 2, pack, syncModel });
    if (legal) {
      assert.deepEqual(loadSyncModelConfig(paths).syncModel, syncModel);
      assert.doesNotThrow(() => validateSyncModel({ pack, syncModel }));
    } else {
      assert.throws(() => loadSyncModelConfig(paths), /requires both evolve and pull/);
      assert.throws(() => validateSyncModel({ pack, syncModel }), /requires both evolve and pull/);
    }
    unchanged();
  });
}

test("only pull and push require a nonblank URL, and disabling them preserves the target", (t) => {
  const { legacy } = fixture(t);
  const pack = { ...legacy.pack, branch: "release/branch", credentials: modes };
  for (const remoteUrl of [null, "", "  "]) {
    assert.throws(() => validateSyncModel({ pack: { ...pack, remoteUrl }, syncModel: switches(false, true, false) }),
      /requires a configured pack.remoteUrl/);
    assert.throws(() => validateSyncModel({ pack: { ...pack, remoteUrl }, syncModel: switches(true, true, true) }),
      /requires a configured pack.remoteUrl/);
    assert.doesNotThrow(() => validateSyncModel({ pack: { ...pack, remoteUrl }, syncModel: switches(true, false, false) }));
  }
  const savedTarget = { ...pack, remoteUrl: remote };
  validateSyncModel({ pack: savedTarget, syncModel: switches(false, false, false) });
  assert.equal(savedTarget.remoteUrl, remote);
  assert.equal(savedTarget.branch, "release/branch");
});

test("v2 credential modes are independent and must not contain secret fields", (t) => {
  const { paths, legacy, persist } = fixture(t);
  const syncModel = switches(true, true, false);
  for (const https of ["system", "managed"] as const) {
    for (const ssh of ["system", "managed"] as const) {
      const credentials = { https: { mode: https }, ssh: { mode: ssh } };
      const unchanged = persist({ schemaVersion: 2, pack: { ...legacy.pack, remoteUrl: remote, credentials }, syncModel });
      assert.deepEqual(loadSyncModelConfig(paths).pack.credentials, credentials);
      unchanged();
    }
  }
  for (const credentials of [
    undefined, null, { https: { mode: "invalid" }, ssh: modes.ssh }, { https: modes.https, ssh: {} },
    { https: { ...modes.https, token: "secret-sentinel" }, ssh: modes.ssh },
    { https: modes.https, ssh: { ...modes.ssh, privateKey: "secret-sentinel" } },
    { ...modes, token: "secret-sentinel" },
  ]) {
    const unchanged = persist({ schemaVersion: 2, pack: { ...legacy.pack, remoteUrl: remote, credentials }, syncModel });
    assert.throws(() => loadSyncModelConfig(paths), (error: Error) =>
      /Invalid pack.credentials/.test(error.message) && !error.message.includes("secret-sentinel"));
    unchanged();
  }
});

test("v2 view rejects unknown schema versions and malformed switch types without saving", (t) => {
  const { paths, legacy, persist } = fixture(t);
  const pack = { ...legacy.pack, credentials: modes };
  for (const schemaVersion of [0, 3, null, "2"]) {
    const unchanged = persist({ schemaVersion, pack, syncModel: switches(true, false, false) });
    assert.throws(() => loadSyncModelConfig(paths), /Unsupported local config schemaVersion/);
    unchanged();
  }
  for (const syncModel of [undefined, { ...switches(true, false, false), pull: { enabled: false } },
    { ...switches(true, false, false), evolve: { enabled: "false" } }]) {
    const unchanged = persist({ schemaVersion: 2, pack, syncModel });
    assert.throws(() => loadSyncModelConfig(paths), /Invalid syncModel/);
    unchanged();
  }
});
