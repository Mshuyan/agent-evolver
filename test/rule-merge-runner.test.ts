import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { invokeRunner } from "../dist/evolve/runners.js";
import { resolvePaths } from "../dist/paths.js";
import type { RunnerSpec } from "../dist/types.js";

const spec = (adapter: RunnerSpec["adapter"]): RunnerSpec => ({ adapter, model: "default", timeoutSeconds: 5 });

test("rule decisions use isolated, read-only CLI invocations and accept only stdout", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-merge-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: root, evolverHome: path.join(root, "core") });
  const decisions = ["codex-cli", "antigravity-cli", "claude-cli"] as const;
  for (const adapter of decisions) {
    let cwd: string | undefined;
    const result = await invokeRunner(spec(adapter), "fixture prompt", {
      paths, ...{ ruleDecision: true },
      execCli(command, args, opts) {
        cwd = String(opts?.cwd);
        assert.equal(path.dirname(cwd), path.join(paths.privateDir, "runner-work"));
        assert.ok(!fs.existsSync(path.join(cwd, ".git")));
        assert.deepEqual(opts?.stdio, ["pipe", "pipe", "pipe"]);
        if (command === "codex") {
          for (const value of ["--sandbox", "read-only", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "never"]) {
            assert.ok(args.includes(value), value);
          }
        } else if (command === "agy") {
          const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
          for (const denied of ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "read_url(*)"]) {
            assert.ok(settings.permissions.deny.includes(denied), denied);
          }
          assert.ok(!args.includes("--dangerously-skip-permissions"));
        } else {
          assert.equal(command, "claude");
          assert.ok(args.includes("--bare"));
          assert.equal(args[args.indexOf("--tools") + 1], "");
          assert.equal(args[args.indexOf("--disallowedTools") + 1], "*");
        }
        return '{"files":{"CORE.md":"decided"}}';
      },
    });
    assert.deepEqual(JSON.parse(result), { files: { "CORE.md": "decided" } });
    assert.ok(cwd && !fs.existsSync(cwd));
  }
});

test("rule resolution never launches an adapter without a verified restriction or ambient agy hooks", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-merge-runner-unsafe-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: root, evolverHome: path.join(root, "core") });
  const config = path.join(root, ".gemini", "config");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, "hooks.json"), '{"configured-hook":{}}');
  let calls = 0;
  for (const adapter of ["opencode-cli", "dsh-cli", "antigravity-cli"] as const) {
    await assert.rejects(invokeRunner(spec(adapter), "fixture", {
      paths, ...{ ruleDecision: true }, execCli() { calls++; return "must not run"; },
    }), /not eligible for rule decisions/i);
  }
  assert.equal(calls, 0);
});
