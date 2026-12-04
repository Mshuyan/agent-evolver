import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  createDefaultConfig, loadConfig, loadSyncModelConfig, saveConfig, saveSyncModelConfig, setConfigByDotPath,
} from "../dist/config.js";
import { invokeReviewer, runnerProcessEnv, runWithOptionalFallback } from "../dist/evolve/runners.js";
import { resolvePaths } from "../dist/paths.js";
import type { EvolverConfig, RunnerSpec } from "../dist/types.js";
import type { execCliSync } from "../dist/utils/proc.js";

const PROXY = "socks5://127.0.0.1:17870";

function sandbox(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ae-runner-proxy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: path.join(root, "home"), evolverHome: path.join(root, "state") });
  fs.mkdirSync(paths.privateDir, { recursive: true });
  return paths;
}

const spec = (model: string): RunnerSpec => ({ adapter: "claude-cli", model, timeoutSeconds: 30 });

test("runner proxy env replaces inherited proxy variables and keeps loopback direct", () => {
  assert.equal(runnerProcessEnv({}, { PATH: "/bin" }, "linux"), undefined, "no proxy, no change: inherit as is");

  const linux = runnerProcessEnv({ proxy: PROXY }, {
    PATH: "/bin", http_proxy: "http://old:1", HTTPS_PROXY: "http://old:2", NO_PROXY: "corp.local, 10.0.0.0/8", no_proxy: "corp.local",
  }, "linux")!;
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) assert.equal(linux[key], PROXY, key);
  assert.equal(linux.NO_PROXY, "corp.local,10.0.0.0/8,localhost,127.0.0.1,::1");
  assert.equal(linux.no_proxy, linux.NO_PROXY);
  assert.equal(linux.PATH, "/bin");
  assert.equal(linux.AGENT_EVOLVER_RULE_DECISION, undefined);

  const windows = runnerProcessEnv({ proxy: PROXY, ruleDecision: true }, { Path: "C:\\bin", Https_Proxy: "http://old:3" }, "win32")!;
  assert.deepEqual(Object.keys(windows).filter((key) => /_proxy$/i.test(key)).sort(), ["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"],
    "one spelling per variable on case-insensitive Windows");
  assert.equal(windows.HTTPS_PROXY, PROXY);
  assert.equal(windows.NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(windows.AGENT_EVOLVER_RULE_DECISION, "1");

  const decisionOnly = runnerProcessEnv({ ruleDecision: true }, { http_proxy: "http://keep:1" }, "linux")!;
  assert.equal(decisionOnly.http_proxy, "http://keep:1", "without a configured proxy, inherited routes stay untouched");
});

test("configured runner proxy reaches primary, fallback and reviewer processes", async (t) => {
  const paths = sandbox(t);
  const seen: Array<{ model: string; proxy?: string }> = [];
  const execCli: typeof execCliSync = (_cmd, args, opts) => {
    const model = args[args.indexOf("--model") + 1]!;
    seen.push({ model, proxy: opts?.env?.HTTPS_PROXY });
    if (model === "primary") throw Object.assign(new Error("primary down"), { status: 1 });
    return "ok";
  };
  const runner = { primary: spec("primary"), fallback: spec("fallback"), reviewer: spec("reviewer"), proxy: PROXY };
  const run = await runWithOptionalFallback(runner, "prompt", { paths, execCli });
  assert.equal(run.usedFallback, true);
  await invokeReviewer({ runner } as unknown as EvolverConfig, "prompt", { paths, execCli });
  assert.deepEqual(seen, [
    { model: "primary", proxy: PROXY }, { model: "fallback", proxy: PROXY }, { model: "reviewer", proxy: PROXY },
  ]);

  seen.length = 0;
  await runWithOptionalFallback({ ...runner, primary: spec("direct"), proxy: null }, "prompt", { paths, execCli });
  assert.deepEqual(seen, [{ model: "direct", proxy: undefined }], "no proxy configured: inherit the caller's environment");
});

test("runner.proxy is validated, survives v1 and v2 config files, and partial runner patches keep it", (t) => {
  const paths = sandbox(t);
  const base = createDefaultConfig(paths, { detectRunner: false });
  const configured = setConfigByDotPath(base, "runner.proxy", PROXY);
  assert.equal(configured.runner.proxy, PROXY);
  for (const bad of ["127.0.0.1:17870", "ftp://127.0.0.1:21", "socks5://user:secret@127.0.0.1:17870", "http://127.0.0.1:7897/path", "http://h:1?x=1"]) {
    assert.throws(() => setConfigByDotPath(base, "runner.proxy", bad), /runner\.proxy/, bad);
  }
  assert.equal(setConfigByDotPath(configured, "runner.proxy", "null").runner.proxy, null);
  assert.equal(setConfigByDotPath(configured, "runner.primary.model", "other").runner.proxy, PROXY,
    "the settings page saves primary/fallback/reviewer only");

  saveConfig(paths, configured);
  assert.equal(loadConfig(paths).runner.proxy, PROXY, "v1 file");
  saveSyncModelConfig(paths, loadSyncModelConfig(paths));
  assert.equal(JSON.parse(fs.readFileSync(paths.configFile, "utf8")).schemaVersion, 2);
  assert.equal(loadConfig(paths).runner.proxy, PROXY, "v2 file");

  fs.writeFileSync(paths.configFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(paths.configFile, "utf8")),
    runner: { ...configured.runner, proxy: "socks5://u:p@127.0.0.1:1" } }));
  assert.throws(() => loadConfig(paths), /runner\.proxy/, "a hand-edited invalid proxy fails loudly instead of leaking");
});
