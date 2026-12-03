import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  DEFAULT_RUNNER_PROBE_TIMEOUT_MS,
  DEFAULT_TOOL_PROBE_TIMEOUT_MS,
  probeCommand,
  runDoctor,
} from "../dist/commands/doctor.js";
import { createDefaultConfig } from "../dist/config.js";
import { resolvePaths } from "../dist/paths.js";

function fixture(t: TestContext) {
  const temp = fs.realpathSync(os.tmpdir());
  const homeDir = fs.mkdtempSync(path.join(temp, "evolver-doctor-probe-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(homeDir)), temp);
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  const paths = resolvePaths({ homeDir });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.runner.primary.adapter = "antigravity-cli";
  config.paseo.enabled = "off";
  const binDir = path.join(homeDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  return { homeDir, paths, config, binDir };
}

function writeFakeBinary(binDir: string, name: string, jsSource: string): string {
  const scriptPath = path.join(binDir, "node_modules", "fake-probe-cli", `${name}.mjs`);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, jsSource, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@"node.exe" "%~dp0\\node_modules\\fake-probe-cli\\${name}.mjs" %*\r\n`,
      "utf8"
    );
    return cmdPath;
  }
  const shPath = path.join(binDir, name);
  const q = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  fs.writeFileSync(shPath, `#!/bin/sh\nexec ${q(process.execPath)} ${q(scriptPath)} "$@"\n`, "utf8");
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

function assertFixtureExecutable(actual: string, expected: string): void {
  // PATH lookup can report PATHEXT's ".CMD" for a fixture written as ".cmd".
  const comparable = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  assert.equal(comparable(actual), comparable(expected));
}

test("default probe timeouts leave headroom for emulated or slow runners", () => {
  assert.ok(DEFAULT_RUNNER_PROBE_TIMEOUT_MS >= 10_000);
  assert.ok(DEFAULT_TOOL_PROBE_TIMEOUT_MS >= 5_000);
});

test("empty pathEnv reports not_found without invoking missing binaries", async (t) => {
  const { paths, config } = fixture(t);
  assert.deepEqual(probeCommand("agy", { pathEnv: "" }), { state: "not_found" });
  assert.deepEqual(probeCommand("git", { pathEnv: "" }), { state: "not_found" });

  const report = await runDoctor(config, paths, { pathEnv: "" });
  const runnerCheck = report.checks.find((c) => c.name === "primary-runner");
  const gitCheck = report.checks.find((c) => c.name === "git");
  const zstdCheck = report.checks.find((c) => c.name === "zstd-fallback");

  assert.equal(runnerCheck?.status, "warn");
  assert.match(runnerCheck?.detail ?? "", /not found on PATH/);
  assert.equal(gitCheck?.status, "fail");
  assert.equal(gitCheck?.detail, "git not found");
  assert.equal(zstdCheck?.status, "info");
  assert.equal(zstdCheck?.detail, "zstd CLI missing (pure-Node multi-frame decoder active)");
});

test("slow runner within timeout and zero-exit empty stdout both report ok", async (t) => {
  const { paths, config, binDir } = fixture(t);
  const slowExe = writeFakeBinary(
    binDir,
    "agy",
    "setTimeout(() => { process.stdout.write('\\n  1.5.22  \\n'); }, 150);\n"
  );
  const slowProbe = probeCommand("agy", { pathEnv: binDir, timeoutMs: 3000 });
  assert.equal(slowProbe.state, "ok");
  assertFixtureExecutable(slowProbe.executable, slowExe);
  assert.equal(slowProbe.version, "1.5.22");

  const slowReport = await runDoctor(config, paths, { pathEnv: binDir, runnerTimeoutMs: 3000 });
  const slowCheck = slowReport.checks.find((c) => c.name === "primary-runner");
  assert.equal(slowCheck?.status, "ok");
  assert.equal(slowCheck?.detail, "antigravity-cli (agy) available (1.5.22)");

  const silentExe = writeFakeBinary(binDir, "agy", "process.stdout.write('   \\n');\n");
  const silentProbe = probeCommand("agy", { pathEnv: binDir });
  assert.equal(silentProbe.state, "ok");
  assertFixtureExecutable(silentProbe.executable, silentExe);
  assert.equal(silentProbe.version, null);

  const silentReport = await runDoctor(config, paths, { pathEnv: binDir });
  const silentCheck = silentReport.checks.find((c) => c.name === "primary-runner");
  assert.equal(silentCheck?.status, "ok");
  assert.equal(silentCheck?.detail, `antigravity-cli (agy) available (${silentProbe.executable})`);
});

test("timed-out and failing executables distinguish timeout/error from not found", async (t) => {
  const { paths, config, binDir } = fixture(t);
  const slowExe = writeFakeBinary(binDir, "agy", "setTimeout(() => {}, 2000);\n");
  const timeoutProbe = probeCommand("agy", { pathEnv: binDir, timeoutMs: 120 });
  assert.equal(timeoutProbe.state, "timeout");
  assertFixtureExecutable(timeoutProbe.executable, slowExe);
  assert.equal(timeoutProbe.timeoutMs, 120);

  const timeoutReport = await runDoctor(config, paths, { pathEnv: binDir, runnerTimeoutMs: 120 });
  const timeoutCheck = timeoutReport.checks.find((c) => c.name === "primary-runner");
  assert.equal(timeoutCheck?.status, "warn");
  assert.match(timeoutCheck?.detail ?? "", /found at /);
  assert.match(timeoutCheck?.detail ?? "", /timed out after 120ms/);
  assert.doesNotMatch(timeoutCheck?.detail ?? "", /not found on PATH/);

  const brokenExe = writeFakeBinary(
    binDir,
    "agy",
    "process.stderr.write('broken wrapper\\nsecond line\\n'); process.exit(2);\n"
  );
  const errorProbe = probeCommand("agy", { pathEnv: binDir });
  assert.equal(errorProbe.state, "error");
  assertFixtureExecutable(errorProbe.executable, brokenExe);
  assert.match(errorProbe.reason, /exit 2/);
  assert.match(errorProbe.reason, /broken wrapper/);

  const errorReport = await runDoctor(config, paths, { pathEnv: binDir });
  const errorCheck = errorReport.checks.find((c) => c.name === "primary-runner");
  assert.equal(errorCheck?.status, "warn");
  assert.match(errorCheck?.detail ?? "", /found at /);
  assert.match(errorCheck?.detail ?? "", /failed/);
  assert.match(errorCheck?.detail ?? "", /broken wrapper/);
  assert.doesNotMatch(errorCheck?.detail ?? "", /not found on PATH/);
});
