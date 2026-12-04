import type { NormalizedSession, NormalizedTurn, ToolEvent, ToolKind, TurnOrigin } from "../types.js";
import { collectTouchedFiles, normalizeFilePath, unquoteJsonString } from "./adapters/shared.js";

export const INTERNAL_EVOLVER_MARKER = "<!-- AGENT-EVOLVER-INTERNAL-RUN -->";

const HUMAN_UNWRAP_TAGS = ["USER_REQUEST"];
const SUBAGENT_ENVELOPE_TAGS = ["task-notification", "subagent_notification", "paseo-message", "paseo-system"];
const SYSTEM_ENVELOPE_TAGS = [
  "system-reminder", "environment_context", "turn_aborted", "collaboration_mode", "permissions",
  "user_instructions", "INSTRUCTIONS", "chat-history-summary", "CONTEXT_SUMMARY", "SYSTEM_MESSAGE",
  "ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE", "local-command-caveat", "command-name",
  "command-message", "command-stdout",
];
const ENVELOPE_TAGS = [...SYSTEM_ENVELOPE_TAGS, ...SUBAGENT_ENVELOPE_TAGS].join("|");
const ENVELOPE_TOKEN_RE = new RegExp("<(/?)(" + ENVELOPE_TAGS + ")\\b[^>]*>", "gi");
const HUMAN_TAG_RE = new RegExp("</?(?:" + HUMAN_UNWRAP_TAGS.join("|") + ")\\s*>", "gi");
const SUBAGENT_START_RE = new RegExp("^<(?:" + SUBAGENT_ENVELOPE_TAGS.join("|") + ")\\b", "i");
const LEADING_SELF_CLOSING_RE = new RegExp("^(?:<(?:" + ENVELOPE_TAGS + ")\\b[^>]*?/\\s*>\\s*)+", "i");
const ENVELOPE_START_RE = new RegExp("^\\s*<(?:" + ENVELOPE_TAGS + ")\\b", "i");

export function startsWithProtocolEnvelope(text: string): boolean {
  return ENVELOPE_START_RE.test(text);
}

export function unwrapHumanRequest(text: string): string {
  return text.replace(HUMAN_TAG_RE, "").trim();
}

/** Remove complete envelopes, including nested ones, without eating text after an unmatched opener. */
export function stripPromptWrappers(text: string): string {
  const ranges: Array<[number, number]> = [];
  const open = new Map<string, number[]>();
  for (const token of text.matchAll(ENVELOPE_TOKEN_RE)) {
    const [full, closing, rawName] = token;
    const name = rawName!.toLowerCase();
    const end = token.index + full.length;
    if (closing) {
      const start = open.get(name)?.pop();
      if (start !== undefined) ranges.push([start, end]);
    } else if (/\/\s*>$/.test(full)) {
      ranges.push([token.index, end]);
    } else {
      const stack = open.get(name) ?? [];
      stack.push(token.index);
      open.set(name, stack);
    }
  }
  let cursor = 0;
  const parts: string[] = [];
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    if (start >= cursor) parts.push(text.slice(cursor, start), " ");
    cursor = Math.max(cursor, end);
  }
  parts.push(text.slice(cursor));
  return unwrapHumanRequest(parts.join("")).replace(/\s+/g, " ");
}

export function classifyUserTurnOrigin(rawText: string, existingOrigin?: TurnOrigin): TurnOrigin {
  if (existingOrigin && existingOrigin !== "human") return existingOrigin;
  // A self-closing transport annotation can prefix a separate human request.
  const unwrapped = unwrapHumanRequest(rawText);
  const text = unwrapped.replace(LEADING_SELF_CLOSING_RE, "").trim() || unwrapped;
  if (/^Base directory for this skill:/i.test(text)) return "skill";
  if (SUBAGENT_START_RE.test(text) ||
      /^(?:\[dsh-orchestrator\]|Background subagent\b[\s\S]{0,120}\bfinished\b|Agent\s+[0-9a-f-]{8,}\s*\([^\n)]*\)\s+finished\.)/i.test(text)) {
    return "subagent";
  }
  // Context-compaction summaries are generated text, even when a transcript lacks the flag.
  if (/^(?:\[plan review\]|\[model changed:|\[Image:\s*source:|This session is being continued from a previous conversation\b|<(?:local-command-caveat|command-name|command-message|SYSTEM_MESSAGE)\b)/i.test(text) ||
      !stripPromptWrappers(rawText)) return "system";
  return "human";
}

export function isHumanUserTurn(turn: NormalizedTurn): boolean {
  return turn.role === "user" && (turn.origin ?? classifyUserTurnOrigin(turn.text)) === "human" &&
    cleanUserText(turn).length > 0;
}

export function cleanUserText(turn: NormalizedTurn): string {
  return stripPromptWrappers(turn.text);
}

const BOOKKEEPING_TOOL_RE = /^(?:todo_write|todowrite|update_steps|manage_task|task_create|task_update|task_list)$/i;
const EDIT_TOOL_RE = /(edit|write|replace|multi_replace|apply_patch|patch)/i;
const EXEC_TOOL_RE = /(run_command|bash|shell|exec|terminal|command|powershell|cmd)/i;
const VERIFY_NAME_RE = /(test|check|tsc|build|lint|verify|validate)/i;

export function classifyToolCall(tc: ToolEvent, isVerifyCmd: (cmd: string) => boolean): ToolKind {
  if (BOOKKEEPING_TOOL_RE.test(tc.name)) return "bookkeeping";
  if (EDIT_TOOL_RE.test(tc.name)) {
    return tc.filePaths?.length && tc.filePaths.every((file) => /\.(md|markdown|txt)$/i.test(file))
      ? "doc_edit" : "code_edit";
  }
  const exec = EXEC_TOOL_RE.test(tc.name);
  if (!tc.isError && ((exec && tc.command && isVerifyCmd(tc.command)) || VERIFY_NAME_RE.test(tc.name))) {
    return "verify";
  }
  return exec ? "exec" : "other";
}

const INTERNAL_LEGACY_HEADERS = [
  "你正在执行跨智能体方法论自我进化任务", "# 项目演进复盘", "# 项目每日方法论复盘",
  "# 项目每周方法论重构", "# 独立红队评审", "# 项目演进独立红队评审", "# 方法论 Lint 定向修复",
  "你是一名独立对抗审校员（Reviewer）", "# Lint repair —",
];

export function isInternalEvolverSession(session: NormalizedSession): boolean {
  return session.turns.some((turn) => turn.index <= 2 &&
    (turn.text.includes(INTERNAL_EVOLVER_MARKER) || INTERNAL_LEGACY_HEADERS.some((header) => turn.text.includes(header))));
}

export function canonicalizeSession(
  session: NormalizedSession,
  extractSkills: (turns: NormalizedTurn[]) => string[],
): NormalizedSession {
  const turns = session.turns.map((turn): NormalizedTurn => ({
    ...turn,
    ...(turn.role === "user" ? { origin: classifyUserTurnOrigin(turn.text, turn.origin) } : {}),
    toolCalls: turn.toolCalls.map((tc) => ({
      ...tc,
      command: tc.command === undefined ? undefined : unquoteJsonString(tc.command),
      filePaths: classifyToolCall(tc, () => false) === "bookkeeping" ? [] :
        [...new Set(tc.filePaths?.map(normalizeFilePath).filter(Boolean) ?? [])],
    })),
  }));
  return {
    ...session,
    turns,
    touchedFiles: collectTouchedFiles(turns.flatMap((turn) => turn.toolCalls)),
    skillReads: extractSkills(turns),
  };
}
