import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pokeAntigravityAccounts } from "../dist/evolve/quota-retry.js";
import { isQuotaExhaustedText, isQuotaRunnerError, runnerProcessError } from "../dist/evolve/runner-diagnostics.js";
import { runWithOptionalFallback } from "../dist/evolve/runners.js";
import { resolvePaths } from "../dist/paths.js";
import { writeJsonAtomic } from "../dist/utils/fs.js";

test("isQuotaExhaustedText matches quota errors and excludes server overload or context limit", () => {
  assert.equal(isQuotaExhaustedText("429 RESOURCE_EXHAUSTED: You have exhausted your capacity on this model."), true);
  assert.equal(isQuotaExhaustedText("Your account quota has been exhausted (ACCOUNT_QUOTA_EXHAUSTED)"), true);
  assert.equal(isQuotaExhaustedText("当前账号额度已耗尽，请切换"), true);
  assert.equal(isQuotaExhaustedText("503 service temporarily at capacity (overloaded)"), false);
  assert.equal(isQuotaExhaustedText("maximum context length exceeded"), false);
});

test("runnerProcessError marks quota errors via WeakSet without exposing raw stderr", () => {
  const quotaErr = runnerProcessError(
    "antigravity-cli",
    { status: 1, stderr: "Secret token sk-123: Your model quota has been exhausted" },
    "secret prompt",
  );
  assert.equal(isQuotaRunnerError(quotaErr), true);
  assert.doesNotMatch(quotaErr.message, /Your model quota/);
  assert.doesNotMatch(quotaErr.message, /sk-123/);

  const normalErr = runnerProcessError(
    "antigravity-cli",
    { status: 1, stderr: "503 overloaded_error" },
    "secret prompt",
  );
  assert.equal(isQuotaRunnerError(normalErr), false);
});

test("pokeAntigravityAccounts integrates with real endpoint socket and fails open when Paseo is absent", async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-poke-e2e-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir });

  // Absent Paseo endpoint -> returns false quietly without throwing.
  assert.equal(await pokeAntigravityAccounts(paths, "gemini-4-neon", 300), false);

  // Start real local socket server mirroring RuntimeBroker's poke-quota-check protocol.
  const pluginDataDir = path.join(paths.paseoDir, "plugin-data", "antigravity-accounts");
  fs.mkdirSync(pluginDataDir, { recursive: true });
  const address = process.platform === "win32"
    ? `\\\\.\\pipe\\ae-test-poke-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
    : path.join(pluginDataDir, "test-broker.sock");
  const token = crypto.randomBytes(32).toString("hex");
  const received: Array<Record<string, unknown>> = [];

  const server = net.createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      received.push(msg);
      if (msg.type === "poke-quota-check" && msg.token === token) {
        socket.write(`${JSON.stringify({ type: "poke-ack", ok: true })}\n`);
        socket.end();
      } else {
        socket.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => resolve());
  });
  t.after(() => server.close());

  writeJsonAtomic(path.join(pluginDataDir, "runtime-endpoint.json"), {
    version: 1,
    address,
    token,
    pid: process.pid,
  });

  const ok = await pokeAntigravityAccounts(paths, "gemini-4-neon", 1_000);
  assert.equal(ok, true);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    type: "poke-quota-check",
    token,
    model: "gemini-4-neon",
  });
});

test("runWithOptionalFallback pokes, waits, retries once on quota exhaustion, and falls back only after retry fails", async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-quota-retry-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir });

  // Case 1: Primary antigravity-cli fails with quota error -> poke + wait -> primary retry succeeds.
  let calls = 0;
  let pokedModel: string | undefined;
  let sleptMs: number | undefined;
  const recovered = await runWithOptionalFallback(
    {
      primary: { adapter: "antigravity-cli", model: "gemini-4-neon", timeoutSeconds: 10 },
      fallback: { adapter: "claude-cli", model: "default", timeoutSeconds: 10 },
    },
    "prompt",
    {
      paths,
      quotaRetryDelayMs: 123,
      pokeQuotaCheck: async (_p, model) => {
        pokedModel = model;
        return true;
      },
      sleep: async (ms) => { sleptMs = ms; },
      execCli: (cmd) => {
        calls++;
        if (cmd === "agy" && calls === 1) {
          throw Object.assign(new Error("exit 1"), { status: 1, stderr: "You have exhausted your quota on this model" });
        }
        return "recovered-from-primary";
      },
    },
  );
  assert.equal(recovered.output, "recovered-from-primary");
  assert.equal(recovered.usedFallback, false);
  assert.equal(pokedModel, "gemini-4-neon");
  assert.equal(sleptMs, 123);
  assert.equal(calls, 2);

  // Case 2: Primary retries after wait (standalone, no Paseo) and fails again -> falls back to secondary runner.
  const sequence: string[] = [];
  let waitCount = 0;
  const fellBack = await runWithOptionalFallback(
    {
      primary: { adapter: "antigravity-cli", model: "default", timeoutSeconds: 10 },
      fallback: { adapter: "codex-cli", model: "default", timeoutSeconds: 10 },
    },
    "prompt",
    {
      paths,
      quotaRetryDelayMs: 50,
      sleep: async () => { waitCount++; },
      execCli: (cmd) => {
        sequence.push(cmd);
        if (cmd === "agy") {
          throw Object.assign(new Error("exit 1"), { status: 1, stdout: "429 RESOURCE_EXHAUSTED: MODEL_QUOTA_EXCEEDED" });
        }
        return "fallback-ok";
      },
    },
  );
  assert.equal(fellBack.output, "fallback-ok");
  assert.equal(fellBack.usedFallback, true);
  assert.equal(waitCount, 1);
  assert.deepEqual(sequence, ["agy", "agy", "codex"]);

  // Case 3: Non-quota failure does NOT wait or retry primary -> goes straight to fallback.
  const nonQuotaSeq: string[] = [];
  let nonQuotaWaits = 0;
  const straightFallback = await runWithOptionalFallback(
    {
      primary: { adapter: "antigravity-cli", model: "default", timeoutSeconds: 10 },
      fallback: { adapter: "codex-cli", model: "default", timeoutSeconds: 10 },
    },
    "prompt",
    {
      paths,
      quotaRetryDelayMs: 50,
      sleep: async () => { nonQuotaWaits++; },
      execCli: (cmd) => {
        nonQuotaSeq.push(cmd);
        if (cmd === "agy") {
          throw Object.assign(new Error("exit 1"), { status: 1, stderr: "503 overloaded_error" });
        }
        return "fallback-direct";
      },
    },
  );
  assert.equal(straightFallback.output, "fallback-direct");
  assert.equal(nonQuotaWaits, 0);
  assert.deepEqual(nonQuotaSeq, ["agy", "codex"]);
});
