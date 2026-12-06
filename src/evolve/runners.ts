import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delayMs } from "node:timers/promises";
import { resolvePaths, type EvolverPaths } from "../paths.js";
import { isManagedAntigravityHooksOnly } from "../sync/hooks.js";
import type { EvolverConfig, ReviewerFeedback, RunnerSpec } from "../types.js";
import { execCliSync } from "../utils/proc.js";
import { isQuotaExhaustedText, isQuotaRunnerError, markQuotaRunnerError, runnerProcessError } from "./runner-diagnostics.js";
import { DEFAULT_QUOTA_RETRY_DELAY_MS, pokeAntigravityAccounts } from "./quota-retry.js";
import { acceptLintRepair, buildLintRepairPrompt, buildReviewerRepairPrompt, LintRepairPromptError, parseEvolutionProposal, parseLintRepairPatch, parseReviewerFeedback, selectLintRepairTargets, type LintRepairContext, type ReviewerRepairContext } from "./prompts.js";

export interface RunnerExecutionOptions {
  mockHandler?: (prompt: string) => string;
  execCli?: typeof execCliSync;
  paths?: EvolverPaths;
  /** Keep merge prompts detached from the user's Codex configuration. */
  ignoreCodexUserConfig?: boolean;
  /** Untrusted rule text is data. Only this enforced runner profile may see it. */
  ruleDecision?: boolean;
  beforeInvoke?: () => void;
  /** Delay before retrying once after a quota exhaustion error (defaults to 45s). */
  quotaRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  pokeQuotaCheck?: (paths: EvolverPaths, model?: string) => Promise<boolean>;
}

/**
 * Environment for a CLI runner process, or undefined to inherit unchanged.
 */
export function runnerProcessEnv(
  opts: Pick<RunnerExecutionOptions, "ruleDecision">,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv | undefined {
  if (!opts.ruleDecision) return undefined;
  return { ...base, AGENT_EVOLVER_RULE_DECISION: "1" };
}

function runnerEffort(spec: RunnerSpec): string | undefined {
  const value = spec.effort?.trim();
  return value && !/^(auto|default)$/i.test(value) ? value : undefined;
}

export function runnerWorkRoot(paths: EvolverPaths): string {
  return path.join(paths.privateDir, "runner-work");
}

const agyRuleSettings = JSON.stringify({
  allowNonWorkspaceAccess: false,
  toolPermission: "request-review",
  permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "unsandboxed(*)",
    "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"] },
});

/** Do not silently fall back to a writable CLI profile for a rule decision. */
export function supportsRuleDecisions(spec: RunnerSpec): boolean {
  return ["openai-compatible", "mock", "codex-cli", "antigravity-cli", "claude-cli"].includes(spec.adapter);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

type OptionalJsonResult = { kind: "missing" } | { kind: "empty" } | { kind: "unsafe" } | { kind: "json"; value: unknown };

function readOptionalJsonFile(file: string): OptionalJsonResult {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { kind: "missing" };
  if (stat.isSymbolicLink() || !stat.isFile()) return { kind: "unsafe" };
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { kind: "unsafe" };
  }
  if (raw.trim() === "") return { kind: "empty" };
  try {
    return { kind: "json", value: JSON.parse(raw) };
  } catch {
    return { kind: "unsafe" };
  }
}

function hasExecutableHooksFile(file: string, managedPluginDir?: string): boolean {
  const result = readOptionalJsonFile(file);
  if (result.kind === "missing" || result.kind === "empty") return false;
  if (result.kind === "unsafe" || !isPlainObject(result.value)) return true;
  if (managedPluginDir && isManagedAntigravityHooksOnly(managedPluginDir, result.value)) return false;
  for (const value of Object.values(result.value)) {
    if (!isPlainObject(value) || value.enabled !== false) return true;
  }
  return false;
}

function hasConfiguredMcpFile(file: string): boolean {
  const result = readOptionalJsonFile(file);
  if (result.kind === "missing" || result.kind === "empty") return false;
  if (result.kind === "unsafe" || !isPlainObject(result.value)) return true;
  if (Object.keys(result.value).some((key) => key !== "mcpServers")) return true;
  const servers = result.value.mcpServers;
  return !(servers === undefined || (isPlainObject(servers) && Object.keys(servers).length === 0));
}

function hasConfiguredPluginsManifest(file: string): boolean {
  const result = readOptionalJsonFile(file);
  if (result.kind === "missing" || result.kind === "empty") return false;
  if (result.kind === "unsafe") return true;
  if (Array.isArray(result.value)) return result.value.length > 0;
  if (!isPlainObject(result.value)) return true;
  const keys = Object.keys(result.value);
  if (keys.length === 0) return false;
  return !(keys.length === 1 && keys[0] === "plugins" && Array.isArray(result.value.plugins) && result.value.plugins.length === 0);
}

export function hasAgyExecutableCustomizations(paths: EvolverPaths): boolean {
  // Session permission settings do not disable startup hooks or plugin code.
  // Do not modify or copy the user's configuration or authentication material.
  if (process.env.ANTIGRAVITY_CONFIG_REL_DIR) return true;
  return [...new Set([paths.homeDir, os.homedir()])].some((home) => {
    const config = path.join(home, ".gemini", "config");
    const configStat = fs.lstatSync(config, { throwIfNoEntry: false });
    if (!configStat) return false;
    if (configStat.isSymbolicLink() || !configStat.isDirectory()) return true;
    if (hasExecutableHooksFile(path.join(config, "hooks.json"))) return true;
    if (hasConfiguredMcpFile(path.join(config, "mcp_config.json"))) return true;
    if (hasConfiguredPluginsManifest(path.join(config, "plugins.json"))) return true;
    const plugins = path.join(config, "plugins");
    const pluginsStat = fs.lstatSync(plugins, { throwIfNoEntry: false });
    if (!pluginsStat) return false;
    if (pluginsStat.isSymbolicLink() || !pluginsStat.isDirectory()) return true;
    return fs.readdirSync(plugins, { withFileTypes: true }).some((entry) => {
      if (!entry.isDirectory() || entry.isSymbolicLink()) return true;
      const pluginDir = path.join(plugins, entry.name);
      return hasConfiguredMcpFile(path.join(pluginDir, "mcp_config.json")) ||
        hasExecutableHooksFile(path.join(pluginDir, "hooks", "hooks.json")) ||
        hasExecutableHooksFile(path.join(pluginDir, "hooks.json"), entry.name === "agent-methodology" ? pluginDir : undefined);
    });
  });
}

export function buildRunnerCliInvocation(spec: RunnerSpec, prompt: string, cwd: string, ignoreCodexUserConfig = false, ruleDecision = false) {
  const effort = runnerEffort(spec);
  const cli = (command: string, args: string[], stdinArgs?: string[]) =>
    ({ command, args, windowsPrompt: { text: prompt, stdinArgs } });

  if (spec.adapter === "claude-cli") {
    const args = ["--output-format", "text", "--no-session-persistence", "--tools", "", "--disable-slash-commands"];
    if (ruleDecision) args.push("--bare", "--disallowedTools", "*", "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}');
    if (spec.model && spec.model !== "default") {
      args.push("--model", spec.model);
    }
    if (effort) args.push("--effort", effort);
    return cli("claude", ["-p", prompt, ...args], ["-p", ...args]);
  }

  if (spec.adapter === "antigravity-cli") {
    const args = ["-p", prompt, "--output-format", "text", "--disable-slash-commands"];
    if (ruleDecision) args.push("--mode=plan", "--settings", agyRuleSettings);
    if (spec.model && spec.model !== "default") {
      args.push("--model", spec.model);
    }
    if (effort) args.push("--effort", effort);
    return cli("agy", args);
  }

  if (spec.adapter === "opencode-cli") {
    const args = ["run"];
    if (spec.model && spec.model !== "default") {
      args.push("--model", spec.model);
    }
    if (effort) args.push("--variant", effort);
    return cli("opencode", [...args, prompt], args);
  }

  if (spec.adapter === "dsh-cli") {
    return cli("dsh", ["headless", prompt], ["headless", "-"]);
  }

  if (spec.adapter === "codex-cli") {
    // Codex returns the proposal on stdout. The core alone stages and publishes it.
    const args = ["exec", "--cd", cwd, "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check"];
    if (ignoreCodexUserConfig || ruleDecision) args.push("--ignore-user-config");
    if (ruleDecision) args.unshift("--ask-for-approval", "never");
    if (spec.model && spec.model !== "default") {
      args.push("-m", spec.model);
    }
    if (effort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
    return cli("codex", [...args, prompt], [...args, "-"]);
  }

  return null;
}

export async function invokeRunner(
  spec: RunnerSpec,
  prompt: string,
  opts?: RunnerExecutionOptions
): Promise<string> {
  opts?.beforeInvoke?.();
  const effort = runnerEffort(spec);
  const timeoutMs = Math.max(5, spec.timeoutSeconds || 600) * 1000;
  if (spec.adapter === "mock") {
    if (opts?.mockHandler) {
      return opts.mockHandler(prompt);
    }
    if (spec.mockResponsePath && fs.existsSync(spec.mockResponsePath)) {
      return fs.readFileSync(spec.mockResponsePath, "utf8");
    }
    throw new Error("Mock runner requires either mockHandler or valid mockResponsePath");
  }

  const root = runnerWorkRoot(opts?.paths ?? resolvePaths());
  if (opts?.ruleDecision && (!supportsRuleDecisions(spec) ||
      (spec.adapter === "antigravity-cli" && hasAgyExecutableCustomizations(opts.paths ?? resolvePaths())))) {
    throw new Error(spec.adapter + " is not eligible for rule decisions in this configuration");
  }
  const cli = buildRunnerCliInvocation(spec, prompt, root, opts?.ignoreCodexUserConfig, opts?.ruleDecision);
  if (cli) {
    let cwd: string | undefined;
    try {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      cwd = fs.mkdtempSync(path.join(root, "run-"));
      const invocation = buildRunnerCliInvocation(spec, prompt, cwd, opts?.ignoreCodexUserConfig, opts?.ruleDecision)!;
      const runnerEnv = runnerProcessEnv(opts ?? {});
      return (opts?.execCli ?? execCliSync)(invocation.command, invocation.args, {
        cwd,
        ...(runnerEnv ? { env: runnerEnv } : {}),
        stdio: ["pipe", "pipe", "pipe"],
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsPrompt: invocation.windowsPrompt,
      });
    } catch (error) {
      throw runnerProcessError(spec.adapter, error, prompt);
    } finally {
      if (cwd) {
        try { fs.rmSync(cwd, { recursive: true, force: true }); }
        catch { /* A process may still own a file. Never reuse this directory. */ }
      }
    }
  }

  if (spec.adapter === "openai-compatible") {
    const baseUrl = (spec.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(
      /\/+$/,
      ""
    );
    const apiKey = process.env[spec.apiKeyEnv ?? "OPENAI_API_KEY"];
    if (!apiKey) {
      throw new Error(
        `Missing API key env var "${spec.apiKeyEnv ?? "OPENAI_API_KEY"}" for openai-compatible runner`
      );
    }
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: spec.model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.2,
        ...(effort ? { reasoning_effort: effort } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      const body = await resp.text();
      const err = new Error(`Runner HTTP ${resp.status}: ${body}`);
      if (resp.status === 429 && isQuotaExhaustedText(body)) markQuotaRunnerError(err);
      throw err;
    }
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error("openai-compatible runner returned empty choice content");
    return text;
  }

  throw new Error(`Unsupported runner adapter: ${String(spec.adapter)}`);
}

/** Stable human-readable identifier for the runner that produced an output. */
function runnerLabel(spec: RunnerSpec): string {
  return `${spec.adapter}/${spec.model}`;
}

export interface FallbackRunOptions<T> extends RunnerExecutionOptions {
  /**
   * Optional parse/validate callback. When provided, its throw (e.g. invalid
   * JSON from the primary runner) also triggers the fallback retry, and the
   * validated value is returned as `parsed`.
   */
  parseAndValidate?: (raw: string) => T;
}

export interface FallbackRunResult<T> {
  output: string;
  /** Present only when `parseAndValidate` was supplied and succeeded. */
  parsed?: T;
  usedFallback: boolean;
  /** Identifier (`adapter/model`) of the runner that actually succeeded. */
  runnerUsed: string;
  /** Backward-compatible alias kept for existing callers. */
  usedRunner: RunnerSpec;
}

/**
 * Run the primary runner and fall back to `runnerConfig.fallback` when the
 * primary call throws OR the optional `parseAndValidate` callback throws
 * (e.g. the model emitted invalid JSON). Without `parseAndValidate` the
 * behavior is unchanged: raw output plus fallback bookkeeping.
 */
const failedFallbackAttempts = new WeakMap<Error, boolean>();
const invalidRunnerOutput = new WeakSet<Error>();

/** Every attempted invocation completed, but none returned a valid result for this unit. */
export function isInvalidRunnerOutput(error: unknown): boolean {
  return error instanceof Error && invalidRunnerOutput.has(error);
}

export function fallbackAttemptedOnFailure(error: unknown): boolean | undefined {
  return error instanceof Error ? failedFallbackAttempts.get(error) : undefined;
}

export async function runWithOptionalFallback<T = unknown>(
  runnerConfig: { primary: RunnerSpec; fallback: RunnerSpec | null },
  prompt: string,
  opts: FallbackRunOptions<T> = {}
): Promise<FallbackRunResult<T>> {
  const parseFailures = new Set<unknown>();
  const attempt = async (
    spec: RunnerSpec,
    usedFallback: boolean
  ): Promise<FallbackRunResult<T>> => {
    const output = await invokeRunner(spec, prompt, opts);
    const result: FallbackRunResult<T> = {
      output,
      usedFallback,
      runnerUsed: runnerLabel(spec),
      usedRunner: spec,
    };
    if (opts.parseAndValidate) {
      try { result.parsed = opts.parseAndValidate(output); }
      catch (error) {
        if (error instanceof Error && isQuotaExhaustedText(output)) {
          markQuotaRunnerError(error);
        } else {
          parseFailures.add(error);
        }
        throw error;
      }
    }
    return result;
  };

  let primaryErr: unknown;
  try {
    return await attempt(runnerConfig.primary, false);
  } catch (err) {
    primaryErr = err;
    if (!parseFailures.has(err) && isQuotaRunnerError(err)) {
      if (runnerConfig.primary.adapter === "antigravity-cli") {
        const paths = opts.paths ?? resolvePaths();
        const poke = opts.pokeQuotaCheck ?? pokeAntigravityAccounts;
        await poke(paths, runnerConfig.primary.model).catch(() => false);
      }
      const waitMs = opts.quotaRetryDelayMs ?? DEFAULT_QUOTA_RETRY_DELAY_MS;
      if (waitMs > 0) {
        await (opts.sleep ?? delayMs)(waitMs);
      }
      try {
        return await attempt(runnerConfig.primary, false);
      } catch (retryErr) {
        primaryErr = retryErr;
      }
    }
  }

  if (!runnerConfig.fallback) {
    if (primaryErr instanceof Error) {
      failedFallbackAttempts.set(primaryErr, false);
      if (parseFailures.has(primaryErr)) invalidRunnerOutput.add(primaryErr);
    }
    throw primaryErr;
  }
  try {
    return await attempt(runnerConfig.fallback, true);
  } catch (fallbackErr) {
    if (fallbackErr instanceof Error) {
      failedFallbackAttempts.set(fallbackErr, true);
      if (parseFailures.has(primaryErr) && parseFailures.has(fallbackErr)) invalidRunnerOutput.add(fallbackErr);
    }
    throw fallbackErr;
  }
}

/**
 * Invoke the optional independent adversarial reviewer (`config.runner.reviewer`).
 * Returns null when no reviewer is configured; otherwise runs the reviewer as
 * a separate execution and returns its raw output plus runner identifier.
 */
export async function invokeReviewer(
  config: EvolverConfig,
  prompt: string,
  opts?: RunnerExecutionOptions
): Promise<{ output: string; runnerUsed: string } | null> {
  const spec = config.runner.reviewer;
  if (!spec) return null;
  const output = await invokeRunner(spec, prompt, opts);
  return { output, runnerUsed: runnerLabel(spec) };
}

/** A configured independent reviewer must explicitly approve without blockers. */
export async function runReviewerGate(
  config: EvolverConfig,
  buildPrompt: () => string,
  opts?: RunnerExecutionOptions & { propagateInvocationFailure?: boolean }
): Promise<ReviewerFeedback | null> {
  if (!config.runner.reviewer) return null;
  let phase = "invocation";
  try {
    const review = await invokeReviewer(config, buildPrompt(), opts);
    if (!review) throw new Error("Configured reviewer returned no result");
    phase = "response validation";
    const feedback = parseReviewerFeedback(review.output);
    if (feedback.approved && feedback.blockingIssues.length === 0) return feedback;
    return {
      ...feedback,
      approved: false,
      blockingIssues: feedback.blockingIssues.length ? feedback.blockingIssues : ["Reviewer did not explicitly approve publication"],
    };
  } catch {
    if (phase === "invocation" && opts?.propagateInvocationFailure) {
      // The ordinary gate deliberately drops raw provider text. Preserve that
      // boundary when scoped callers need a shared-failure signal instead.
      throw new Error("Configured reviewer runner invocation failed");
    }
    // Runner errors can contain prompt arguments or raw model output.
    return { approved: false, blockingIssues: [`Reviewer ${phase} failed`], warnings: [], notes: "Failed closed" };
  }
}

/** One repair request, with the same parsing/fallback rules as the original run. */
export async function runLintRepair(
  runner: EvolverConfig["runner"],
  context: LintRepairContext,
  opts?: RunnerExecutionOptions
) {
  return runWithOptionalFallback(runner, buildLintRepairPrompt(context), {
    ...opts,
    parseAndValidate: (raw) => acceptLintRepair(context.originalProposal, parseLintRepairPatch(raw),
      selectLintRepairTargets(context.originalProposal, context.lintIssues)),
  });
}

// Messages raised by our own validators; they never embed runner output.
const SAFE_LINT_REPAIR_ERRORS = [
  /^Invalid proposal [A-Za-z0-9]+$/,
  /^Lint repair (?:changed the proposal's (?:operation scope or principle order|skill update scope)|editable proposal exceeds the prompt budget)$/,
  /^Runner response (?:must be a JSON object|is missing a recognized proposal field)$/,
  /^Could not locate JSON object in runner response$/,
];

/**
 * Retro note for a lint repair that produced no usable proposal. Runner and
 * JSON errors can echo prompt or model text, so only our own validation
 * messages are surfaced verbatim; everything else is reduced to a category.
 * Rethrows runner invocation failures when the caller propagates them.
 */
export function lintRepairFailureNote(error: unknown, firstIssues: string, propagateInvocationFailure?: boolean): string {
  if (propagateInvocationFailure && !isInvalidRunnerOutput(error) && !(error instanceof LintRepairPromptError)) throw error;
  const reason = error instanceof SyntaxError ? "runner output was not valid JSON"
    : error instanceof Error && SAFE_LINT_REPAIR_ERRORS.some((pattern) => pattern.test(error.message)) ? error.message
    : isInvalidRunnerOutput(error) ? "runner output failed validation" : "runner invocation failed";
  return "Lint repair could not produce a valid staged proposal after: " + firstIssues + " (reason: " + reason + ")";
}

/** Revise a proposal after independent reviewer rejection. */
export async function runReviewerRepair(
  runner: EvolverConfig["runner"],
  context: ReviewerRepairContext,
  opts?: RunnerExecutionOptions
) {
  return runWithOptionalFallback(runner, buildReviewerRepairPrompt(context), {
    ...opts,
    parseAndValidate: parseEvolutionProposal,
  });
}
