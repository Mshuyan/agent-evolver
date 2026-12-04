import { loadConfig } from "../../config.js";
import { inspectRuleRemote, ruleGitEnv, validateRuleRemote } from "../../pack/git-transport.js";
import { checkPackPushReadiness } from "../../pack/push-check.js";
import {
  clearRuleHttpsCredential, generateRuleSshKey, getRuleHttpsCredentialStatus, getRuleSshKeyStatus,
  inspectRuleSshHost, saveRuleHttpsCredential, selectRuleSshKey, trustRuleSshHost,
} from "../../pack/rule-credentials.js";
import { withPackReconcileLock } from "../../sync/reconcile.js";
import { resolveGitRemote } from "../../utils/git.js";
import { rejectUnsupportedDryRun, textFlag } from "../args.js";
import type { CliContext } from "../context.js";

async function readCredential(): Promise<{ username: string; token: string }> {
  const invalid = () => new Error("HTTPS credential input must be one username/token JSON object on private stdin");
  if (process.stdin.isTTY) throw invalid();
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    length += bytes.length;
    if (length > 16_384) throw invalid();
    chunks.push(bytes);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw invalid(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const input = value as Record<string, unknown>;
  if (Object.keys(input).length !== 2 || typeof input.username !== "string" || typeof input.token !== "string") throw invalid();
  return { username: input.username, token: input.token };
}

/** Secret-bearing values only enter through the explicit HTTPS write operation. */
export async function credentials(context: CliContext): Promise<void> {
  const { positional, flags, paths } = context;
  const [, kind, action, argument] = positional;
  const allowed = kind === "https" ? ["status", "store", "clear"] :
    kind === "ssh" ? ["status", "generate", "select", "inspect-host", "trust-host"] : [];
  const testing = kind === "test" && positional.length === 2;
  if ((!testing && (!action || !allowed.includes(action))) || positional.length > 4 ||
      (argument !== undefined && action !== "select" && action !== "trust-host") ||
      Object.keys(flags).some((flag) => !["evolver-home", "dry-run", "expect-source"].includes(flag))) {
    throw new Error("Invalid credentials operation; pass secrets only through stdin");
  }
  const mutating = !testing && action !== "status" && action !== "inspect-host";
  const expectedSource = textFlag(flags, "expect-source");
  if (mutating) rejectUnsupportedDryRun(flags, "credentials");
  const input = kind === "https" && action === "store" ? await readCredential() : undefined;
  const run = async () => {
    const cfg = loadConfig(paths);
    if (cfg.schemaVersion !== 2) throw new Error("Rule credentials require v2 configuration");
    const configured = cfg.pack.remoteUrl;
    if (expectedSource !== undefined && expectedSource !== configured) {
      throw new Error("The configured rule repository changed; reload its settings before using credentials");
    }
    const source = configured ? resolveGitRemote(configured) : null;
    const requireSource = () => {
      if (!source) throw new Error("Configure the rule repository address first");
      validateRuleRemote(source, cfg.pack.branch);
      return source;
    };
    if (testing) {
      const target = requireSource();
      const env = ruleGitEnv(target, paths, cfg.pack.credentials);
      if (cfg.syncModel?.push.enabled) return checkPackPushReadiness(cfg, paths, { env });
      const probe = inspectRuleRemote(target, cfg.pack.branch, env);
      return { ok: probe.status === "ready" || probe.status === "empty", status: probe.status };
    }
    if (kind === "https") {
      if (cfg.pack.credentials?.https.mode !== "managed") throw new Error("Enable managed HTTPS credentials first");
      const target = requireSource();
      if (action === "status") return getRuleHttpsCredentialStatus(target, paths);
      if (input) return saveRuleHttpsCredential(target, paths, input);
      clearRuleHttpsCredential(target, paths);
      return { configured: false };
    }
    if (cfg.pack.credentials?.ssh.mode !== "managed") throw new Error("Enable managed SSH credentials first");
    if (action === "status") return getRuleSshKeyStatus(paths) ?? { configured: false };
    if (action === "generate") return generateRuleSshKey(paths);
    if (action === "select") {
      if (!argument) throw new Error("Select a public key path on the daemon host");
      return selectRuleSshKey(paths, argument);
    }
    const target = requireSource();
    return action === "inspect-host" ? inspectRuleSshHost(target, paths) : trustRuleSshHost(target, paths, argument);
  };
  const result = mutating ? await withPackReconcileLock(paths, run) : await run();
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (testing && "ok" in result && !result.ok) process.exitCode = 1;
}
