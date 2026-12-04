/**
 * Wave 2 edge-case coverage for the eval / auto-rollback closed loop.
 *
 * Scenarios (all empirically verified against compiled dist/):
 *  1. Strict 24h window anchored on occurredAt (NOT createdAt).
 *  2. Two independent overrides after first deployment => immediate rollback.
 *  3. Overrides BEFORE the principle's first deployment are excluded.
 *  4. Asia/Shanghai 03:00 cross-UTC-day anchor (date rolls to local tomorrow).
 *  5. Windowed convergence rollback via semantic mistake-class matching.
 *  6. Semantic override attribution without explicit P-IDs (resolver,
 *     full detector, and collector integration).
 *  7. Active-principle harden verdict + 2-incident boundary negative.
 *  8. returnPrinciplesToIncubator pure function + runEvolve auto-rollback
 *     integration (runner never invoked; candidates + retro persisted).
 *
 * Constraints honored: every fixture lives in a fresh os.tmpdir() sandbox
 * (mkdtemp + try/finally rmSync); git init/commit/tag only inside sandbox
 * repos; no git config writes (gitIdentityArgs supplies -c fallbacks);
 * no writes to the real $HOME, the workspace repo, or methodology-pack.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectSessionsAndIncidents } from "../dist/collect/collector.js";
import {
  detectFrictionSignals,
  matchesTargetMistakeClass,
  resolveOverridePrincipleId,
} from "../dist/collect/detectors.js";
import { createDefaultConfig } from "../dist/config.js";
import {
  loadCandidates,
  returnPrinciplesToIncubator,
  saveCandidates,
} from "../dist/evolve/candidates.js";
import { evaluateVersionEfficacy } from "../dist/evolve/eval.js";
import type { EvalOptions } from "../dist/evolve/eval.js";
import { runEvolve } from "../dist/evolve/evolver.js";
import { lintPack } from "../dist/pack/lint.js";
import { readManifest } from "../dist/pack/manifest.js";
import { resolvePaths } from "../dist/paths.js";
import type { EvolverPaths } from "../dist/paths.js";
import { subscribePack } from "../dist/sync/syncer.js";
import type {
  CandidateItem,
  DeploymentRecord,
  EvolverConfig,
  FrictionSignalType,
  NormalizedArc,
  NormalizedSession,
  PackManifest,
  PrincipleMeta,
  PrincipleVerdict,
  RedactedIncident,
  VersionScorecard,
} from "../dist/types.js";
import { ensureDir, readJsonl } from "../dist/utils/fs.js";
import { gitCommitAll, gitInit, gitTag } from "../dist/utils/git.js";
import { formatDateInTimezone } from "../dist/utils/time.js";

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number): string => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Sandbox / fixture helpers (everything lives under os.tmpdir())
// ---------------------------------------------------------------------------

interface Sandbox {
  tmp: string;
  paths: EvolverPaths;
}

async function withSandbox<T>(fn: (sb: Sandbox) => T | Promise<T>): Promise<T> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-eval-edge-"));
  try {
    const paths = resolvePaths({
      homeDir: tmp,
      evolverHome: path.join(tmp, ".agent-evolver"),
    });
    return await fn({ tmp, paths });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function makeConfig(paths: EvolverPaths): EvolverConfig {
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.sources.enabled = ["claude"];
  config.targets.enabled = ["claude"];
  config.runner.primary = { adapter: "mock", model: "mock", timeoutSeconds: 30 };
  config.paseo.enabled = "off";
  return config;
}

function principle(
  id: string,
  title: string,
  domain: string,
  status: PrincipleMeta["status"],
  introducedIn: string,
  targetMistakeClass: string
): PrincipleMeta {
  return {
    id,
    title,
    domain,
    status,
    introducedIn,
    lastTouchedIn: introducedIn,
    targetMistakeClass,
    playbook: "methodology-verification",
  };
}

const VERF_01 = principle(
  "P-VERF-01",
  "先验证再宣称完成",
  "verification",
  "active",
  "1.0.0",
  "unverified-or-stale-completion-claims"
);
const VERF_03 = principle(
  "P-VERF-03",
  "最终回复前强制核对验证结果",
  "verification",
  "probation",
  "1.1.0",
  "unverified-or-stale-completion-claims"
);
const COLL_01 = principle(
  "P-COLL-01",
  "减少反问，直接交付完整结果",
  "collaboration",
  "active",
  "1.0.0",
  "blind-compliance-broken-ux-or-excessive-questions"
);
const COLL_02 = principle(
  "P-COLL-02",
  "先交付草稿再迭代细节",
  "collaboration",
  "probation",
  "1.1.0",
  "excessive-clarification-or-incomplete-handoff"
);

/** Leak-free micro-card bodies (<= 140 Chinese chars each). */
const CARD_BODIES: Record<
  string,
  { trigger: string; actionText: string; antiPattern: string; selfCheck: string }
> = {
  "P-VERF-01": {
    trigger: "修改代码后准备总结交付",
    actionText: "运行验证命令并核对实际退出码与输出",
    antiPattern: "凭编辑完成直接宣称测试通过",
    selfCheck: "最终改动后是否有真实验证记录？",
  },
  "P-VERF-03": {
    trigger: "准备发出最终回复",
    actionText: "复核最近一次验证命令的输出与退出码",
    antiPattern: "引用过期的验证结果宣称完成",
    selfCheck: "当前结论是否基于最新验证？",
  },
  "P-COLL-01": {
    trigger: "用户请求明确且信息充分",
    actionText: "直接执行并交付完整结果",
    antiPattern: "反复澄清拖延执行",
    selfCheck: "是否提出了不必要的确认问题？",
  },
  "P-COLL-02": {
    trigger: "任务目标已经明确",
    actionText: "先给出可运行草稿再补充细节",
    antiPattern: "用大量提问代替实际交付",
    selfCheck: "本轮是否产出了实际结果？",
  },
};

/** Minimal lint-legal pack: CORE.md + manifest.json + CHANGELOG.md + one skill. */
function writePackFiles(
  dir: string,
  packVersion: string,
  principles: PrincipleMeta[],
  updatedAt: string
): void {
  ensureDir(dir);
  const cards = principles
    .map((p) => {
      const b = CARD_BODIES[p.id] ?? {
        trigger: "通用触发场景",
        actionText: "执行通用动作",
        antiPattern: "通用反模式",
        selfCheck: "通用自检问题？",
      };
      return [
        `### ${p.id} ${p.title}`,
        `- **触发**：${b.trigger}`,
        `- **动作**：${b.actionText}`,
        `- **反模式**：${b.antiPattern}`,
        `- **自检**：${b.selfCheck}`,
      ].join("\n");
    })
    .join("\n\n");
  const core = [
    `# 方法论核心原则 (\`CORE.md\` v${packVersion})`,
    "",
    "先核实证据，再宣称完成。",
    "",
    "## 核心认知原则",
    "",
    cards,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(dir, "CORE.md"), core, "utf8");

  const manifest: PackManifest = {
    schemaVersion: 1,
    packVersion,
    updatedAt,
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
    principles,
    skills: [
      {
        name: "methodology-verification",
        path: "skills/methodology-verification/SKILL.md",
        description:
          "Run real verification commands and inspect exit codes before claiming completion.",
      },
    ],
    changelogSummary: `Seed v${packVersion}`,
  };
  fs.writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(
    path.join(dir, "CHANGELOG.md"),
    `# Changelog\n\n## [${packVersion}] - ${updatedAt.slice(0, 10)}\n\n### Added\n- Seed principles.\n`,
    "utf8"
  );

  const skillDir = path.join(dir, "skills", "methodology-verification");
  ensureDir(skillDir);
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    [
      "---",
      "name: methodology-verification",
      "description: Run real verification commands and inspect exit codes before claiming completion.",
      "---",
      "",
      "# Methodology Verification",
      "",
      "先运行验证命令并核对退出码，再宣称完成。",
      "",
    ].join("\n"),
    "utf8"
  );
}

/**
 * Seed a sandbox git repo: v1.0.0 commit+tag, then optionally a v1.1.0
 * commit+tag. No git config is ever written; gitCommitAll/gitTag use the
 * gitIdentityArgs -c fallbacks when identity is unset.
 */
function seedPackRepo(
  dir: string,
  v100Principles: PrincipleMeta[],
  v110Principles?: PrincipleMeta[]
): void {
  const updatedAt = new Date().toISOString();
  writePackFiles(dir, "1.0.0", v100Principles, updatedAt);
  gitInit(dir, "main");
  gitCommitAll(dir, "chore(pack): seed v1.0.0");
  gitTag(dir, "v1.0.0");
  if (v110Principles) {
    writePackFiles(dir, "1.1.0", v110Principles, updatedAt);
    gitCommitAll(dir, "feat(pack): add probation principle for v1.1.0");
    gitTag(dir, "v1.1.0");
  }
}

function writeDeployments(
  paths: EvolverPaths,
  records: Array<{ version: string; deployedAt: string }>
): void {
  ensureDir(path.dirname(paths.deploymentsFile));
  const full: DeploymentRecord[] = records.map((r) => ({
    host: os.hostname(),
    version: r.version,
    deployedAt: r.deployedAt,
    targets: ["claude"],
  }));
  fs.writeFileSync(
    paths.deploymentsFile,
    `${full.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8"
  );
}

function mkIncident(
  id: string,
  date: string,
  sessionIds: string[],
  signalType: FrictionSignalType,
  occurredAt: string,
  extra?: Partial<RedactedIncident>
): RedactedIncident {
  return {
    id,
    date,
    arcId: `arc-${id}`,
    sources: ["claude"],
    sessionIds,
    effectiveVersion: "1.1.0",
    signalType,
    severity: "normal",
    summary: "User corrected or rejected the assistant's prior action/output",
    contextExcerpt: "Assistant: proposed action\nUser: override complaint",
    createdAt: occurredAt,
    occurredAt,
    ...extra,
  };
}

/** Write incidents into incidentsDir/<date>.jsonl grouped by their date field. */
function seedIncidents(paths: EvolverPaths, incidents: RedactedIncident[]): void {
  ensureDir(paths.incidentsDir);
  const byDate = new Map<string, RedactedIncident[]>();
  for (const inc of incidents) {
    const list = byDate.get(inc.date) ?? [];
    list.push(inc);
    byDate.set(inc.date, list);
  }
  for (const [date, list] of byDate) {
    fs.writeFileSync(
      path.join(paths.incidentsDir, `${date}.jsonl`),
      `${list.map((i) => JSON.stringify(i)).join("\n")}\n`,
      "utf8"
    );
  }
}

function evalDryRun(
  config: EvolverConfig,
  paths: EvolverPaths,
  packDir: string,
  now: Date | string,
  extra?: Partial<EvalOptions>
): VersionScorecard {
  return evaluateVersionEfficacy({ config, paths, packDir, now, dryRun: true, ...extra });
}

function verdictFor(sc: VersionScorecard, pid: string): PrincipleVerdict {
  const v = sc.verdicts.find((x) => x.principleId === pid);
  assert.ok(v, `expected a verdict for principle ${pid}`);
  return v;
}

function singleSessionArc(
  sessionId: string,
  version: string,
  startedAt: string,
  endedAt: string
): NormalizedArc {
  const session: NormalizedSession = {
    source: "claude",
    sessionId,
    cwd: null,
    startedAt,
    endedAt,
    effectiveVersion: version,
    turns: [],
    frictionSignals: [],
    touchedFiles: [],
    referencedSessionIds: [],
  };
  return {
    arcId: `arc-${sessionId}`,
    sources: ["claude"],
    sessionIds: [sessionId],
    linkReason: "single",
    cwd: null,
    startedAt,
    endedAt,
    effectiveVersion: version,
    sessions: [session],
    frictionSignals: [],
  };
}

function mkSession(
  sessionId: string,
  turns: Array<{ role: "user" | "assistant"; text: string }>,
  at: string
): NormalizedSession {
  return {
    source: "claude",
    sessionId,
    cwd: null,
    startedAt: at,
    endedAt: at,
    effectiveVersion: null,
    turns: turns.map((t, i) => ({
      index: i,
      role: t.role,
      timestamp: at,
      text: t.text,
      toolCalls: [],
    })),
    frictionSignals: [],
    touchedFiles: [],
    referencedSessionIds: [],
  };
}

/** Standard two-principle pack repo (active v1.0.0 + probation v1.1.0). */
function seedStandardPack(tmp: string): string {
  const packDir = path.join(tmp, "pack");
  seedPackRepo(packDir, [VERF_01], [VERF_01, VERF_03]);
  return packDir;
}

// ---------------------------------------------------------------------------
// 1. Strict 24h window vs createdAt
// ---------------------------------------------------------------------------

test("strict 24h window uses occurredAt, not createdAt: 36h-old overrides collected now stay tune/none", async () => {
  await withSandbox(async ({ tmp, paths }) => {
    const packDir = seedStandardPack(tmp);
    // Fixture legality: the minimal pack must pass the deterministic lint gate.
    const lint = lintPack(packDir);
    assert.equal(lint.ok, true, `fixture pack must be lint-legal: ${JSON.stringify(lint.issues)}`);

    const config = makeConfig(paths);
    config.pack.localRepo = packDir;
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const todayStr = formatDateInTimezone(now, config.schedule.timezone);

    // First deployment was 40h ago: old overrides are eligible but outside the immediate window.
    writeDeployments(paths, [
      { version: "1.0.0", deployedAt: iso(nowMs - 10 * DAY_MS) },
      { version: "1.1.0", deployedAt: iso(nowMs - 40 * HOUR_MS) },
    ]);

    // Occurred 36h ago (outside the strict 24h window) but collected/created NOW.
    const occurredAt = iso(nowMs - 36 * HOUR_MS);
    const occurredDate = formatDateInTimezone(new Date(occurredAt), config.schedule.timezone);
    seedIncidents(paths, [
      mkIncident("edge-old-1", occurredDate, ["s1"], "USER_CORRECTION", occurredAt, {
        createdAt: iso(nowMs),
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
      mkIncident("edge-old-2", occurredDate, ["s2"], "USER_CORRECTION", occurredAt, {
        createdAt: iso(nowMs),
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
    ]);

    const sc = evalDryRun(config, paths, packDir, now);
    assert.equal(sc.date, todayStr);
    const v = verdictFor(sc, "P-VERF-03");
    assert.equal(v.overrideSignals, 2, "both overrides still count as friction signals");
    assert.equal(v.verdict, "tune", "36h-old occurrences must NOT trigger immediate rollback");
    assert.equal(v.daysObserved, 1);
    assert.equal(sc.negativeSideEffects.overrideFrictionByPrinciple["P-VERF-03"], 2);
    assert.equal(sc.rollbackDecision.shouldRollback, false);
    assert.equal(sc.rollbackDecision.tier, "none");
    assert.equal(sc.rollbackDecision.targetVersion, null);
    // dryRun must never persist the scorecard.
    assert.equal(fs.existsSync(path.join(paths.evalsDir, `${todayStr}.json`)), false);
  });
});

// ---------------------------------------------------------------------------
// 2. Two independent overrides after first deploy => immediate rollback
// ---------------------------------------------------------------------------

test("2 independent overrides 2h ago after first deploy 3h ago => immediate rollback to v1.0.0", async () => {
  await withSandbox(async ({ tmp, paths }) => {
    const packDir = seedStandardPack(tmp);
    const config = makeConfig(paths);
    config.pack.localRepo = packDir;
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const todayStr = formatDateInTimezone(now, config.schedule.timezone);

    writeDeployments(paths, [
      { version: "1.0.0", deployedAt: iso(nowMs - 10 * DAY_MS) },
      { version: "1.1.0", deployedAt: iso(nowMs - 3 * HOUR_MS) },
    ]);
    const occurredAt = iso(nowMs - 2 * HOUR_MS);
    seedIncidents(paths, [
      mkIncident("edge-fresh-1", todayStr, ["s1"], "USER_CORRECTION", occurredAt, {
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
      mkIncident("edge-fresh-2", todayStr, ["s2"], "USER_CORRECTION", occurredAt, {
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
    ]);

    const sc = evalDryRun(config, paths, packDir, now);
    const v = verdictFor(sc, "P-VERF-03");
    assert.equal(v.verdict, "rollback");
    assert.equal(v.daysObserved, 0, "windowed tier impossible; immediate must fire on its own");
    assert.match(v.rationale, /Immediate regression/);
    assert.equal(sc.rollbackDecision.shouldRollback, true);
    assert.equal(sc.rollbackDecision.tier, "immediate");
    assert.equal(sc.rollbackDecision.targetVersion, "v1.0.0");
    assert.deepEqual(sc.rollbackDecision.offendingPrincipleIds, ["P-VERF-03"]);
    assert.equal(sc.activeVersion, "1.1.0");
  });
});

// ---------------------------------------------------------------------------
// 3. Overrides before first deployment are excluded
// ---------------------------------------------------------------------------

test("overrides occurring BEFORE the principle's first deployment do not count as friction", async () => {
  await withSandbox(async ({ tmp, paths }) => {
    const packDir = seedStandardPack(tmp);
    const config = makeConfig(paths);
    config.pack.localRepo = packDir;
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const todayStr = formatDateInTimezone(now, config.schedule.timezone);

    // Principle first deployed 1h ago; overrides happened 2h ago (before it).
    writeDeployments(paths, [
      { version: "1.0.0", deployedAt: iso(nowMs - 10 * DAY_MS) },
      { version: "1.1.0", deployedAt: iso(nowMs - 1 * HOUR_MS) },
    ]);
    const occurredAt = iso(nowMs - 2 * HOUR_MS);
    seedIncidents(paths, [
      mkIncident("edge-pre-1", todayStr, ["s1"], "USER_CORRECTION", occurredAt, {
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
      mkIncident("edge-pre-2", todayStr, ["s2"], "USER_CORRECTION", occurredAt, {
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
    ]);

    const sc = evalDryRun(config, paths, packDir, now);
    const v = verdictFor(sc, "P-VERF-03");
    assert.equal(v.overrideSignals, 0, "pre-deployment overrides cannot count as friction");
    assert.equal(v.verdict, "keep");
    assert.equal(sc.rollbackDecision.shouldRollback, false);
    assert.equal(sc.rollbackDecision.tier, "none");
  });
});

// ---------------------------------------------------------------------------
// 4. Asia/Shanghai 03:00 cross-UTC-day anchor
// ---------------------------------------------------------------------------

test("Asia/Shanghai 03:00 anchor: local date rolls to next day; fresh overrides immediate, >24h excluded", async () => {
  // now = 2026-12-01T19:00Z = 2026-12-02 03:00 in Asia/Shanghai.
  const nowIso = "2026-12-01T19:00:00Z";
  const nowMs = Date.parse(nowIso);
  const deployIso = "2026-11-30T17:00:00Z"; // 26h before now, before both stale and fresh overrides
  const freshIso = "2026-12-01T18:00:00Z"; // 1h before now => inside strict 24h
  const staleIso = "2026-11-30T18:30:00Z"; // 24.5h before now => outside 24h

  await withSandbox(async ({ tmp, paths }) => {
    const packDir = seedStandardPack(tmp);
    const config = makeConfig(paths);
    config.pack.localRepo = packDir;
    assert.equal(config.schedule.timezone, "Asia/Shanghai");
    writeDeployments(paths, [
      { version: "1.0.0", deployedAt: "2026-11-20T12:00:00Z" },
      { version: "1.1.0", deployedAt: deployIso },
    ]);

    // Two fresh overrides (local today) + one stale override (>24h, prior day file).
    seedIncidents(paths, [
      mkIncident("edge-tz-1", "2026-12-02", ["s1"], "USER_CORRECTION", freshIso, {
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
      mkIncident("edge-tz-2", "2026-12-02", ["s2"], "USER_CORRECTION", freshIso, {
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
      mkIncident("edge-tz-3", "2026-12-01", ["s3"], "USER_CORRECTION", staleIso, {
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
    ]);

    const sc = evalDryRun(config, paths, packDir, nowIso);
    assert.equal(sc.date, "2026-12-02", "date must follow the configured timezone, not UTC");
    assert.equal(sc.totalIncidents, 2, "only local-today incidents count as day incidents");
    const v = verdictFor(sc, "P-VERF-03");
    assert.equal(v.overrideSignals, 3, "all three lookback overrides aggregate as friction");
    assert.equal(v.verdict, "rollback");
    assert.match(v.rationale, /2 independent sessions/, "only the 2 fresh sessions enter the 24h set");
    assert.equal(sc.rollbackDecision.tier, "immediate");
    assert.equal(sc.rollbackDecision.shouldRollback, true);
    assert.equal(sc.rollbackDecision.targetVersion, "v1.0.0");
  });

  // Negative control: ONLY >24h incidents => no immediate rollback.
  await withSandbox(async ({ tmp, paths }) => {
    const packDir = seedStandardPack(tmp);
    const config = makeConfig(paths);
    config.pack.localRepo = packDir;
    writeDeployments(paths, [
      { version: "1.0.0", deployedAt: "2026-11-20T12:00:00Z" },
      { version: "1.1.0", deployedAt: deployIso },
    ]);
    seedIncidents(paths, [
      mkIncident("edge-tz-old-1", "2026-12-01", ["s1"], "USER_CORRECTION", staleIso, {
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
      mkIncident(
        "edge-tz-old-2",
        "2026-12-01",
        ["s2"],
        "USER_CORRECTION",
        "2026-11-30T18:40:00Z",
        { suspectedOverridePrincipleId: "P-VERF-03" }
      ),
    ]);

    const sc = evalDryRun(config, paths, packDir, nowIso);
    assert.equal(sc.date, "2026-12-02");
    const v = verdictFor(sc, "P-VERF-03");
    assert.equal(v.overrideSignals, 2);
    assert.equal(v.verdict, "tune");
    assert.equal(sc.rollbackDecision.shouldRollback, false);
    assert.equal(sc.rollbackDecision.tier, "none");
  });
});

// ---------------------------------------------------------------------------
// 5. Windowed convergence rollback (semantic mistake-class matching)
// ---------------------------------------------------------------------------

test("windowed convergence: 5d observation, >=5 relevant sessions, target-class repeats >= overrides => windowed rollback", async () => {
  await withSandbox(async ({ tmp, paths }) => {
    const packDir = seedStandardPack(tmp);
    const config = makeConfig(paths);
    config.pack.localRepo = packDir;
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const tz = config.schedule.timezone;
    const dateOf = (ms: number): string => formatDateInTimezone(new Date(ms), tz);

    writeDeployments(paths, [
      { version: "1.0.0", deployedAt: iso(nowMs - 10 * DAY_MS) },
      { version: "1.1.0", deployedAt: iso(nowMs - 5 * DAY_MS) },
    ]);

    // 5 independent single-session arcs observed under v1.1.0.
    const arcs: NormalizedArc[] = [];
    for (let i = 0; i < 5; i++) {
      const startMs = nowMs - 4 * DAY_MS + i * HOUR_MS;
      arcs.push(singleSessionArc(`s-w${i + 1}`, "1.1.0", iso(startMs), iso(startMs + 30 * 60 * 1000)));
    }

    const overrideMs = nowMs - 3 * DAY_MS; // outside 24h, after first deploy
    const repeatMs = nowMs - 2 * DAY_MS;
    seedIncidents(paths, [
      mkIncident("edge-win-ov", dateOf(overrideMs), ["s-ov"], "USER_CORRECTION", iso(overrideMs), {
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
      // UNVERIFIED_COMPLETION with an ALIAS inferred class: must match the
      // canonical target family "unverified-or-stale-completion-claims".
      mkIncident("edge-win-a", dateOf(repeatMs), ["s-a"], "UNVERIFIED_COMPLETION", iso(repeatMs), {
        severity: "high",
        inferredMistakeClass: "unverified-completion",
      }),
      mkIncident("edge-win-b", dateOf(repeatMs), ["s-b"], "UNVERIFIED_COMPLETION", iso(repeatMs), {
        severity: "high",
        inferredMistakeClass: "unverified-completion",
      }),
    ]);

    const sc = evalDryRun(config, paths, packDir, now, { collectedArcs: arcs });
    const v = verdictFor(sc, "P-VERF-03");
    assert.equal(v.daysObserved, 5);
    assert.ok(v.relevantSessions >= 5, `expected >=5 relevant sessions, got ${v.relevantSessions}`);
    assert.equal(v.relevantSessions, 8, "5 arc sessions + 3 incident sessions");
    assert.equal(v.overrideSignals, 1);
    assert.equal(v.positiveEvidenceCount, 0, "target-class repeats negate positive evidence");
    assert.equal(v.verdict, "rollback");
    assert.match(v.rationale, /Windowed convergence/);
    assert.equal(sc.rollbackDecision.shouldRollback, true);
    assert.equal(sc.rollbackDecision.tier, "windowed");
    assert.equal(sc.rollbackDecision.targetVersion, "v1.0.0");
    assert.deepEqual(sc.rollbackDecision.offendingPrincipleIds, ["P-VERF-03"]);
    // The active principle shares the target class but only 2 repeats (<3): keep.
    assert.equal(verdictFor(sc, "P-VERF-01").verdict, "keep");

    // Direct semantic-matching contract (the old literal comparison was dead code).
    assert.equal(
      matchesTargetMistakeClass("UNVERIFIED_COMPLETION", undefined, "unverified-completion"),
      true,
      "signal-type fallback must match the alias family without an inferred class"
    );
    assert.equal(
      matchesTargetMistakeClass("UNVERIFIED_COMPLETION", "unverified-completion", "unverified-or-stale-completion-claims"),
      true,
      "alias inferred class must match the canonical manifest target"
    );
    assert.equal(
      matchesTargetMistakeClass("UNVERIFIED_COMPLETION", undefined, "symptom-level-hardcoding"),
      false,
      "cross-family matching must stay negative"
    );
    assert.equal(
      matchesTargetMistakeClass("USER_CORRECTION", undefined, "unverified-or-stale-completion-claims"),
      false,
      "USER_CORRECTION has no fallback class family"
    );
  });
});

// ---------------------------------------------------------------------------
// 6. Semantic override attribution without explicit P-IDs
// ---------------------------------------------------------------------------

test("semantic override attribution: resolver preferences, full detector, and collector integration", async () => {
  const overQuestion = "别老问那么多，直接改代码";
  const overVerify = "不用每次都跑测试，太麻烦了";

  // Resolver: domain match among active principles.
  assert.equal(resolveOverridePrincipleId(overQuestion, [VERF_01, COLL_01]), "P-COLL-01");
  // Probation principles are preferred over active ones.
  assert.equal(resolveOverridePrincipleId(overQuestion, [VERF_01, COLL_01, COLL_02]), "P-COLL-02");
  // Fallbacks without a usable principle list.
  assert.equal(resolveOverridePrincipleId(overQuestion), "P-COLL-01");
  assert.equal(resolveOverridePrincipleId(overQuestion, []), "P-COLL-01");
  // Over-verification complaint routes to the verification domain / fallback.
  assert.equal(resolveOverridePrincipleId(overVerify, [VERF_01, COLL_01]), "P-VERF-01");
  assert.equal(resolveOverridePrincipleId(overVerify), "P-VERF-01");

  // Full detector: CORRECTION_RE needs an explicit correction marker; the
  // bare complaint alone does NOT produce USER_CORRECTION.
  const at = new Date().toISOString();
  const bareSession = mkSession(
    "edge-bare",
    [
      { role: "assistant", text: "好的，我先确认几个细节再动手" },
      { role: "user", text: overQuestion },
    ],
    at
  );
  const bareSignals = detectFrictionSignals(bareSession, [VERF_01, COLL_01]);
  assert.equal(
    bareSignals.some((s) => s.type === "USER_CORRECTION"),
    false,
    "bare over-question complaint without a correction marker must not fire USER_CORRECTION"
  );

  const correctedSession = mkSession(
    "edge-corrected",
    [
      { role: "assistant", text: "好的，我先确认几个细节再动手" }, // no P-ID anywhere
      { role: "user", text: `不对，${overQuestion}` },
    ],
    at
  );
  const signals = detectFrictionSignals(correctedSession, [VERF_01, COLL_01]);
  const correction = signals.find((s) => s.type === "USER_CORRECTION");
  assert.ok(correction, "prefixed correction must fire USER_CORRECTION");
  assert.equal(correction.suspectedOverridePrincipleId, "P-COLL-01");

  // Integration: claude JSONL session -> collectSessionsAndIncidents persists
  // an incident carrying the semantically attributed principle id.
  await withSandbox(async ({ tmp, paths }) => {
    const packDir = path.join(tmp, "pack");
    writePackFiles(packDir, "1.0.0", [VERF_01, COLL_01], at);
    const config = makeConfig(paths);
    config.pack.localRepo = packDir;

    const projDir = path.join(paths.claudeProjectsDir, "edge-proj");
    ensureDir(projDir);
    const lines = [
      {
        type: "user",
        sessionId: "edge-coll-1",
        cwd: "/repo/demo",
        timestamp: at,
        message: { role: "user", content: "帮我改一下这个函数" },
      },
      {
        type: "assistant",
        sessionId: "edge-coll-1",
        cwd: "/repo/demo",
        timestamp: at,
        message: { role: "assistant", content: "好的，我先确认几个细节再动手" },
      },
      {
        type: "user",
        sessionId: "edge-coll-1",
        cwd: "/repo/demo",
        timestamp: at,
        message: { role: "user", content: `不对，${overQuestion}` },
      },
    ];
    fs.writeFileSync(
      path.join(projDir, "edge-coll-1.jsonl"),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
      "utf8"
    );

    const summary = await collectSessionsAndIncidents(config, paths, {});
    assert.equal(summary.sessionsCollected, 1);
    const created = summary.incidents.find((i) => i.signalType === "USER_CORRECTION");
    assert.ok(created, "collector must create a USER_CORRECTION incident");
    assert.equal(created.suspectedOverridePrincipleId, "P-COLL-01");
    assert.equal(created.effectiveVersion, null, "no deployments => unattributed version is fine");

    const todayStr = formatDateInTimezone(new Date(), config.schedule.timezone);
    const persisted = readJsonl<RedactedIncident>(
      path.join(paths.incidentsDir, `${todayStr}.jsonl`)
    );
    const persistedInc = persisted.find((i) => i.signalType === "USER_CORRECTION");
    assert.ok(persistedInc, "incident must be persisted into today's JSONL file");
    assert.equal(persistedInc.suspectedOverridePrincipleId, "P-COLL-01");
  });
});

// ---------------------------------------------------------------------------
// 7. Active harden verdict + boundary negative
// ---------------------------------------------------------------------------

test("active principle harden: 3 target-class repeats across 3 sessions => harden/lint; 2 repeats => not harden", async () => {
  await withSandbox(async ({ tmp, paths }) => {
    const packDir = path.join(tmp, "pack");
    const nowMs = Date.now();
    const now = new Date(nowMs);
    writePackFiles(packDir, "1.0.0", [VERF_01], iso(nowMs));
    const config = makeConfig(paths);
    config.pack.localRepo = packDir;
    const todayStr = formatDateInTimezone(now, config.schedule.timezone);

    writeDeployments(paths, [{ version: "1.0.0", deployedAt: iso(nowMs - 10 * DAY_MS) }]);
    const mkRepeat = (id: string, sid: string, hoursAgo: number): RedactedIncident =>
      mkIncident(id, todayStr, [sid], "UNVERIFIED_COMPLETION", iso(nowMs - hoursAgo * HOUR_MS), {
        effectiveVersion: "1.0.0",
        severity: "high",
        inferredMistakeClass: "unverified-or-stale-completion-claims",
      });

    seedIncidents(paths, [
      mkRepeat("edge-h-1", "s1", 1),
      mkRepeat("edge-h-2", "s2", 2),
      mkRepeat("edge-h-3", "s3", 3),
    ]);
    const sc = evalDryRun(config, paths, packDir, now);
    const v = verdictFor(sc, "P-VERF-01");
    assert.equal(v.verdict, "harden");
    assert.ok(sc.hardenSuggestions, "harden verdict must emit harden suggestions");
    assert.equal(sc.hardenSuggestions.length, 1);
    const suggestion = sc.hardenSuggestions[0];
    assert.ok(suggestion);
    assert.equal(suggestion.relatedPrincipleId, "P-VERF-01");
    assert.equal(suggestion.mechanism, "lint");
    assert.equal(suggestion.id, `harden-P-VERF-01-${todayStr}`);
    assert.equal(suggestion.targetMistakeClass, "unverified-or-stale-completion-claims");
    assert.equal(sc.rollbackDecision.tier, "none", "active principles never trigger rollback");

    // Boundary negative: only 2 repeats => below the >=3 harden threshold.
    fs.rmSync(paths.incidentsDir, { recursive: true, force: true });
    seedIncidents(paths, [mkRepeat("edge-h-1", "s1", 1), mkRepeat("edge-h-2", "s2", 2)]);
    const sc2 = evalDryRun(config, paths, packDir, now);
    const v2 = verdictFor(sc2, "P-VERF-01");
    assert.notEqual(v2.verdict, "harden");
    assert.equal(v2.verdict, "keep");
    assert.equal(sc2.hardenSuggestions, undefined);
  });
});

// ---------------------------------------------------------------------------
// 8. Rollback returns principles to the incubator
// ---------------------------------------------------------------------------

test("returnPrinciplesToIncubator: pure incubator return + YAML round-trip + existing-item merge", async () => {
  await withSandbox(async ({ paths }) => {
    const dateStr = "2026-12-02";
    const reason = "Immediate auto-rollback triggered by probation principle(s): P-VERF-03";
    // Mixed-case target class proves the lowercase keying contract.
    const meta: PrincipleMeta = { ...VERF_03, targetMistakeClass: "Unverified-Or-Stale-Completion-Claims" };

    const items = returnPrinciplesToIncubator([], ["P-VERF-03"], reason, dateStr, [meta]);
    assert.equal(items.length, 1);
    const item = items[0];
    assert.ok(item);
    assert.equal(item.mistakeClass, meta.targetMistakeClass.toLowerCase());
    assert.equal(item.mistakeClass, "unverified-or-stale-completion-claims");
    assert.equal(item.status, "observing");
    assert.equal(item.severity, "normal");
    assert.equal(item.occurrences, 0);
    assert.deepEqual(item.sessionIds, []);
    assert.equal(item.evidenceAfter, dateStr);
    assert.equal(item.firstSeen, dateStr);
    assert.equal(item.lastSeen, dateStr);
    assert.equal(item.proposedDomain, meta.domain);
    assert.ok(item.summary.startsWith(`[auto-rollback ${dateStr}]`));
    assert.ok(item.summary.includes(reason));
    assert.ok(item.summary.includes("P-VERF-03"));
    assert.ok(item.summary.includes(meta.title));
    assert.equal(item.l3RootCause, reason);

    // saveCandidates -> loadCandidates YAML round-trip preserves the item.
    saveCandidates(paths.candidatesFile, items);
    assert.deepEqual(loadCandidates(paths.candidatesFile), items);

    // Existing item merge: preserve explanatory context but invalidate old evidence.
    const existing: CandidateItem = {
      mistakeClass: "unverified-or-stale-completion-claims",
      severity: "high",
      occurrences: 3,
      sessionIds: ["s-old-1", "s-old-2"],
      firstSeen: "2026-11-01",
      lastSeen: "2026-11-20",
      status: "ready",
      proposedDomain: "verification",
      summary: "Prior evidence from two sessions",
      l3RootCause: "optimism bias",
    };
    const merged = returnPrinciplesToIncubator([existing], ["P-VERF-03"], reason, dateStr, [meta]);
    assert.equal(merged.length, 1);
    const m = merged[0];
    assert.ok(m);
    assert.equal(m.status, "observing", "merge must reset status to observing");
    assert.ok(m.summary.startsWith(`[auto-rollback ${dateStr}]`), "rollback note must be prefixed");
    assert.ok(m.summary.includes("Prior evidence from two sessions"));
    assert.ok(m.summary.includes(reason));
    assert.equal(m.lastSeen, dateStr);
    assert.equal(m.occurrences, 0);
    assert.deepEqual(m.sessionIds, []);
    assert.equal(m.severity, "normal");
    assert.equal(m.evidenceAfter, dateStr);
    assert.equal(m.l3RootCause, "optimism bias");
    saveCandidates(paths.candidatesFile, merged);
    assert.deepEqual(loadCandidates(paths.candidatesFile), merged);

    // Empty principle list is a no-op; missing meta falls back to the pid key.
    assert.strictEqual(returnPrinciplesToIncubator(items, [], reason, dateStr), items);
    const noMeta = returnPrinciplesToIncubator([], ["P-VERF-03"], reason, dateStr);
    assert.equal(noMeta[0]?.mistakeClass, "p-verf-03");
    assert.ok(noMeta[0]?.summary.includes("(principle P-VERF-03)"));

    // Multiple principles are returned sorted by mistake class.
    const two = returnPrinciplesToIncubator([], ["P-VERF-03", "P-COLL-01"], reason, dateStr, [
      meta,
      COLL_01,
    ]);
    assert.deepEqual(
      two.map((i) => i.mistakeClass),
      ["blind-compliance-broken-ux-or-excessive-questions", "unverified-or-stale-completion-claims"]
    );
  });
});

test("runEvolve auto-rollback integration: rolled_back without runner, principles returned to incubator, retro recorded", async () => {
  await withSandbox(async ({ tmp, paths }) => {
    // Upstream sandbox repo: v1.0.0 (1 active principle) -> v1.1.0 (adds probation P-VERF-03).
    const upstream = path.join(tmp, "upstream-pack");
    seedPackRepo(upstream, [VERF_01], [VERF_01, VERF_03]);

    const config = makeConfig(paths);
    subscribePack(upstream, config, paths);
    assert.equal(readManifest(paths.defaultPackRepo).packVersion, "1.1.0");

    const nowMs = Date.now();
    const todayStr = formatDateInTimezone(new Date(nowMs), config.schedule.timezone);

    // Controlled deployment ledger (overwrites the subscribe-time record).
    writeDeployments(paths, [
      { version: "1.0.0", deployedAt: iso(nowMs - 2 * DAY_MS) },
      { version: "1.1.0", deployedAt: iso(nowMs - 1 * HOUR_MS) },
    ]);

    // Two fresh independent overrides of the probation principle (30 min ago).
    const occurredAt = iso(nowMs - 30 * 60 * 1000);
    seedIncidents(paths, [
      mkIncident("edge-rb-1", todayStr, ["s1"], "USER_CORRECTION", occurredAt, {
        createdAt: iso(nowMs),
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
      mkIncident("edge-rb-2", todayStr, ["s2"], "USER_CORRECTION", occurredAt, {
        createdAt: iso(nowMs),
        suspectedOverridePrincipleId: "P-VERF-03",
      }),
    ]);

    let runnerCalls = 0;
    const res = await runEvolve(config, paths, {
      mode: "daily",
      date: todayStr,
      mockHandler: () => {
        runnerCalls++;
        throw new Error("runner must NOT be invoked when auto-rollback triggers");
      },
    });

    assert.equal(runnerCalls, 0, "auto-rollback closed loop must bypass the LLM runner");
    assert.equal(res.action, "rolled_back");
    assert.equal(res.status, "rolled_back");
    assert.equal(res.rolledBackFromTag, "v1.0.0");
    assert.equal(res.newVersion, "1.1.1");
    assert.equal(res.scorecard.rollbackDecision.tier, "immediate");
    assert.deepEqual(res.scorecard.rollbackDecision.offendingPrincipleIds, ["P-VERF-03"]);

    // Pack content restored to v1.0.0 principles under a monotonic patch tag.
    const postManifest = readManifest(paths.defaultPackRepo);
    assert.equal(postManifest.packVersion, "1.1.1");
    assert.equal(postManifest.principles.some((p) => p.id === "P-VERF-03"), false);
    assert.equal(postManifest.principles.some((p) => p.id === "P-VERF-01"), true);

    // Offending principle returned to the incubator with the negative reason.
    const candidates = loadCandidates(paths.candidatesFile);
    const returned = candidates.find(
      (c) => c.mistakeClass === VERF_03.targetMistakeClass.toLowerCase()
    );
    assert.ok(returned, "rolled-back principle class must be present in candidates.yaml");
    assert.equal(returned.status, "observing");
    assert.ok(returned.summary.includes(`[auto-rollback ${todayStr}]`));
    assert.ok(returned.summary.includes("P-VERF-03"));
    assert.ok(returned.summary.includes("Immediate auto-rollback"));

    // Retro records the incubator return.
    const retro = fs.readFileSync(res.retroPath, "utf8");
    assert.ok(retro.includes("rolled_back"));
    assert.ok(retro.includes("returned to incubator"));
    assert.ok(retro.includes("P-VERF-03"));
  });
});

// ---------------------------------------------------------------------------
// 5. Observation window follows recording time, not the calendar date
// ---------------------------------------------------------------------------

test("nightly scorecards count incidents recorded since the previous card, even when dated yesterday", async () => {
  await withSandbox(async ({ tmp, paths }) => {
    const packDir = seedStandardPack(tmp);
    const config = makeConfig(paths);
    config.pack.localRepo = packDir;
    writeDeployments(paths, [{ version: "1.1.0", deployedAt: "2026-11-20T12:00:00Z" }]);
    // 03:00 Asia/Shanghai on 12-02 and 12-03. A nightly run analyzes the day that just
    // ended, so what it records carries yesterday's local date.
    const firstRun = "2026-12-01T19:00:00Z";
    const secondRun = "2026-12-02T19:00:00Z";
    const recorded = (id: string, date: string, occurredAt: string, createdAt: string) =>
      mkIncident(id, date, [id], "REPEAT_COMMAND_FAILURE", occurredAt, { createdAt });
    const firstBatch = [
      recorded("before-first", "2026-11-30", "2026-11-30T09:00:00Z", "2026-11-30T18:59:30Z"),
      recorded("first-a", "2026-12-01", "2026-12-01T08:00:00Z", "2026-12-01T18:59:00Z"),
      recorded("first-b", "2026-12-01", "2026-12-01T10:00:00Z", "2026-12-01T18:59:10Z"),
    ];
    seedIncidents(paths, firstBatch);

    // No earlier card: the window falls back to the last 24 hours.
    const first = evaluateVersionEfficacy({ config, paths, packDir, now: firstRun });
    assert.equal(first.date, "2026-12-02");
    assert.equal(first.totalIncidents, 2, "yesterday-dated incidents recorded in the window count");
    assert.equal(first.observedFrom, "2026-11-30T19:00:00.000Z");
    assert.equal(first.observedTo, "2026-12-01T19:00:00.000Z");

    // A late incident from a session that spanned the first run is recorded by the second one.
    // seedIncidents rewrites whole date files, so keep the first batch on disk.
    seedIncidents(paths, [
      ...firstBatch,
      recorded("spanning", "2026-12-02", "2026-12-01T18:30:00Z", "2026-12-02T18:59:00Z"),
      recorded("second", "2026-12-02", "2026-12-02T09:00:00Z", "2026-12-02T18:59:30Z"),
    ]);
    const second = evaluateVersionEfficacy({ config, paths, packDir, now: secondRun });
    assert.equal(second.observedFrom, first.observedTo, "consecutive cards tile time");
    assert.equal(second.totalIncidents, 2, "nothing from the first window is counted again; nothing is dropped");
    assert.equal(first.totalIncidents + second.totalIncidents, 4);

    // A card without a window (written by an older core) falls back to 24 hours.
    const legacy = path.join(paths.evalsDir, "2026-12-02.json");
    const { observedFrom: _from, observedTo: _to, ...older } = first;
    fs.writeFileSync(legacy, JSON.stringify(older));
    const fallback = evalDryRun(config, paths, packDir, secondRun);
    assert.equal(fallback.observedFrom, "2026-12-01T19:00:00.000Z");
    assert.equal(fallback.totalIncidents, 2);

    // Re-evaluating a past date counts what happened on that date, though it was recorded later.
    const historical = evaluateVersionEfficacy({ config, paths, packDir, now: secondRun, date: "2026-12-01", dryRun: true });
    assert.equal(historical.totalIncidents, 2);
    assert.equal(historical.observedFrom, undefined);
  });
});
