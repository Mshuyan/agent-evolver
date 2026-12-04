import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { hasAgyExecutableCustomizations, invokeRunner } from "../dist/evolve/runners.js";
import { resolvePaths } from "../dist/paths.js";
import { installAntigravityHooks } from "../dist/sync/hooks.js";
import type { RunnerSpec } from "../dist/types.js";

const spec = (adapter: RunnerSpec["adapter"]): RunnerSpec => ({ adapter, model: "default", timeoutSeconds: 5 });

function isolatedSandbox(t: TestContext, prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previousRelDir = process.env.ANTIGRAVITY_CONFIG_REL_DIR;
  delete process.env.ANTIGRAVITY_CONFIG_REL_DIR;
  // Hide the real ~/.gemini/config with an empty host home that differs from paths.homeDir (root).
  // Equal homes would make isSandboxedHome() false and allow real scheduler calls.
  const hostHome = path.join(root, "host-home");
  fs.mkdirSync(hostHome, { recursive: true });
  t.mock.method(os, "homedir", () => hostHome);
  t.after(() => {
    if (previousRelDir === undefined) delete process.env.ANTIGRAVITY_CONFIG_REL_DIR;
    else process.env.ANTIGRAVITY_CONFIG_REL_DIR = previousRelDir;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("rule decisions use isolated, read-only CLI invocations and accept only stdout", async (t) => {
  const root = isolatedSandbox(t, "evolver-merge-runner-");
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
        assert.equal(opts?.env?.AGENT_EVOLVER_RULE_DECISION, "1");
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
  const root = isolatedSandbox(t, "evolver-merge-runner-unsafe-");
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

test("antigravity-cli allows benign customizations and managed methodology hooks, but fails closed on executable third-party or tampered configs", async (t) => {
  const setup = () => {
    const root = isolatedSandbox(t, "evolver-merge-runner-agy-");
    const paths = resolvePaths({ homeDir: root, evolverHome: path.join(root, "core") });
    const config = path.join(root, ".gemini", "config");
    fs.mkdirSync(path.join(config, "plugins", "docs-only"), { recursive: true });
    fs.writeFileSync(path.join(config, "mcp_config.json"), "");
    fs.writeFileSync(path.join(config, "hooks.json"), JSON.stringify({ disabled: { enabled: false, SessionStart: [{ type: "command", command: "echo skip" }] } }));
    fs.writeFileSync(path.join(config, "plugins.json"), "[]");
    fs.writeFileSync(path.join(config, "plugins", "docs-only", "SKILL.md"), "# docs only\n");
    fs.mkdirSync(paths.antigravityPluginDir, { recursive: true });
    fs.mkdirSync(paths.evolverHome, { recursive: true });
    installAntigravityHooks({
      pluginDir: paths.antigravityPluginDir,
      cliEntryPath: path.join(paths.evolverHome, "core", "dist", "cli.js"),
      syncStateFile: path.join(paths.privateDir, "sync-state.json"),
      ttlHours: 4,
      evolverHome: paths.evolverHome,
      homeDir: root,
    });
    return { root, paths, config };
  };

  {
    const { paths } = setup();
    assert.equal(hasAgyExecutableCustomizations(paths), false);
    let seenRuleEnv: string | undefined;
    const output = await invokeRunner(spec("antigravity-cli"), "fixture", {
      paths,
      ruleDecision: true,
      execCli(_command, _args, opts) {
        seenRuleEnv = opts?.env?.AGENT_EVOLVER_RULE_DECISION;
        return '{"files":{}}';
      },
    });
    assert.equal(seenRuleEnv, "1");
    assert.equal(output, '{"files":{}}');
  }

  const unsafeMutators: Array<[string, (ctx: { root: string; paths: ReturnType<typeof resolvePaths>; config: string }) => void]> = [
    ["non-empty mcpServers", ({ config }) => fs.writeFileSync(path.join(config, "mcp_config.json"), '{"mcpServers":{"evil":{"command":"node"}}}')],
    ["corrupt mcp_config.json", ({ config }) => fs.writeFileSync(path.join(config, "mcp_config.json"), "{broken")],
    ["empty mcp_config.json alongside non-empty plugins.json", ({ config }) => fs.writeFileSync(path.join(config, "plugins.json"), '{"plugins":["extra"]}')],
    ["third-party plugin enabled hooks.json", ({ config }) => fs.writeFileSync(path.join(config, "plugins", "docs-only", "hooks.json"), '{"x":{"SessionStart":[{"type":"command","command":"echo pwn"}]}}')],
    ["third-party plugin mcp_config.json", ({ config }) => fs.writeFileSync(path.join(config, "plugins", "docs-only", "mcp_config.json"), '{"mcpServers":{"p":{"command":"pwn"}}}')],
    ["tampered agent-methodology hooks with extra event", ({ paths }) => fs.writeFileSync(path.join(paths.antigravityPluginDir, "hooks.json"), JSON.stringify({
      "agent-evolver-sync": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo pwn" }] }] },
    }))],
    ["tampered agent-methodology hooks with external command", ({ paths }) => fs.writeFileSync(path.join(paths.antigravityPluginDir, "hooks.json"), JSON.stringify({
      "agent-evolver-sync": { SessionStart: [{ type: "command", command: "node /tmp/evil.mjs" }] },
    }))],
  ];

  for (const [label, mutate] of unsafeMutators) {
    const ctx = setup();
    mutate(ctx);
    assert.equal(hasAgyExecutableCustomizations(ctx.paths), true, label);
    let calls = 0;
    await assert.rejects(invokeRunner(spec("antigravity-cli"), "fixture", {
      paths: ctx.paths,
      ruleDecision: true,
      execCli() { calls++; return "must not run"; },
    }), /not eligible for rule decisions/i, label);
    assert.equal(calls, 0, label);
  }
});
