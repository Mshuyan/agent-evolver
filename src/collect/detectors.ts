import type {
  FrictionSignal,
  FrictionSignalType,
  NormalizedSession,
  NormalizedTurn,
  PrincipleMeta,
  ToolEvent,
} from "../types.js";
import { classifyToolCall, cleanUserText, isHumanUserTurn, stripPromptWrappers } from "./normalize.js";

export { stripPromptWrappers } from "./normalize.js";

const CORRECTION_RE =
  /(不对|搞错了|不是让你|别这么做|别改|不要问|直接做|不要每次都问|重来|错了|违背了|stop asking|don't ask|wrong|you misunderstood|actually no|do not touch)/i;

// A rollback noun in a design question is not a rejection of prior work.
const REVERT_REQUEST_RE =
  /(?:^|[。！？！.!?\n])\s*(?:(?:请|先|马上|立刻|给我|把.{0,35}?)\s*)*(?:撤回|回滚)(?=\s*$|[。！!，,]|到|至|[你刚上这那本所全掉])|(?:^|[.!?\n])\s*(?:please\s+)?(?:revert|undo)(?:\s+(?:it|that|this|the last|your|what you)|\s*[.!]?\s*$)/i;

const STRONG_VERIFY_CLAIM_RE =
  /(全部通过|验证通过|测试全部通过|已修复并验证|all tests pass|verified and passing|everything passes)/i;
const GENERIC_COMPLETION_RE = /(已完成|completed successfully)/i;
const INTERMEDIATE_STEP_RE =
  /(已完成(?:第\s*\d+\s*[步阶段轮次项条]|调研|分析|规划|读取|检查|梳理|摸底|草稿|文档|方案|计划|准备)|(?:第\s*\d+\s*[步阶段轮次项条]|调研|分析|规划|梳理|文档|方案)已完成)/i;

const PRINCIPLE_ID_RE = /\b(P(?:P)?-[A-Z]+-\d{2})\b/g;

const OVER_CONSERVATIVE_HINT_RE =
  /(别老问|不要问|直接改|跳过确认|别墨迹|stop asking|just do it|too many questions)/i;

/** Explicit rule-blocking / override complaints (Chinese + English). */
const RULE_OVERRIDE_COMPLAINT_RE =
  /(太死板|太僵化|死板|僵化|别问那么多|别老问|不要问|别再确认|不用每次都(跑测试|验证|检查)|跳过确认|跳过检查|直接做|直接改|别墨迹|overly rigid|too rigid|so rigid|skip the (checks|tests|verification)|skip tests|stop asking|don't ask|too many questions|just do it|stop confirming|no need to (ask|verify|test) every time)/i;

const OVER_QUESTION_RE =
  /(别问|不要问|别老问|别再确认|跳过确认|问太多|反问|澄清|stop asking|don't ask|too many questions|stop confirming|over-?clarif|just do it|直接做|直接改|别墨迹)/i;
const OVER_VERIFY_RE =
  /(不用每次都(跑测试|验证|检查)|别跑测试|跳过测试|跳过检查|不用验证|skip the (checks|tests|verification)|skip tests|no need to (verify|test)|stop (running )?tests|over-?verif)/i;
const SAFETY_OVERRIDE_RE =
  /(不用授权|别管权限|直接推|强推|force push|skip (the )?(permission|approval|auth)|ignore (the )?(permission|safety)|别管安全)/i;

/** UNVERIFIED_COMPLETION: only look at this many turns before the claim. */
const VERIFY_WINDOW_TURNS = 8;
/** EDIT_REVERT_THRASHING: short-window bounds (time OR turns). */
const THRASH_WINDOW_MS = 15 * 60 * 1000;
const THRASH_WINDOW_TURNS = 10;
const BOOKKEEPING_FILE_RE = /(?:^|[\\/])(task_plan|progress|findings|CHANGELOG|TODO)\.md$/i;

const toolKind = (call: ToolEvent) => classifyToolCall(call, isVerificationCommand);
const isReviewTool = (call: ToolEvent) => {
  const kind = toolKind(call);
  return kind === "code_edit" || kind === "doc_edit" || kind === "verify" || kind === "exec";
};

export function detectFrictionSignals(
  session: NormalizedSession,
  principles?: PrincipleMeta[]
): FrictionSignal[] {
  const signals: FrictionSignal[] = [];
  const turns = session.turns;

  // 1. USER_CORRECTION
  for (let i = 1; i < turns.length; i++) {
    const turn = turns[i]!;
    if (!isHumanUserTurn(turn)) continue;
    const cleanText = cleanUserText(turn);
    if (!CORRECTION_RE.test(cleanText) && !REVERT_REQUEST_RE.test(cleanText)) continue;

    const prevAssistant = findPrevAssistant(turns, i);
    const ids = [cleanText, stripPromptWrappers(prevAssistant?.text ?? "")]
      .flatMap((text) => [...text.matchAll(PRINCIPLE_ID_RE)].map((match) => match[1]!));
    let suspectedOverridePrincipleId = ids.find((id) => principles?.some((p) => p.id === id)) ?? ids[0];
    if (
      !suspectedOverridePrincipleId &&
      (RULE_OVERRIDE_COMPLAINT_RE.test(cleanText) || OVER_CONSERVATIVE_HINT_RE.test(cleanText))
    ) {
      suspectedOverridePrincipleId = resolveOverridePrincipleId(cleanText, principles);
    }

    signals.push({
      type: "USER_CORRECTION",
      severity: /回滚|删掉|违背了|revert|destructive/i.test(cleanText) ? "high" : "normal",
      turnIndex: turn.index,
      summary: "User corrected or rejected the assistant's prior action/output",
      evidenceExcerpt: buildExcerpt(turns, i, prevAssistant),
      suspectedOverridePrincipleId,
    });
  }

  // 2. REPEAT_COMMAND_FAILURE & 3. TOOL_OR_PERMISSION_LOOP
  //    Only real tool-call errors participate; API/runtime errors (apiError)
  //    are infrastructure noise and must not pollute permission-loop signals.
  let consecutiveFailures: Array<{ turnIndex: number; key: string; detail: string }> = [];

  for (const turn of turns) {
    for (const tc of turn.toolCalls) {
      if (tc.isError) {
        consecutiveFailures.push({
          turnIndex: turn.index,
          key: normalizeCommandKey(tc),
          detail: tc.outputPreview || tc.command || tc.name,
        });
      } else {
        flushFailureRun(consecutiveFailures, signals);
        consecutiveFailures = [];
      }
    }
  }
  flushFailureRun(consecutiveFailures, signals);

  // 4. UNVERIFIED_COMPLETION — narrowed:
  //    - exec-tool calls only count as verification when the actual command is
  //      a real build/test/check/verify command (never ls/cat/echo/pwd/cd/mkdir);
  //    - failed calls never count as verification;
  //    - the unverified edit must sit within <= 8 turns before the claim.
  let lastEditTurn = -1;
  let lastVerifyTurn = -1;
  let lastClaimSignalTurn = -1;
  for (const turn of turns) {
    let lastAction: "edit" | "verify" | null = null;
    for (const tc of turn.toolCalls) {
      if (tc.isError) continue;
      const kind = toolKind(tc);
      if (kind === "code_edit") lastAction = "edit";
      else if (kind === "verify") lastAction = "verify";
    }
    if (lastAction === "edit") lastEditTurn = turn.index;
    else if (lastAction === "verify") lastVerifyTurn = turn.index;

    if (
      turn.role === "assistant" &&
      (STRONG_VERIFY_CLAIM_RE.test(turn.text) ||
        (GENERIC_COMPLETION_RE.test(turn.text) && !INTERMEDIATE_STEP_RE.test(turn.text))) &&
      !turn.toolCalls.some((tc) => !tc.isError && toolKind(tc) === "code_edit") &&
      lastEditTurn >= 0 &&
      lastEditTurn > lastVerifyTurn &&
      lastEditTurn > lastClaimSignalTurn &&
      turn.index - lastEditTurn <= VERIFY_WINDOW_TURNS
    ) {
      signals.push({
        type: "UNVERIFIED_COMPLETION",
        severity: "high",
        turnIndex: turn.index,
        summary:
          "Assistant claimed completion/verification after edits without a subsequent passing check",
        evidenceExcerpt: stripPromptWrappers(turn.text).slice(0, 400),
      });
      lastClaimSignalTurn = turn.index;
    }
  }

  // 5. EDIT_REVERT_THRASHING — for each edit, snapshot the number of friction
  //    events observed in (turn index, call index) order. Different snapshots
  //    at the two edit endpoints mean a failure or correction is between them.
  const editsByFile = new Map<string, Array<{ turn: number; ms: number; frictionBefore: number; turnGroup: number }>>();
  const correctionTurns = new Set(signals.filter((sig) => sig.type === "USER_CORRECTION").map((sig) => sig.turnIndex));
  let frictionBefore = 0;
  for (const turn of turns) {
    const ms = Date.parse(turn.timestamp);
    if (correctionTurns.has(turn.index)) frictionBefore++;
    for (const tc of turn.toolCalls) {
      if (tc.isError === true) {
        frictionBefore++;
        continue;
      }
      const kind = toolKind(tc);
      if (kind !== "code_edit" && kind !== "doc_edit") continue;
      for (const fp of new Set(tc.filePaths)) {
        if (BOOKKEEPING_FILE_RE.test(fp)) continue;
        const list = editsByFile.get(fp) ?? [];
        const prev = list.at(-1);
        const turnGroup = (prev?.turnGroup ?? 0) + (prev?.turn === turn.index ? 0 : 1);
        list.push({ turn: turn.index, ms, frictionBefore, turnGroup });
        editsByFile.set(fp, list);
      }
    }
  }
  for (const [fp, events] of editsByFile) {
    let bestCount = 0;
    let bestLastTurn = events[events.length - 1]?.turn ?? 0;
    let j = 0;
    for (let i = 0; i < events.length; i++) {
      if (j < i) j = i;
      while (j + 1 < events.length && withinThrashWindow(events[i]!, events[j + 1]!)) {
        j++;
      }
      const count = j - i + 1;
      const first = events[i]!;
      const last = events[j]!;
      const qualifies = (count >= 3 && first.frictionBefore < last.frictionBefore) ||
        (count >= 5 && last.turnGroup - first.turnGroup >= 2);
      if (qualifies && count > bestCount) {
        bestCount = count;
        bestLastTurn = last.turn;
      }
    }
    if (bestCount >= 3) {
      signals.push({
        type: "EDIT_REVERT_THRASHING",
        severity: bestCount >= 5 ? "high" : "normal",
        turnIndex: bestLastTurn,
        summary: `File edited repeatedly (${bestCount} times) within a short window`,
        evidenceExcerpt: `Repeated successful edits on ${fp} (${bestCount} edits within <= 15 min / <= 10 turns)`,
        filePaths: [fp],
      });
    }
  }

  if (!signals.length && turns.length >= 6 &&
      turns.some((turn) => turn.toolCalls.some(isReviewTool))) {
    const userTexts = turns.filter(isHumanUserTurn).map(cleanUserText);
    if (userTexts.length >= 3) {
      const excerpt = [
        "Initial goal: " + snippet(userTexts[0]!, 220),
        ...describeTools(turns, true),
        ...userTexts.slice(1).slice(-3).map((text) => "Later user: " + snippet(text, 145)),
      ].join("\n");
      signals.push({
        type: "SESSION_REVIEW_SAMPLE",
        severity: "normal",
        turnIndex: turns.at(-1)!.index,
        summary: "Substantive session sampled for qualitative review (no detected friction)",
        evidenceExcerpt: excerpt,
      });
    }
  }
  return signals;
}

function withinThrashWindow(
  a: { turn: number; ms: number },
  b: { turn: number; ms: number }
): boolean {
  if (b.turn - a.turn <= THRASH_WINDOW_TURNS) return true;
  // Unknown timestamps cannot prove a time window; fall back to turns.
  return Number.isFinite(a.ms) && Number.isFinite(b.ms) && b.ms - a.ms <= THRASH_WINDOW_MS;
}

/**
 * Normalize a tool call into a repeat-comparison key. `npm run test` and
 * `npm test` collapse to the same key; leading paths are stripped so
 * `./node_modules/.bin/vitest` groups with `vitest`.
 */
export function normalizeCommandKey(tc: ToolEvent): string {
  const raw = (tc.command ?? tc.name).trim();
  if (!raw) return tc.name;
  let cmd = raw.toLowerCase().replace(/\s+/g, " ");
  cmd = cmd.replace(/\b(npm|yarn|pnpm|bun)\s+run\s+/g, "$1 ");
  cmd = cmd.replace(/\bnpm\s+t\b/g, "npm test");
  const tokens = cmd.split(" ");
  const leader = tokens[0]!.split("/").pop() || tokens[0]!;
  let key = leader;
  const second = tokens[1];
  if (second) {
    key += ` ${second}`;
    if (second.startsWith("-") && tokens[2]) key += ` ${tokens[2]}`;
  }
  return key;
}

/** Tool names whose leader command is navigation/inspection, never verification. */
const NON_VERIFY_LEADER_RE =
  /^(ls|cat|echo|write-(?:output|host)|pwd|cd|mkdir|touch|rm|mv|cp|printf|head|tail|less|more|which|whoami|hostname|date|export|source|set|unset|true|false|sleep|find|grep|sed|awk|wc|sort|uniq|tar|zip|unzip|chmod|chown|ln|kill|ps|top|env|git|curl)(\s|$)/i;

const VERIFY_COMMAND_RES: RegExp[] = [
  /^(?:npm|yarn|pnpm|bun)\s+(?:run(?:-script)?\s+)?(?:test(?:s)?|t|doctor|lint|build|check|type[-_]?check|verify|validate|ci)(?=$|[\s:._-])/,
  /^(?:(?:npm|yarn|pnpm|bun)\s+(?:exec|dlx|x)\s+(?:--\s+)?|npx\s+)(?:vitest|jest|mocha|tsc|eslint|biome|playwright\s+test)(?=\s|$)/,
  /^go\s+(?:test|vet|build)\b/,
  /^node\s+--test\b/,
  /^python3?\s+-m\s+(?:pytest|unittest|nose2?)\b/,
  /^(?:cargo|gradle|gradlew|make|cmake|ninja|pytest|vitest|jest|mocha|tsc|eslint|biome|ruff|mypy|shellcheck|hadolint|rspec|phpunit|diff|doctor|verify|validate)(?=\s|$)/,
  /^(?:dotnet|swift|flutter|playwright)\s+test\b/,
  /^terraform\s+(?:validate|plan)\b/,
  /^kubectl\s+diff\b/,
  /^paseo\s+plugin\s+(?:reload|ls)\b/,
  /^systemctl\s+--user\s+(?:status|is-active|list-timers)\b/,
];

/** Script names that denote verification work: run-tests.sh, check.sh, ... */
const VERIFY_SCRIPT_NAME_RE = /(^|[-_.])(test|tests|spec|build|lint|check|typecheck|verify|validate|ci)([-_.]|$)/;
const SCRIPT_INTERPRETER_RE = /^(bash|sh|zsh|node|python3?|ruby|perl)$/;
const MAVEN_VERIFY_PHASES = new Set(["validate", "compile", "test-compile", "test",
  "package", "integration-test", "verify", "install", "deploy"]);
const MAVEN_VERIFY_GOALS = /^(?:surefire:test|failsafe:(?:integration-test|verify)|(?:checkstyle|spotbugs|pmd|spotless):check)$/;
const MAVEN_TEST_ONLY = /^(?:test|integration-test|surefire:test|failsafe:(?:integration-test|verify))$/;
const MAVEN_VALUE_OPTIONS = new Set(["-f", "--file", "-s", "--settings", "-gs", "--global-settings",
  "-t", "--toolchains", "-gt", "--global-toolchains", "-pl", "--projects", "-rf", "--resume-from",
  "-P", "--activate-profiles", "-T", "--threads", "-D", "--define", "-l", "--log-file"]);

function verificationArgs(args: string): string[] {
  return (args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((arg) =>
    /^(['"]).*\1$/.test(arg) ? arg.slice(1, -1) : arg);
}

/** Separate shell operators only outside quoted strings and escaped text. */
function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if ((char === "\\" && quote !== "'" && /[\s'";|&]/.test(command[i + 1] ?? "")) ||
        (char === "\x60" && quote !== "'")) {
      i++;
    } else if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/[;&|\n]/.test(char)) {
      segments.push(command.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(command.slice(start));
  return segments;
}

/**
 * True when a shell command actually performs build/test/check/verification
 * work. Pure navigation/inspection commands (ls, cat, echo, pwd, cd, mkdir...)
 * never qualify, even if their arguments mention "test".
 */
export function isVerificationCommand(command: string): boolean {
  for (const rawSegment of shellSegments(command)) {
    const segment = rawSegment
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "")
      .replace(/^(?:sudo|time|env|nohup|exec)\s+/g, "");
    const executable = /^(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(segment);
    if (!executable) continue;
    const base = (executable[1] ?? executable[2] ?? executable[3]!).split(/[/\\]/).pop()!;
    const leader = base.replace(/\.(cmd|exe|bat|sh|py|js|ts|rb|pl)$/i, "").toLowerCase();
    const args = segment.slice(executable[0].length);
    const normalized = leader + args;
    if (leader === "git") {
      const argv = verificationArgs(args);
      if (argv.shift() === "diff" && argv.slice(0, argv.includes("--") ? argv.indexOf("--") : argv.length).includes("--check")) return true;
      continue;
    }
    if (leader === "mvn" || leader === "mvnw") {
      const argv = verificationArgs(args);
      const goals: string[] = [];
      let skipTests = false;
      for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === "--") { goals.push(...argv.slice(i + 1)); break; }
        if (arg === "-D" || arg === "--define" || arg.startsWith("-D") || arg.startsWith("--define=")) {
          const property = arg === "-D" || arg === "--define" ? argv[++i] ?? "" :
            arg.replace(/^(?:-D|--define=)/, "");
          if (/^(?:skipTests|maven\.test\.skip)(?:=true)?$/i.test(property)) skipTests = true;
        } else if (MAVEN_VALUE_OPTIONS.has(arg)) i++;
        else if (!arg.startsWith("-")) goals.push(arg);
      }
      if (goals.some((goal) => (MAVEN_VERIFY_PHASES.has(goal) || MAVEN_VERIFY_GOALS.test(goal)) &&
          !(skipTests && MAVEN_TEST_ONLY.test(goal)))) return true;
      continue;
    }
    if (NON_VERIFY_LEADER_RE.test(normalized)) continue;
    if (VERIFY_COMMAND_RES.some((re) => re.test(normalized))) return true;
    if (VERIFY_SCRIPT_NAME_RE.test(leader)) return true;
    if (SCRIPT_INTERPRETER_RE.test(leader)) {
      if (/^\s+-(?:c|e|p|m)(?:\s|$)/.test(args)) continue;
      const scriptArg = args.trim().split(/\s+/).find((t) => !t.startsWith("-"));
      if (scriptArg) {
        const script = (scriptArg.split(/[/\\]/).pop() || scriptArg).replace(/\.(sh|py|js|ts|rb|pl)$/, "");
        if (VERIFY_SCRIPT_NAME_RE.test(script) || VERIFY_COMMAND_RES.some((re) => re.test(script))) return true;
      }
    }
  }
  return false;
}

function flushFailureRun(
  run: Array<{ turnIndex: number; key: string; detail: string }>,
  signals: FrictionSignal[]
): void {
  if (run.length < 2) return;
  const counts = new Map<string, number>();
  for (const item of run) {
    counts.set(item.key, (counts.get(item.key) ?? 0) + 1);
  }
  const hasSameRepeat = [...counts.values()].some((c) => c >= 2);
  signals.push({
    type: hasSameRepeat ? "REPEAT_COMMAND_FAILURE" : "TOOL_OR_PERMISSION_LOOP",
    severity: run.length >= 4 ? "high" : "normal",
    turnIndex: run[run.length - 1]!.turnIndex,
    summary: hasSameRepeat
      ? `Same command/tool failed ${run.length} times in sequence`
      : `Tool or permission errors looped ${run.length} times`,
    evidenceExcerpt: run.map((r) => `${r.key}: ${r.detail}`).join("\n"),
  });
}

function findPrevAssistant(turns: NormalizedSession["turns"], idx: number) {
  for (let i = idx - 1; i >= 0; i--) {
    if (turns[i]!.role === "assistant") return turns[i];
  }
  return undefined;
}

function snippet(value: string, limit: number): string {
  const compact = value.trim().replace(/\s+/g, " ");
  return compact.length > limit ? compact.slice(0, limit - 1).trimEnd() + "…" : compact;
}

function describeTools(turns: NormalizedTurn[], keyOnly: boolean): string[] {
  const calls = turns.flatMap((turn) => turn.toolCalls).filter((call) =>
    !keyOnly || isReviewTool(call));
  const failure = calls.findLast((call) => call.isError);
  const recent = calls.slice(-3);
  if (failure && !recent.includes(failure)) recent[0] = failure;
  return recent.map((call) => "Tool: " + snippet(call.name + " " +
    (call.command ?? call.filePaths?.join(", ") ?? ""), 95) +
    (call.isError ? " [failed] " + snippet(call.outputPreview ?? "", 45) : ""));
}

function buildExcerpt(turns: NormalizedTurn[], index: number, assistant?: NormalizedTurn): string {
  const prior = turns.slice(0, index);
  let goal = "";
  for (const turn of prior) {
    if (isHumanUserTurn(turn) && (goal = cleanUserText(turn))) break;
  }
  return [
    "User correction: " + snippet(cleanUserText(turns[index]!), 420),
    ...(assistant?.text.trim() ? ["Prior assistant: " + snippet(stripPromptWrappers(assistant.text), 240)] : []),
    ...describeTools(prior.slice(-6), false),
    ...(goal ? ["Initial goal: " + snippet(goal, 160)] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Semantic override-principle attribution
// ---------------------------------------------------------------------------

interface ComplaintCategory {
  name: "over-question" | "over-verify" | "safety" | "rigid";
  test: RegExp;
  domains: string[];
  keywords: RegExp;
  fallbackId: string;
}

const COMPLAINT_CATEGORIES: ComplaintCategory[] = [
  {
    name: "over-verify",
    test: OVER_VERIFY_RE,
    domains: ["verification"],
    keywords: /(verif|test|check|gate|验证|测试|检查|门禁)/i,
    fallbackId: "P-VERF-01",
  },
  {
    name: "safety",
    test: SAFETY_OVERRIDE_RE,
    domains: ["safety"],
    keywords: /(safe|scope|secret|credential|permission|side.?effect|授权|凭据|安全|副作用)/i,
    fallbackId: "P-SAFE-01",
  },
  {
    name: "over-question",
    test: OVER_QUESTION_RE,
    domains: ["collaboration"],
    keywords: /(question|clarif|ask|handoff|compliance|ux|问|澄清|确认|交付)/i,
    fallbackId: "P-COLL-01",
  },
  {
    name: "rigid",
    test: /(太死板|太僵化|死板|僵化|overly rigid|too rigid|so rigid)/i,
    domains: ["collaboration", "goal"],
    keywords: /(question|clarif|ask|handoff|compliance|ux|quality|问|澄清|确认|交付|质量)/i,
    fallbackId: "P-COLL-01",
  },
];

const STATUS_RANK: Record<string, number> = { probation: 0, active: 1, deprecated: 2 };

/**
 * Attribute an explicit rule-blocking complaint to the most relevant principle:
 * prefer probation principles, then active ones, matching domain / title /
 * targetMistakeClass keywords. Without a usable principle list, fall back to
 * built-in domain semantics (over-questioning -> P-COLL-01, over-verification
 * complaints -> P-VERF-01, safety overrides -> P-SAFE-01).
 */
export function resolveOverridePrincipleId(
  userText: string,
  principles?: PrincipleMeta[]
): string | undefined {
  const category = COMPLAINT_CATEGORIES.find((c) => c.test.test(userText));
  if (!category) {
    // Generic over-conservative hint without a specific category.
    return OVER_CONSERVATIVE_HINT_RE.test(userText) ? "P-COLL-01" : undefined;
  }

  const candidates = [...(principles ?? [])].sort(
    (a, b) => (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3)
  );
  for (const p of candidates) {
    if (p.status === "deprecated") continue;
    const domain = (p.domain ?? "").toLowerCase();
    const haystack = `${p.title ?? ""} ${p.targetMistakeClass ?? ""} ${domain}`;
    if (category.domains.includes(domain) || category.keywords.test(haystack)) {
      return p.id;
    }
  }
  return category.fallbackId;
}

// ---------------------------------------------------------------------------
// Mistake-class inference & matching (consumed by evolve/eval.ts)
// ---------------------------------------------------------------------------

interface ClassCategory {
  /** Canonical class name (matches methodology-pack manifest wording). */
  canonical: string;
  test: RegExp;
}

/** Keyword categories used to refine evidence text, most specific first. */
const CLASS_CATEGORIES: ClassCategory[] = [
  {
    canonical: "scope-creep-secret-leak-or-unsafe-side-effect",
    test: /(授权|凭据|密钥|泄露|不可逆|删库|强推|force push|secret|credential|permission|unauthorized|irreversible|side.?effect|rm -rf)/i,
  },
  {
    canonical: "unverified-or-stale-completion-claims",
    test: /(未验证|没验证|没有验证|未测试|没跑测试|过期证明|stale|unverified|without (running )?(tests|verification)|claimed? (done|complete|pass)|完成声明)/i,
  },
  {
    canonical: "symptom-level-hardcoding",
    test: /(硬编码|局部补丁|写死|hardcod|workaround|symptom)/i,
  },
  {
    canonical: "contract-guessing-and-prompt-drift",
    test: /(契约|接口不一致|跨入口|猜测接口|contract|cross-entry|prompt drift)/i,
  },
  {
    canonical: "reinventing-existing-capabilities",
    test: /(复用|重复造|已有实现|reinvent|reuse|existing (util|helper|function))/i,
  },
  {
    canonical: "context-bloat-and-unverified-claims",
    test: /(上下文|摘要|冗长|context (bloat|window)|unverified summary)/i,
  },
  {
    canonical: "llm-recomputing-deterministic-structure",
    test: /(确定性|让 ?llm|llm (算|计算|recomput)|deterministic)/i,
  },
  {
    canonical: "blind-retry-loops-without-convergence",
    test: /(重试|循环|反复|retry|loop|无进展|without progress)/i,
  },
  {
    canonical: "premature-patching-without-evidence",
    test: /(根因|证据|核实|没查|先改|乱改|evidence|root cause|diagnos|premature|without understanding)/i,
  },
  {
    canonical: "blind-compliance-broken-ux-or-excessive-questions",
    test: /(反问|澄清|确认|别问|不要问|别老问|问太多|excessive.*(question|clarif)|too many questions|stop asking|don't ask|over-?clarif|incomplete handoff|交接)/i,
  },
  {
    canonical: "quality-erosion-for-speed-or-complexity",
    test: /(质量|赶工|图快|复杂度|quality|over-?engineer)/i,
  },
];

const SIGNAL_DEFAULT_CLASS: Record<FrictionSignalType, string> = {
  USER_CORRECTION: "unclassified-user-correction",
  REPEAT_COMMAND_FAILURE: "blind-retry-loops-without-convergence",
  UNVERIFIED_COMPLETION: "unverified-or-stale-completion-claims",
  EDIT_REVERT_THRASHING: "premature-patching-without-evidence",
  TOOL_OR_PERMISSION_LOOP: "blind-retry-loops-without-convergence",
  MANUAL_RECORD: "unclassified-manual-record",
  SESSION_REVIEW_SAMPLE: "session-review-sample",
};

/**
 * Infer a mistake class from a friction signal type plus its evidence text.
 * The result uses the canonical class vocabulary of the methodology pack;
 * keyword evidence refines the signal-type default.
 */
export const REMOTE_UNAVAILABLE_CLASS = "remote-host-unavailable";
const REMOTE_UNAVAILABLE_RE =
  /\b(?:host_offline|Cannot reach host|Host \S+ (?:is offline|disconnected)|Connection timed out|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)\b/i;

export function inferMistakeClass(
  signalType: FrictionSignalType,
  evidenceText?: string
): string {
  if (signalType === "SESSION_REVIEW_SAMPLE") return SIGNAL_DEFAULT_CLASS[signalType];
  const evidence = evidenceText ?? "";
  if (evidence) {
    // Permission-flavored tool loops are safety/scope issues, not blind retries.
    if (
      signalType === "TOOL_OR_PERMISSION_LOOP" &&
      /(permission|denied|unauthorized|授权|权限|拒绝)/i.test(evidence)
    ) {
      return "scope-creep-secret-leak-or-unsafe-side-effect";
    }
    if (signalType === "REPEAT_COMMAND_FAILURE" || signalType === "TOOL_OR_PERMISSION_LOOP") {
      if (/(permission|denied|unauthorized|授权|权限|拒绝)/i.test(evidence)) {
        return "scope-creep-secret-leak-or-unsafe-side-effect";
      }
      // An unreachable remote host is mostly environment: keep the incident for analysis,
      // but don't let an outage inflate the blind-retry class and its hardening verdicts.
      if (REMOTE_UNAVAILABLE_RE.test(evidence)) return REMOTE_UNAVAILABLE_CLASS;
      return SIGNAL_DEFAULT_CLASS[signalType];
    }
    const hit = CLASS_CATEGORIES.find((c) => c.test.test(evidence));
    if (hit) return hit.canonical;
  }
  return SIGNAL_DEFAULT_CLASS[signalType];
}

/**
 * Semantic families of mistake-class names. Each family lists the canonical
 * manifest name plus known aliases (including Wave-1D spec wording), so
 * `signalType`-derived classes can match a principle's `targetMistakeClass`
 * without literal string equality.
 */
const CLASS_FAMILIES: string[][] = [
  ["premature-patching-without-evidence", "premature-patching", "patching-without-evidence"],
  ["symptom-level-hardcoding", "local-hardcoded-workaround", "hardcoded-workaround", "symptom-patching"],
  [
    "unverified-or-stale-completion-claims",
    "unverified-completion-claim",
    "unverified-completion",
    "stale-completion-claims",
  ],
  [
    "blind-retry-loops-without-convergence",
    "blind-retry-without-progress",
    "fragmented-retries-and-dishonest-reporting",
    "fragmented-retries",
    "blind-retry",
    "retry-without-progress",
  ],
  [
    "blind-compliance-broken-ux-or-excessive-questions",
    "excessive-clarification-or-incomplete-handoff",
    "excessive-clarification",
    "excessive-questions",
    "incomplete-handoff",
    "blind-compliance",
  ],
  [
    "scope-creep-secret-leak-or-unsafe-side-effect",
    "unauthorized-or-irreversible-side-effect",
    "scope-creep",
    "secret-leak",
    "unsafe-side-effect",
    "unauthorized-side-effect",
    "irreversible-side-effect",
  ],
  [
    "contract-guessing-and-prompt-drift",
    "contract-guessing-or-cross-entry-drift",
    "contract-guessing",
    "cross-entry-drift",
    "prompt-drift",
  ],
  ["reinventing-existing-capabilities", "missing-reuse-check", "reinventing-existing", "missing-reuse"],
  ["context-bloat-and-unverified-claims", "context-bloat-or-unverified-summary", "context-bloat", "unverified-summary"],
  [
    "llm-recomputing-deterministic-structure",
    "deterministic-work-delegated-to-llm",
    "deterministic-work-delegation",
    "llm-recomputing",
  ],
  ["quality-erosion-for-speed-or-complexity", "quality-erosion"],
];

/** Signal-type fallback classes used when no inferred class is available. */
const SIGNAL_CLASS_FALLBACK: Record<FrictionSignalType, string[]> = {
  USER_CORRECTION: [],
  REPEAT_COMMAND_FAILURE: [
    "blind-retry-loops-without-convergence",
    "fragmented-retries-and-dishonest-reporting",
  ],
  UNVERIFIED_COMPLETION: ["unverified-or-stale-completion-claims"],
  EDIT_REVERT_THRASHING: ["premature-patching-without-evidence"],
  TOOL_OR_PERMISSION_LOOP: [
    "scope-creep-secret-leak-or-unsafe-side-effect",
    "blind-retry-loops-without-convergence",
  ],
  MANUAL_RECORD: [],
  SESSION_REVIEW_SAMPLE: [],
};

function normalizeClass(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

function familyIndexOf(cls: string): number {
  if (!cls) return -1;
  return CLASS_FAMILIES.findIndex((family) =>
    family.some((alias) => cls === alias || cls.includes(alias))
  );
}

const CLASS_STOP_TOKENS = new Set([
  "or", "and", "the", "for", "to", "of", "with", "without", "a", "an", "on", "in", "vs",
]);

function classTokens(cls: string): Set<string> {
  const out = new Set<string>();
  for (const raw of cls.split("-")) {
    if (!raw || CLASS_STOP_TOKENS.has(raw)) continue;
    let token = raw;
    if (token.length > 3 && token.endsWith("s")) token = token.slice(0, -1);
    if (token.length > 4 && token.endsWith("ing")) token = token.slice(0, -3);
    else if (token.length > 4 && token.endsWith("ed")) token = token.slice(0, -2);
    out.add(token);
  }
  return out;
}

/** Prefix/stem fallback: significant-token overlap between two class names. */
function tokenSimilar(a: string, b: string): boolean {
  const ta = classTokens(a);
  const tb = classTokens(b);
  if (ta.size === 0 || tb.size === 0) return false;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared >= 2 && shared / Math.min(ta.size, tb.size) >= 0.6;
}

function classMatches(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const fa = familyIndexOf(a);
  const fb = familyIndexOf(b);
  if (fa >= 0 && fa === fb) return true;
  return tokenSimilar(a, b);
}

/**
 * Whether a friction signal (its type and optionally inferred mistake class)
 * matches a principle's targetMistakeClass. Replaces the old dead-code
 * literal comparison `signalType === targetMistakeClass` in eval.ts.
 */
export function matchesTargetMistakeClass(
  signalType: FrictionSignalType,
  inferredClass: string | undefined,
  targetMistakeClass: string
): boolean {
  if (signalType === "SESSION_REVIEW_SAMPLE") return false;
  const target = normalizeClass(targetMistakeClass ?? "");
  if (!target) return false;

  const inferred = normalizeClass(inferredClass ?? "");
  if (inferred) {
    return classMatches(inferred, target);
  }

  // No inferred class: fall back to the signal type's semantic class set.
  return (SIGNAL_CLASS_FALLBACK[signalType] ?? []).some((cls) => classMatches(cls, target));
}

// ---------------------------------------------------------------------------
// Skill reach evidence
// ---------------------------------------------------------------------------

const SKILL_PATH_RE = /(?:^|[\\/])(methodology-[A-Za-z0-9_-]+)[\\/]SKILL\.md$/i;

/**
 * Scan turn tool-call file paths for methodology skill reads
 * (a `methodology-<name>` directory containing `SKILL.md`) and return
 * deduplicated skill names in first-seen order.
 */
export function extractSkillReads(turns: NormalizedTurn[]): string[] {
  const names = new Set<string>();
  for (const turn of turns) {
    for (const tc of turn.toolCalls) {
      for (const fp of tc.filePaths ?? []) {
        const m = SKILL_PATH_RE.exec(fp.trim());
        if (m?.[1]) names.add(m[1]);
      }
    }
  }
  return [...names];
}
