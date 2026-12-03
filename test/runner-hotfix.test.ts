import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDoctor } from "../dist/commands/doctor.js";
import { createCliContext } from "../dist/cli/context.js";
import { buildRunnerCliInvocation, invokeRunner, runWithOptionalFallback } from "../dist/evolve/runners.js";
import { execCliSync } from "../dist/utils/proc.js";
import { RUNNER_STDERR_TAIL_LIMIT, readRunLogs } from "../dist/utils/run-log.js";

const spec = { adapter: "codex-cli", model: "default", timeoutSeconds: 10, effort: "xhigh" } as const;

test("failed child retains exit and redacted stderr tail, not argv, stdout or the prompt", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-runner-failure-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const context = createCliContext("evolve", { positional: ["evolve"], flags: { "evolver-home": root } },
    path.resolve(import.meta.dirname, "../dist/cli.js"));
  context.config.redaction.globalDenylistPatterns = ["company-internal-fixture"];
  const prompt = "private incident first line\nprivate incident second line";
  const secret = "fixtureBearer01234567890123456789";
  const script = path.join(root, "child.cjs");
  fs.writeFileSync(script, [
    'const prompt = process.argv.at(-1);',
    'console.log("raw model stdout");',
    'console.error("discard this old diagnostic " + "z".repeat(2900));',
    'console.error("argv: " + JSON.stringify(process.argv));',
    'console.error("echo: " + prompt.split("\\n")[1]);',
    'console.error(prompt);',
    'console.error("Authorization: Bearer " + ' + JSON.stringify(secret) + ');',
    'console.error("HTTP 400 FAILED_PRECONDITION company-internal-fixture");',
    'process.exitCode = 23;',
  ].join("\n"));

  await assert.rejects(context.logRun("evolve", { action: "daily" }, async () => {
    await invokeRunner(spec, prompt, {
      paths: context.paths,
      execCli(_command, _args, opts) {
        return execCliSync(process.execPath, [script, "--private-command-arg", prompt],
          { cwd: opts?.cwd, stdio: opts?.stdio });
      },
    });
  }), /^Error: codex-cli failed \(exit 23\)$/);
  await context.logRun("evolve", {}, () => undefined);
  const logs = readRunLogs(context.paths).entries;
  assert.equal(logs[0]?.status, "ok");
  const failed = logs[1]!;
  assert.equal(failed.status, "error");
  assert.equal(failed.error, "codex-cli failed (exit 23)");
  assert.equal(failed.runnerFailure?.runner, "codex-cli");
  assert.equal(failed.runnerFailure?.exitCode, 23);
  assert.ok(failed.runnerFailure!.stderrTail.length <= RUNNER_STDERR_TAIL_LIMIT);
  assert.match(failed.runnerFailure!.stderrTail, /HTTP 400 FAILED_PRECONDITION <REDACTED:CUSTOM>$/);
  for (const raw of [secret, "company-internal-fixture", "private incident", "--private-command-arg", "raw model stdout", "discard this old diagnostic"]) {
    assert.ok(!fs.readFileSync(context.paths.runsLogFile, "utf8").includes(raw), "leaked " + raw);
  }
  const doctor = await runDoctor(context.config, context.paths, { pathEnv: "", skipPushCheck: true });
  const check = doctor.checks.find(({ name }) => name === "last-runner-failure");
  assert.equal(check?.status, "info");
  assert.match(check?.detail ?? "", /codex-cli failed \(exit 23\)/);
  assert.match(check?.detail ?? "", /HTTP 400 FAILED_PRECONDITION/);
});

test("a recovered child failure keeps null exit and a structured spawn code", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-runner-spawn-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const context = createCliContext("evolve", { positional: ["evolve"], flags: { "evolver-home": root } },
    path.resolve(import.meta.dirname, "../dist/cli.js"));
  await context.logRun("evolve", {}, async () => {
    const result = await runWithOptionalFallback({ primary: spec, fallback: { ...spec, adapter: "mock" } }, "fixture", {
      paths: context.paths, mockHandler: () => "fallback",
      execCli() { throw Object.assign(new Error("untrusted command"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null }); },
    });
    assert.equal(result.usedFallback, true);
    assert.equal(result.output, "fallback");
  });
  const entry = readRunLogs(context.paths).entries[0];
  assert.equal(entry?.status, "ok");
  assert.deepEqual(entry?.runnerFailure, {
    runner: "codex-cli", code: "ETIMEDOUT", signal: "SIGTERM", exitCode: null, stderrTail: "",
  });
  const cwd = path.join(root, "isolated");
  const inv = buildRunnerCliInvocation(spec, "fixture", cwd, true);
  assert.ok(inv?.args.includes("--ignore-user-config"));
  assert.ok(inv?.windowsPrompt.stdinArgs?.includes("--ignore-user-config"));
});
