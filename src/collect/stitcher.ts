import path from "node:path";
import type {
  FrictionSignal,
  NormalizedArc,
  NormalizedSession,
  SourceName,
} from "../types.js";
import { gitResolveRepoRoot } from "../utils/git.js";
import { cleanUserText, isHumanUserTurn, stripPromptWrappers } from "./normalize.js";

type LinkReason = NormalizedArc["linkReason"];

/**
 * Normalize a session cwd to its git repository root so sessions recorded in
 * different subdirectories of the same repo still link. Non-git (or missing)
 * directories fall back to the resolved absolute path.
 */
function normalizeCwd(cwd: string | null): string | null {
  if (!cwd) return null;
  const resolved = gitResolveRepoRoot(cwd) ?? path.resolve(cwd);
  return resolved.replace(/[\\/]+$/, "");
}

function setsOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const setA = new Set(a);
  return b.some((item) => setA.has(item));
}

const TOPIC_STOP_WORDS = new Set([
  "this", "that", "with", "from", "have", "will", "your", "you", "the", "and", "for",
  "are", "was", "were", "been", "being", "does", "did", "not", "but", "can", "could",
  "should", "would", "there", "their", "them", "then", "than", "when", "what", "which",
  "while", "about", "into", "over", "after", "before", "between", "under", "again",
  "once", "here", "where", "why", "how", "all", "any", "both", "each", "few", "more",
  "most", "other", "some", "such", "only", "own", "same", "too", "very", "just", "also",
  "now", "get", "got", "let", "make", "made", "way", "use", "used", "using", "please",
  "thanks", "thank", "hello", "okay", "yes", "true", "false", "null", "undefined",
  "function", "return", "const", "var", "class", "import", "export", "type", "interface",
  "string", "number", "boolean", "file", "files", "code", "test", "tests", "task",
  "session", "user", "assistant", "tool", "tools", "error", "errors", "need", "want",
  "like", "know", "think", "see", "look", "good", "bad", "new", "old", "one", "two",
]);

const CJK_STOP_BIGRAMS = new Set([
  "我们", "可以", "需要", "现在", "问题", "如果", "因为", "所以", "但是", "然后",
  "已经", "还是", "就是", "这个", "那个", "什么", "怎么", "为什么", "一下", "一个",
  "没有", "不是", "不要", "是否", "以及", "或者", "并且", "目前", "继续", "开始",
]);

/**
 * Distinctive topic keywords for heuristic linking: lowercase latin words
 * (stop words removed) plus CJK bigrams. A single common word is not a topic;
 * Tier 2 requires at least two shared keywords.
 */
function topicKeywords(session: NormalizedSession): Set<string> {
  const text = session.turns
    .flatMap((t) => isHumanUserTurn(t) ? [cleanUserText(t)] :
      t.role === "assistant" ? [stripPromptWrappers(t.text)] : [])
    .join("\n")
    .slice(0, 50_000)
    .toLowerCase();
  const out = new Set<string>();
  for (const m of text.matchAll(/[a-z][a-z0-9_-]{3,}/g)) {
    const w = m[0];
    if (!TOPIC_STOP_WORDS.has(w)) out.add(w);
  }
  for (const m of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0];
    for (let i = 0; i + 2 <= run.length; i++) {
      const bigram = run.slice(i, i + 2);
      if (!CJK_STOP_BIGRAMS.has(bigram)) out.add(bigram);
    }
  }
  return out;
}

function topicOverlap(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const item of small) {
    if (large.has(item)) {
      shared++;
      if (shared >= 2) return true;
    }
  }
  return false;
}

function dedupeSignals(signals: FrictionSignal[]): FrictionSignal[] {
  const seen = new Set<string>();
  const out: FrictionSignal[] = [];
  for (const sig of signals) {
    if (sig.type === "SESSION_REVIEW_SAMPLE") {
      out.push(sig);
      continue;
    }
    const key = `${sig.type}\u0000${sig.evidenceExcerpt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sig);
  }
  return out;
}

export function stitchTaskArcs(
  sessions: NormalizedSession[],
  maxGapMinutes = 30
): NormalizedArc[] {
  if (sessions.length === 0) return [];

  const bounds = sessions.map((session) => {
    const start = Date.parse(session.startedAt);
    const end = Date.parse(session.endedAt);
    return {
      session, start, end,
      first: Number.isFinite(start) ? start : Number.isFinite(end) ? end : Infinity,
      last: Number.isFinite(end) ? end : Number.isFinite(start) ? start : -Infinity,
    };
  }).sort((a, b) => a.first - b.first);
  const sorted = bounds.map(({ session }) => session);
  const n = sorted.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const compStart = bounds.map(({ first }) => first);
  const compEnd = bounds.map(({ last }) => last);
  const compSize = Array<number>(n).fill(1);
  const pairReasons = new Map<number, Set<LinkReason>>();

  const maxGapMs = Math.max(1, maxGapMinutes) * 60 * 1000;
  const MAX_WORKSPACE_GAP_MS = Math.max(maxGapMs, 2 * 60 * 60 * 1000);
  const MAX_ARC_SPAN_MS = 6 * 60 * 60 * 1000;
  const MAX_HANDOFF_SPAN_MS = 12 * 60 * 60 * 1000;
  const MAX_ARC_SESSIONS = 12;

  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };

  const tryUnion = (a: number, b: number, reason: LinkReason, maxSpanMs: number): boolean => {
    const ra = find(a);
    const rb = find(b);
    const root = Math.min(ra, rb);
    const other = Math.max(ra, rb);
    if (root !== other) {
      const start = Math.min(compStart[root]!, compStart[other]!);
      const end = Math.max(compEnd[root]!, compEnd[other]!);
      const size = compSize[root]! + compSize[other]!;
      if (size > MAX_ARC_SESSIONS ||
          (Number.isFinite(start) && Number.isFinite(end) && end - start > maxSpanMs)) return false;

      parent[other] = root;
      compStart[root] = start;
      compEnd[root] = end;
      compSize[root] = size;
      const merged = new Set<LinkReason>([
        ...(pairReasons.get(root) ?? []),
        ...(pairReasons.get(other) ?? []),
        reason,
      ]);
      pairReasons.set(root, merged);
      pairReasons.delete(other);
    } else {
      const existing = pairReasons.get(root) ?? new Set<LinkReason>();
      existing.add(reason);
      pairReasons.set(root, existing);
    }
    return true;
  };

  const bySessionId = new Map<string, number>();
  sorted.forEach((s, idx) => bySessionId.set(s.sessionId, idx));

  // Tier 1a: nearby consecutive sessions sharing an explicit workspace anchor.
  const byWorkspace = new Map<string, number[]>();
  sorted.forEach((s, idx) => {
    if (s.paseoWorkspaceId) {
      const list = byWorkspace.get(s.paseoWorkspaceId) ?? [];
      list.push(idx);
      byWorkspace.set(s.paseoWorkspaceId, list);
    }
  });
  for (const idxs of byWorkspace.values()) {
    for (let i = 1; i < idxs.length; i++) {
      const prev = idxs[i - 1]!;
      const curr = idxs[i]!;
      if (bounds[curr]!.start - bounds[prev]!.end <= MAX_WORKSPACE_GAP_MS) {
        tryUnion(prev, curr, "paseo-workspace", MAX_ARC_SPAN_MS);
      }
    }
  }

  // Tier 1b: explicit cross-session handoff reference. Adapters resolve
  // `<paseo-message source-agent-id="...">` anchors to session ids via the
  // Paseo agentId -> sessionId index before they land in referencedSessionIds.
  sorted.forEach((s, idx) => {
    for (const refId of s.referencedSessionIds) {
      const targetIdx = bySessionId.get(refId);
      if (targetIdx !== undefined && targetIdx !== idx) {
        const earlier = bounds[Math.min(idx, targetIdx)]!;
        const later = bounds[Math.max(idx, targetIdx)]!;
        const gap = Math.max(0, later.first - earlier.last);
        if (gap <= MAX_HANDOFF_SPAN_MS) {
          tryUnion(idx, targetIdx, "handoff-ref", MAX_HANDOFF_SPAN_MS);
        }
      }
    }
  });

  // Tier 2: heuristic — same normalized repo root + gap <= maxGapMinutes +
  // (file overlap OR topic-keyword overlap). Cross-provider alone is NOT
  // sufficient evidence and never merges sessions blindly.
  const normalizedCwds = sorted.map((s) => normalizeCwd(s.cwd));
  const keywords = sorted.map((s) => topicKeywords(s));
  for (let i = 0; i < n; i++) {
    const a = sorted[i]!;
    const cwdA = normalizedCwds[i];
    if (!cwdA) continue;
    const endA = bounds[i]!.end;

    for (let j = i + 1; j < n; j++) {
      const b = sorted[j]!;
      const startB = bounds[j]!.start;
      const gapMs = startB - endA;
      if (!(gapMs <= maxGapMs)) continue;
      if (gapMs < -5 * 60 * 1000) continue; // Ignore unrelated deeply concurrent sessions

      if (cwdA !== normalizedCwds[j]) continue;

      const hasFileOverlap = setsOverlap(a.touchedFiles, b.touchedFiles);
      const hasTopicOverlap = topicOverlap(keywords[i]!, keywords[j]!);
      if (hasFileOverlap || hasTopicOverlap) {
        tryUnion(i, j, "heuristic-cwd-time", MAX_ARC_SPAN_MS);
      }
    }
  }

  const groups = new Map<number, NormalizedSession[]>();
  sorted.forEach((s, idx) => {
    const r = find(idx);
    const list = groups.get(r) ?? [];
    list.push(s);
    groups.set(r, list);
  });

  const arcs: NormalizedArc[] = [];
  for (const [rootIdx, group] of groups) {
    group.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    const reasons = pairReasons.get(rootIdx);
    let linkReason: LinkReason = "single";
    if (group.length > 1 && reasons) {
      if (reasons.has("handoff-ref")) linkReason = "handoff-ref";
      else if (reasons.has("paseo-workspace")) linkReason = "paseo-workspace";
      else if (reasons.has("heuristic-cwd-time")) linkReason = "heuristic-cwd-time";
    }

    const sources = [...new Set<SourceName>(group.map((s) => s.source))];
    const sessionIds = group.map((s) => s.sessionId);
    const first = group[0]!;
    const last = group.reduce((acc, cur) =>
      Date.parse(cur.endedAt) > Date.parse(acc.endedAt) ? cur : acc
    );

    // Attribute the merged arc to the earliest non-null session version
    // (sessions are sorted by startedAt, matching arc.startedAt attribution).
    const effectiveVersion = group.find((s) => s.effectiveVersion)?.effectiveVersion ?? null;

    const skillReads = [...new Set(group.flatMap((s) => s.skillReads ?? []))];
    const reportingSessions = group.filter((s) => s.tokenUsage);
    const tokenUsage =
      reportingSessions.length > 0
        ? {
            input: reportingSessions.reduce((sum, s) => sum + (s.tokenUsage?.input ?? 0), 0),
            output: reportingSessions.reduce((sum, s) => sum + (s.tokenUsage?.output ?? 0), 0),
          }
        : undefined;
    const gitBranch = group.find((s) => s.gitBranch)?.gitBranch ?? null;

    const arc: NormalizedArc = {
      arcId: group.length === 1 ? first.sessionId : `arc_${sessionIds.slice(0, 2).join("_")}`,
      sources,
      sessionIds,
      linkReason,
      cwd: group.find((s) => s.cwd)?.cwd ?? null,
      startedAt: first.startedAt,
      endedAt: last.endedAt,
      effectiveVersion,
      sessions: group,
      frictionSignals: dedupeSignals(group.flatMap((s) => s.frictionSignals)),
    };
    if (skillReads.length > 0) arc.skillReads = skillReads;
    if (tokenUsage) arc.tokenUsage = tokenUsage;
    if (gitBranch) arc.gitBranch = gitBranch;
    arcs.push(arc);
  }

  return arcs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}
