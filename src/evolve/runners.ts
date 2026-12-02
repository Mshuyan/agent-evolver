import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { EvolverConfig, RunnerSpec } from "../types.js";

export interface RunnerExecutionOptions {
  mockHandler?: (prompt: string) => string;
}

export async function invokeRunner(
  spec: RunnerSpec,
  prompt: string,
  opts?: RunnerExecutionOptions
): Promise<string> {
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

  if (spec.adapter === "claude-cli") {
    const args = ["-p", prompt, "--output-format", "text"];
    if (spec.model && spec.model !== "default") {
      args.push("--model", spec.model);
    }
    return execFileSync("claude", args, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
  }

  if (spec.adapter === "antigravity-cli") {
    const args = ["-p", prompt, "--output-format", "text"];
    if (spec.model && spec.model !== "default") {
      args.push("--model", spec.model);
    }
    if (spec.effort) {
      args.push("--effort", spec.effort);
    }
    return execFileSync("agy", args, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
  }

  if (spec.adapter === "opencode-cli") {
    const args = ["run"];
    if (spec.model && spec.model !== "default") {
      args.push("--model", spec.model);
    }
    args.push(prompt);
    return execFileSync("opencode", args, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
  }

  if (spec.adapter === "dsh-cli") {
    return execFileSync("dsh", ["headless", prompt], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
  }

  if (spec.adapter === "codex-cli") {
    const args = ["exec"];
    if (spec.model && spec.model !== "default") {
      args.push("-m", spec.model);
    }
    args.push(prompt);
    return execFileSync("codex", args, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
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
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      throw new Error(`Runner HTTP ${resp.status}: ${await resp.text()}`);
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
export async function runWithOptionalFallback<T = unknown>(
  runnerConfig: { primary: RunnerSpec; fallback: RunnerSpec | null },
  prompt: string,
  opts?: FallbackRunOptions<T>
): Promise<FallbackRunResult<T>> {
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
    if (opts?.parseAndValidate) {
      result.parsed = opts.parseAndValidate(output);
    }
    return result;
  };

  try {
    return await attempt(runnerConfig.primary, false);
  } catch (primaryErr) {
    if (!runnerConfig.fallback) {
      throw primaryErr;
    }
    return await attempt(runnerConfig.fallback, true);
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
