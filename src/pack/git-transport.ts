import fs from "node:fs";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import type { PackCredentialsConfig } from "../types.js";
import { runGit } from "../utils/git.js";
import { detectRemoteProtocol } from "./push-check.js";

const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function regularFile(file: string): fs.Stats {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error("Managed Git credential files are not ready");
  return stat;
}

function validateRuleAddress(source: string): void {
  if (!source.trim() || source.startsWith("-") || /[\u0000-\u001f\u007f]/.test(source) ||
      /^\w[\w-]*::/.test(source)) throw new Error("Invalid rule repository address");
  const protocol = detectRemoteProtocol(source);
  if (source.includes("://")) {
    let url: URL;
    try { url = new URL(source); } catch { throw new Error("Invalid rule repository URL"); }
    if (!["https:", "http:", "ssh:", "file:"].includes(url.protocol) || url.password ||
        (protocol === "https" && url.username) || url.search || url.hash) {
      throw new Error("Rule repository URL must not embed credentials, query parameters or fragments");
    }
  }
}

export function validateRuleRemote(source: string, branch: string): void {
  validateRuleAddress(source);
  if (!branch || branch.startsWith("-") || branch.startsWith("refs/")) throw new Error("Invalid rule repository branch");
  try { runGit(["check-ref-format", "refs/heads/" + branch]); }
  catch { throw new Error("Invalid rule repository branch"); }
}

function configureGit(env: NodeJS.ProcessEnv, pairs: Array<[string, string]>): void {
  let index = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("Invalid Git process configuration");
  for (const [name, value] of pairs) {
    env["GIT_CONFIG_KEY_" + index] = name;
    env["GIT_CONFIG_VALUE_" + index++] = value;
  }
  env.GIT_CONFIG_COUNT = String(index);
}

/** Settings are applied only to the chosen Git child process, including its first clone. */
export function ruleGitEnv(source: string, paths: EvolverPaths, credentials?: PackCredentialsConfig): NodeJS.ProcessEnv {
  if (credentials) validateRuleAddress(source);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" };
  const protocol = detectRemoteProtocol(source);
  if (protocol === "ssh" && credentials?.ssh.mode === "managed") {
    const root = path.join(paths.privateDir, "git-ssh");
    const key = path.join(root, "id_ed25519");
    const knownHosts = path.join(root, "known_hosts");
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Managed SSH directory is not ready");
    const stat = regularFile(key);
    regularFile(knownHosts);
    if (process.platform !== "win32" && (stat.mode & 0o077)) throw new Error("Managed SSH key is not private");
    env.GIT_SSH_COMMAND = [
      "ssh", "-i", shellWord(key), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
      "-o", shellWord("UserKnownHostsFile=" + knownHosts), "-o", "StrictHostKeyChecking=yes",
      "-o", "GlobalKnownHostsFile=none",
    ].join(" ");
  }
  if (protocol === "https" && credentials?.https.mode === "managed") {
    if (!/^https:\/\//i.test(source)) throw new Error("Managed HTTPS credentials require HTTPS");
    const fallback = path.join(paths.privateDir, "git-credentials");
    let hasSystemHelper = false;
    try { hasSystemHelper = Boolean(runGit(["config", "--get-urlmatch", "credential.helper", source], { env })); }
    catch (error) {
      if ((error as { status?: number }).status !== 1) throw new Error("Cannot determine the configured Git credential helper");
    }
    if (!hasSystemHelper && process.platform === "linux" && fs.lstatSync(fallback, { throwIfNoEntry: false })) {
      const stat = regularFile(fallback);
      if ((stat.mode & 0o077) !== 0) throw new Error("Private HTTPS credential store must be mode 0600");
      configureGit(env, [["credential.helper", ""], ["credential.helper", "store --file=" + shellWord(fallback)],
        ["credential.useHttpPath", "true"]]);
    }
    // Otherwise use the installed system helper. No helper or secret is provisioned here.
  }
  return env;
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
