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

const quotaExhaustedErrors = new WeakSet<Error>();

const NON_QUOTA_OVERLOAD_RE =
  /\b(?:overloaded(?:_error)?|(?:server|provider|model|service)\s+(?:is\s+)?(?:temporarily\s+)?at capacity|per.request token|context length|not\s+(?:an?\s+)?quota|quota\s+(?:is\s+)?not)\b/i;

const QUOTA_EXHAUSTED_PATTERNS: readonly RegExp[] = [
  /\b(?:account_quota_exhausted|account_quota_exceeded|model_quota_exhausted|model_quota_exceeded|quota[_-]exhausted|quota[_-]exceeded|insufficient[_ -]quota|usage[_-]limit[_-]exceeded|billing[_ -]hard[_ -]limit[_ -]reached)\b/i,
  /\b(?:your\s+(?:account|model)\s+quota\s+(?:has been |is )?(?:exhausted|exceeded)|you have exhausted your (?:account quota|model quota|quota on this model|capacity on this model))\b/i,
  /\b(?:quota|usage limit|usage quota|credit balance)\s+(?:(?:has|have|is|was|been|already)\s+){0,4}(?:exceeded|exhausted|depleted|used up|reached)\b/i,
  /\b(?:exceeded|exhausted|reached|hit|used up)\s+(?:(?:your|the|this|current|account|available|allowed|daily|weekly|monthly|API)\s+){0,6}(?:quota|usage limit|usage quota|credit balance)\b/i,
  /\byour quota (?:will|is scheduled to|is set to) (?:be )?reset\b/i,
  /Individual quota reached\b/i,
  /(?:额度|配额)(?:已经|已|被|已经被)?(?:用尽|耗尽|用完|超限|不足)|(?:已达|已达到|超过)(?:用量|使用|额度|配额)上限/u,
];

export function isQuotaExhaustedText(text: string): boolean {
  const snippet = text.slice(0, 32_768);
  if (!snippet || NON_QUOTA_OVERLOAD_RE.test(snippet)) return false;
  return QUOTA_EXHAUSTED_PATTERNS.some((re) => re.test(snippet));
}

export function markQuotaRunnerError<T extends Error>(error: T): T {
  quotaExhaustedErrors.add(error);
  return error;
}

export function isQuotaRunnerError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return quotaExhaustedErrors.has(error) || isQuotaExhaustedText(error.message);
}

export function runnerProcessError(runner: RunnerAdapterName, error: unknown, prompt: string): Error {
  const child = error as { status?: unknown; signal?: unknown; code?: unknown; stderr?: unknown; stdout?: unknown } | null;
  const stderr = child?.stderr;
  const rawStderr = typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf8") : "";
  const stdout = child?.stdout;
  const rawStdout = typeof stdout === "string" ? stdout : Buffer.isBuffer(stdout) ? stdout.toString("utf8") : "";
  const failure: RunnerFailure = {
    runner,
    exitCode: Number.isInteger(child?.status) ? child!.status as number : null,
    ...(typeof child?.code === "string" && /^E[A-Z0-9]+$/.test(child.code) ? { code: child.code } : {}),
    ...(typeof child?.signal === "string" && /^SIG[A-Z0-9]+$/.test(child.signal) ? { signal: child.signal } : {}),
    stderrTail: diagnosticStderr(rawStderr, prompt),
  };
  failureSink.getStore()?.(failure);
  // Never set the raw error as cause: it carries argv, stdin or provider data.
  const wrapped = new Error(describeRunnerFailure(failure));
  if (isQuotaExhaustedText(rawStderr) || isQuotaExhaustedText(rawStdout)) {
    markQuotaRunnerError(wrapped);
  }
  return wrapped;
}
