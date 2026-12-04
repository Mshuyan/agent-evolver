import type { EvolverPaths } from "../paths.js";
import type { PackCredentialsConfig } from "../types.js";
import { runGit } from "../utils/git.js";
import { detectRemoteProtocol } from "./push-check.js";
import { managedHttpsTransport, managedSshCommand, ruleCredentialEnv, validateRuleAddress, type RuleCredentialRuntime } from "./rule-credentials.js";

export function validateRuleRemote(source: string, branch: string): void {
  validateRuleAddress(source);
  if (!branch || branch.startsWith("-") || branch.startsWith("refs/")) throw new Error("Invalid rule repository branch");
  try { runGit(["check-ref-format", "refs/heads/" + branch]); }
  catch { throw new Error("Invalid rule repository branch"); }
}

/** Settings are applied only to the chosen Git child process, including its first clone. */
export function ruleGitEnv(source: string, paths: EvolverPaths, credentials?: PackCredentialsConfig,
    runtime?: RuleCredentialRuntime): NodeJS.ProcessEnv {
  if (credentials) validateRuleAddress(source);
  const protocol = detectRemoteProtocol(source);
  if (protocol === "ssh" && credentials?.ssh.mode === "managed") {
    const env = ruleCredentialEnv(runtime);
    env.GIT_SSH_COMMAND = managedSshCommand(source, paths);
    env.GIT_SSH_VARIANT = "ssh";
    return env;
  }
  if (protocol === "https" && credentials?.https.mode === "managed") {
    return managedHttpsTransport(source, paths, runtime).env;
  }
  return { ...(runtime?.env ?? process.env), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" };
}

export type RuleRemoteProbe =
  | { status: "ready"; head: string }
  | { status: "empty" | "missing-branch" | "auth" | "host-key" | "unreachable" };

export function inspectRuleRemote(source: string, branch: string, env: NodeJS.ProcessEnv): RuleRemoteProbe {
  try {
    const refs = runGit(["ls-remote", "--", source], { env, timeoutMs: 15_000 });
    if (!refs) return { status: "empty" };
    const found = refs.split("\n").map((line) => line.trim().split(/\s+/)).find(([, ref]) => ref === "refs/heads/" + branch);
    return found && /^[0-9a-f]{40,64}$/.test(found[0] ?? "") ? { status: "ready", head: found[0]! } : { status: "missing-branch" };
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    if (/host key verification failed|remote host identification has changed/i.test(stderr)) return { status: "host-key" };
    if (/authentication failed|permission denied|could not read (?:username|password)|terminal prompts disabled|requested URL returned error: (?:401|403)/i.test(stderr)) {
      return { status: "auth" };
    }
    return { status: "unreachable" };
  }
}

export function requireRuleRemote(probe: RuleRemoteProbe): asserts probe is Extract<RuleRemoteProbe, { status: "ready" }> {
  if (probe.status === "ready") return;
  if (probe.status === "missing-branch") throw new Error("Configured branch is missing in the rule repository");
  if (probe.status === "empty") throw new Error("Rule repository is not initialized");
  if (probe.status === "auth") throw new Error("Rule repository authentication failed; verify the Git credentials");
  if (probe.status === "host-key") throw new Error("Rule repository host key verification failed");
  throw new Error("Rule repository could not be reached");
}
