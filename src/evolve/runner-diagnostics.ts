import { AsyncLocalStorage } from "node:async_hooks";
import { stripVTControlCharacters } from "node:util";
import type { RunnerAdapterName, RunnerFailure } from "../types.js";

const failureSink = new AsyncLocalStorage<(failure: RunnerFailure) => void>();

export function withRunnerFailureSink<T>(record: (failure: RunnerFailure) => void, run: () => T): T {
  return failureSink.run(record, run);
}

export function describeRunnerFailure(failure: RunnerFailure): string {
  const reason = failure.exitCode !== null ? "exit " + failure.exitCode : failure.code ?? failure.signal;
  return failure.runner + " failed" + (reason ? " (" + reason + ")" : "");
}

function diagnosticStderr(stderr: string, prompt: string): string {
  // Child stderr may echo argv or stdin. Remove command dumps and prompt echoes
  // before the run logger applies its configured redaction and tail limit.
  const normalize = (text: string) => stripVTControlCharacters(text).replace(/\r\n/g, "\n");
  let diagnostic = normalize(stderr);
  const plainPrompt = normalize(prompt);
  if (plainPrompt) {
    for (const form of new Set([plainPrompt, JSON.stringify(plainPrompt).slice(1, -1), JSON.stringify(prompt).slice(1, -1)])) {
      if (form) diagnostic = diagnostic.replaceAll(form, "[prompt omitted]");
    }
  }
  const promptLines = new Set(plainPrompt.split("\n").map((line) => line.trim()).filter(Boolean));
  const longerPromptLines = [...promptLines].filter((line) => line.length >= 12);
  return diagnostic.split("\n").map((line) => {
    const text = line.trim();
    if (/\b(?:command failed|command line|spawnargs|argv|invocation|prompt)\s*[:=]/i.test(text) ||
        /^(?:\$\s+)?(?:codex(?:\.exe)?\s+exec|claude(?:\.exe)?\s+-p|agy(?:\.exe)?\s+-p|opencode(?:\.exe)?\s+run|dsh(?:\.exe)?\s+headless)\b/i.test(text) ||
        text.includes("[prompt omitted]") || promptLines.has(text) ||
        (text.length >= 8 && plainPrompt.includes(text)) ||
        longerPromptLines.some((part) => text.includes(part))) {
      return "[invocation or prompt omitted]";
    }
    return line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  }).join("\n");
}

export function runnerProcessError(runner: RunnerAdapterName, error: unknown, prompt: string): Error {
  const child = error as { status?: unknown; signal?: unknown; code?: unknown; stderr?: unknown } | null;
  const stderr = child?.stderr;
  const failure: RunnerFailure = {
    runner,
    exitCode: Number.isInteger(child?.status) ? child!.status as number : null,
    ...(typeof child?.code === "string" && /^E[A-Z0-9]+$/.test(child.code) ? { code: child.code } : {}),
    ...(typeof child?.signal === "string" && /^SIG[A-Z0-9]+$/.test(child.signal) ? { signal: child.signal } : {}),
    stderrTail: diagnosticStderr(typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf8") : "", prompt),
  };
  failureSink.getStore()?.(failure);
  // Never set the raw error as cause: it carries argv, stdin or provider data.
  return new Error(describeRunnerFailure(failure));
}
