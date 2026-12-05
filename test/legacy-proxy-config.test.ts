import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDefaultConfig, loadConfig } from "../dist/config.js";
import { invokeRunner, runnerProcessEnv } from "../dist/evolve/runners.js";
import { resolvePaths } from "../dist/paths.js";
import { writeJsonAtomic } from "../dist/utils/fs.js";

test("legacy runner.proxy in config loads without error and does not inject proxy env vars", async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-legacy-proxy-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir });
  const base = createDefaultConfig(paths, { detectRunner: false });
  writeJsonAtomic(paths.configFile, {
    ...base,
    runner: {
      ...base.runner,
      proxy: "socks5://127.0.0.1:17870",
    },
  });

  const loaded = loadConfig(paths);
  assert.equal(loaded.runner.primary.adapter, base.runner.primary.adapter);
  assert.equal(runnerProcessEnv({}), undefined);
  assert.deepEqual(runnerProcessEnv({ ruleDecision: true }, { PATH: "/usr/bin" }), {
    PATH: "/usr/bin",
    AGENT_EVOLVER_RULE_DECISION: "1",
  });

  let capturedEnv: NodeJS.ProcessEnv | undefined;
  await invokeRunner(
    { adapter: "claude-cli", model: "default", timeoutSeconds: 30 },
    "ping",
    {
      paths,
      execCli: (_cmd, _args, opts) => {
        capturedEnv = opts?.env;
        return "ok";
      },
    }
  );
  assert.equal(capturedEnv, undefined);
});
