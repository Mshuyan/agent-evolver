import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runPipelineAudit } from "../dist/commands/audit.js";
import { enableProject } from "../dist/commands/project.js";
import { recordMistake } from "../dist/commands/record-mistake.js";
import { compileDenylistPattern, redactText } from "../dist/collect/redactor.js";
import { createDefaultConfig } from "../dist/config.js";
import { loadCandidates } from "../dist/evolve/candidates.js";
import { endOfDateInTimezoneMs, evaluateVersionEfficacy } from "../dist/evolve/eval.js";
import { runEvolve } from "../dist/evolve/evolver.js";
import { buildProjectReviewerPrompt, runProjectEvolve } from "../dist/evolve/project-evolver.js";
import {
  buildEvolutionPrompt, buildLintRepairPrompt, buildReviewerPrompt, MAX_EVOLUTION_PROMPT_CHARS,
} from "../dist/evolve/prompts.js";
import { lintPack } from "../dist/pack/lint.js";
import { matchesDenylistPattern } from "../dist/pack/lint-shared.js";
import { createInitialProjectManifest, lintProjectPack, renderProjectCharterMarkdown } from "../dist/pack/project-pack.js";
import { resolvePaths, resolveProjectPrivatePaths } from "../dist/paths.js";
import { appendJsonl, readJsonl, writeFileAtomic, writeJsonAtomic } from "../dist/utils/fs.js";
import type {
  CandidateItem, EvolutionProposal, PackManifest, PrincipleMeta, RedactedIncident,
} from "../src/types.js";

const DATE = "2026-03-08";
const TIME = DATE + "T15:00:00.000Z";
const CLASS = "verify-current-result";
const PRINCIPLE_ID = "P-VERF-01";
const PROBATION_ID = "P-VERF-02";
const PROJECT_ID = "PP-VERF-01";

const active: PrincipleMeta = {
  id: PRINCIPLE_ID, title: "Check the current result", domain: "verification",
  status: "active", introducedIn: "1.0.1", lastTouchedIn: "1.0.1",
  targetMistakeClass: CLASS, playbook: "",
};
const probation: PrincipleMeta = {
  ...active, id: PROBATION_ID, status: "probation", targetMistakeClass: "verify-current-source",
};

const manifest: PackManifest = {
  schemaVersion: 1, packVersion: "1.0.1", updatedAt: DATE + "T14:00:00.000Z",
  coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
  principles: [active, probation], skills: [], changelogSummary: "Fixture release",
};

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-deep-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: root, evolverHome: path.join(root, "evolver-state") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.schedule.timezone = "UTC";
  config.paseo.enabled = "off";
  config.sources.enabled = ["claude"];
  config.sources.autoDetect = false;
  config.sources.arcStitching.enabled = false;
  config.runner.primary = { adapter: "mock", model: "fixture", timeoutSeconds: 5 };
  config.publish.autoGitCommitTag = false;
  config.publish.autoGitPush = false;
  const packDir = paths.defaultPackRepo;
  config.pack.localRepo = packDir;
  writeJsonAtomic(path.join(packDir, "manifest.json"), manifest);
  writeFileAtomic(path.join(packDir, "CORE.md"), "# Fixture charter\n");
  writeFileAtomic(path.join(packDir, "CHANGELOG.md"), "# Fixture changelog\n");
  return { root, config, paths, packDir };
}

function incident(id: string, overrides: Partial<RedactedIncident> = {}): RedactedIncident {
  return {
    id, date: DATE, createdAt: TIME, occurredAt: TIME, arcId: "arc-" + id,
    sources: ["claude"], sessionIds: ["session-" + id], effectiveVersion: "1.0.1",
    signalType: "MANUAL_RECORD", severity: "normal", summary: "Result was not checked",
    contextExcerpt: "The reported status lacked a check", inferredMistakeClass: CLASS, ...overrides,
  };
}

function proposal(): EvolutionProposal {
  return {
    analysisSummary: "Review current result checks",
    l0ToL3Findings: [],
    selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "Checked" },
    bumpLevel: "patch",
    changelogBullets: ["Verify the current result"],
    principleChanges: [{
      action: "add", id: PROJECT_ID, domain: "verification", title: "核验本次结果",
      targetMistakeClass: CLASS, playbook: "",
      trigger: "报告成功前", actionText: "核验本次结果",
      antiPattern: "根据旧记录判定结果", selfCheck: "证据是否对应本次操作？",
    }],
    skillUpdates: [],
  };
}

test("manual violations produce harden and legacy manual records do not produce override friction", (t) => {
  const f = fixture(t);
  const options = { config: f.config, paths: f.paths, suspectedPrincipleId: PRINCIPLE_ID };
  const violations = ["session-a", "session-a", "session-b"].map((sessionId, i) => recordMistake({
    ...options, sessionId, summary: "Fixture violation " + i,
  }));
  const date = violations[0]!.date;
  const file = path.join(f.paths.incidentsDir, date + ".jsonl");
  for (const id of ["legacy-a", "legacy-b"]) {
    appendJsonl(file, incident(id, {
      date, createdAt: violations[0]!.createdAt, occurredAt: violations[0]!.occurredAt,
      suspectedOverridePrincipleId: PROBATION_ID, inferredMistakeClass: "unrelated-mistake",
    }));
  }
  for (const violation of readJsonl<RedactedIncident>(file).slice(0, 3)) {
    assert.equal(violation.violatedPrincipleId, PRINCIPLE_ID);
    assert.ok(!Object.hasOwn(violation, "suspectedOverridePrincipleId"));
    assert.notEqual(violation.inferredMistakeClass, CLASS);
  }
  const card = evaluateVersionEfficacy({ ...f, date, dryRun: true });
  assert.equal(card.totalIncidents, 5);
  assert.deepEqual(card.negativeSideEffects.overrideFrictionByPrinciple, {});
  assert.equal(card.verdicts.find((item) => item.principleId === PRINCIPLE_ID)?.verdict, "harden");
  const probationVerdict = card.verdicts.find((item) => item.principleId === PROBATION_ID);
  assert.equal(probationVerdict?.overrideSignals, 0);
  assert.notEqual(probationVerdict?.verdict, "rollback");
  assert.equal(card.rollbackDecision.shouldRollback, false);
  assert.match(buildEvolutionPrompt({
    mode: "daily", date, coreMarkdown: "# Fixture charter", manifest, scorecard: card,
    incidents: violations, candidates: [],
  }), /"violatedPrincipleId":"P-VERF-01"/);
});

test("project promotion requires two sessions or one high-severity incident", async (t) => {
  for (const [label, severities, expected] of [
    ["one-normal", ["normal"], "no_change"],
    ["two-normal", ["normal", "normal"], "published"],
    ["one-high", ["high"], "published"],
  ] as const) {
    await t.test(label, async (subtest) => {
      const f = fixture(subtest);
      const dir = path.join(f.root, "project-fixture");
      fs.mkdirSync(dir);
      const { project, config } = enableProject(f.config, f.paths, { dir, publishMode: "auto" });
      const ledger = resolveProjectPrivatePaths(f.paths, project.id);
      for (const [i, severity] of severities.entries()) {
        appendJsonl(path.join(ledger.incidentsDir, DATE + ".jsonl"), incident("project-" + i, {
          scope: "project", projectId: project.id, severity,
        }));
      }
      const change = proposal();
      change.l0ToL3Findings.push({
        mistakeClass: CLASS, l0Symptom: "Unverified result", l1ActionError: "Skipped verification",
        l2ProcessGap: "No verification step", l3CognitiveRootCause: "Assumed evidence was current",
        severity: severities[0], recommendedAction: "promote_principle",
        evidenceIncidentIds: severities.map((_, i) => "project-" + i), elevateToGlobal: true,
      });
      const opts = { date: DATE, mode: "daily", force: true, skipCollect: true,
        mockHandler: () => JSON.stringify(change) } as const;
      const result = await runProjectEvolve(config, f.paths, project, opts);
      assert.equal(result.action, expected, JSON.stringify(result.lint));
      assert.ok(fs.existsSync(path.join(ledger.rootDir, "elevates", "findings.json")));
      const [candidate] = loadCandidates(ledger.candidatesFile);
      assert.equal(candidate?.mistakeClass, CLASS);
      if (expected === "no_change") {
        assert.deepEqual(result.gatedDowngrades?.map((item) => item.id), [PROJECT_ID]);
        assert.deepEqual(result.proposal?.principleChanges, []);
        assert.equal(result.newVersion, undefined);
        assert.equal(candidate?.status, "observing");
      } else {
        assert.equal(result.gatedDowngrades, undefined);
        assert.equal(result.newVersion, "1.0.1");
        assert.equal(candidate?.status, "promoted");
      }
    });
  }
});

test("global scoring filters both exposure bounds and dry-run includes deduplicated transient evidence", async (t) => {
  const f = fixture(t);
  appendJsonl(f.paths.deploymentsFile, {
    host: os.hostname(), version: "1.0.1", deployedAt: DATE + "T14:00:00.000Z", targets: [],
  });
  const preTime = DATE + "T13:00:00.000Z";
  const old = [
    incident("pre-1", { occurredAt: preTime }),
    incident("pre-2", { occurredAt: preTime, effectiveVersion: null }),
    incident("old-version", { effectiveVersion: "1.0.0" }),
    incident("old-override", { signalType: "USER_CORRECTION", effectiveVersion: "1.0.0",
      suspectedOverridePrincipleId: PROBATION_ID, inferredMistakeClass: "verify-current-source" }),
  ];
  for (const item of old) appendJsonl(path.join(f.paths.incidentsDir, DATE + ".jsonl"), item);
  const at = { ...f, now: DATE + "T18:00:00.000Z", dryRun: true };
  const clean = evaluateVersionEfficacy(at);
  assert.equal(clean.verdicts[0]?.verdict, "keep");
  assert.equal(clean.verdicts[0]?.positiveEvidenceCount, 0);
  assert.equal(clean.verdicts[1]?.overrideSignals, 0);

  const fresh = [
    incident("fresh-1"),
    incident("fresh-2", { effectiveVersion: null }),
    incident("fresh-3", { violatedPrincipleId: PRINCIPLE_ID, inferredMistakeClass: "unrelated-mistake" }),
  ];
  const card = evaluateVersionEfficacy({ ...at, transientIncidents: [...fresh, old[0]!] });
  assert.equal(card.totalIncidents, old.length + fresh.length);
  assert.equal(card.verdicts[0]?.verdict, "harden");
  assert.equal(fs.existsSync(path.join(f.paths.evalsDir, DATE + ".json")), false);

  const preview = await runEvolve(f.config, f.paths, {
    mode: "daily", date: DATE, dryRun: true,
    preCollectedSummary: {
      sessionsCollected: 0, arcsStitched: 0, incidentsCreated: fresh.length, bySource: {},
      arcs: [], sessions: [], incidents: fresh, failedSources: [],
    },
    mockHandler: () => JSON.stringify({ ...proposal(), bumpLevel: "none", principleChanges: [] }),
  });
  assert.equal(preview.scorecard?.totalIncidents, card.totalIncidents);
  assert.equal(preview.scorecard?.verdicts[0]?.verdict, "harden");
  assert.equal(fs.existsSync(path.join(f.paths.evalsDir, DATE + ".json")), false);
});

test("local end-of-day respects daylight-saving transition days", () => {
  assert.equal(endOfDateInTimezoneMs("2026-03-08", "America/New_York"), Date.parse("2026-03-09T03:59:59.999Z"));
  assert.equal(endOfDateInTimezoneMs("2026-11-01", "America/New_York"), Date.parse("2026-11-02T04:59:59.999Z"));
});

test("review and lint-repair prompts budget oversized input while preserving their instructions and JSON", (t) => {
  const f = fixture(t);
  const large = 'fixture\\escape"\n'.repeat(6_000);
  assert.ok(large.length > 60_000);
  const change = { ...proposal(), analysisSummary: large, changelogBullets: [large] };
  const projectManifest = createInitialProjectManifest({ id: "project-fixture", name: "Fixture" });
  const baseScorecard = evaluateVersionEfficacy({ ...f, date: DATE, dryRun: true });
  const scorecard = { ...baseScorecard, verdicts: [{ ...baseScorecard.verdicts[0]!, rationale: large }] };
  const candidates: CandidateItem[] = Array.from({ length: 80 }, (_, i) => ({
    mistakeClass: "case-" + i, proposedDomain: "verification", summary: large, l3RootCause: large, occurrences: 1,
    firstSeen: DATE, lastSeen: DATE, sessionIds: ["session-" + i], severity: "normal", status: "observing",
  }));
  const incidents = Array.from({ length: 60 }, (_, i) => incident("review-" + i, {
    summary: large, contextExcerpt: large,
  }));
  incidents.push(incident("review-important", { severity: "high", violatedPrincipleId: PROJECT_ID }));
  const context = { proposal: change, currentCore: large, stagedCore: large, scorecard };
  const review = buildReviewerPrompt({ ...context, stagedManifest: { ...manifest, changelogSummary: large } });
  const projectReview = buildProjectReviewerPrompt({
    ...context, stagedManifest: { ...projectManifest, changelogSummary: large }, incidents, candidates,
  });
  const repair = buildLintRepairPrompt({
    date: DATE, mode: "daily", originalProposal: change, coreMarkdown: large,
    manifest: { ...manifest, changelogSummary: large },
    lintIssues: Array.from({ length: 80 }, (_, i) => ({
      severity: "error", file: "CORE.md", code: "FIXTURE_" + i, message: large,
    })),
  });
  for (const prompt of [review, projectReview, repair]) assert.ok(prompt.length <= MAX_EVOLUTION_PROMPT_CHARS);
  assert.match(review, /blockingIssues/);
  assert.match(projectReview, /"id":"review-important"/);
  assert.match(projectReview, /"mistakeClass":"case-0"/);
  assert.match(repair, /字段仅限 principleChanges、skillUpdates、changelogBullets/);
  // Only context is budgeted; the editable part is sent intact and summaries are not sent at all.
  const editableLine = repair.split("\n").indexOf("## Editable proposal") + 1;
  assert.deepEqual(JSON.parse(repair.split("\n")[editableLine]!), { principleChanges: change.principleChanges, skillUpdates: [] });
  for (const key of ["Lint issues", "Editable proposal", "Current manifest"]) {
    const line = repair.split("\n").findIndex((item) => item === "## " + key);
    assert.ok(line >= 0);
    assert.doesNotThrow(() => JSON.parse(repair.split("\n")[line + 1]!));
  }
});

test("denylist literal semantics are shared and both linters flag the expanded credential forms", async (t) => {
  const f = fixture(t);
  const denylist = ["fixture.word", "/repeated-token/gi"];
  const control = "fixtureXword";
  const literal = "fixture.word";
  assert.equal(redactText(control, { homeDir: f.paths.homeDir, denylistPatterns: denylist }), control);
  assert.equal(redactText(literal, { homeDir: f.paths.homeDir, denylistPatterns: denylist }), "<REDACTED:CUSTOM>");
  const compiled = compileDenylistPattern(denylist[1]!);
  assert.equal(matchesDenylistPattern("repeated-token", compiled), true);
  assert.equal(matchesDenylistPattern("repeated-token", compiled), true);
  const projectPack = path.join(f.root, "fixture-pack");
  const projectManifest = createInitialProjectManifest({ id: "fixture-project", name: "Fixture" });
  writeJsonAtomic(path.join(projectPack, "manifest.json"), projectManifest);
  const projectCore = renderProjectCharterMarkdown("Fixture", projectManifest.packVersion, []);
  const checkLint = (input: string) => {
    writeFileAtomic(path.join(f.packDir, "CORE.md"), "# Fixture charter\n\n" + input);
    writeFileAtomic(path.join(projectPack, "CORE.md"), projectCore + "\n" + input);
    const opts = { extraDenylist: denylist };
    return [lintPack(f.packDir, opts), lintProjectPack(projectPack, opts)];
  };
  assert.ok(checkLint(control).every((result) => !result.issues.some((issue) => issue.code === "LEAK_CUSTOM_DENYLIST")));
  assert.ok(checkLint(literal).every((result) => result.issues.some((issue) => issue.code === "LEAK_CUSTOM_DENYLIST")));
  for (const [value, code] of [
    ["ghs_" + "A".repeat(16), "LEAK_GH_TOKEN"],
    ["ghr_" + "A".repeat(16), "LEAK_GH_TOKEN"],
    ["xoxb-" + "1".repeat(12), "LEAK_SLACK_TOKEN"],
    ["Bearer " + "A".repeat(13) + "~+=", "LEAK_BEARER"],
  ] as const) {
    assert.ok(checkLint(value).every((result) => result.issues.some((issue) => issue.code === code)), code);
  }

  f.config.redaction.globalDenylistPatterns = denylist;
  writeFileAtomic(path.join(f.packDir, "CORE.md"), "# Fixture charter\n");
  const transcriptFile = path.join(f.paths.claudeProjectsDir, "fixture", "audit-session.jsonl");
  const turns = [
    { role: "user", content: "Check the current status" },
    { role: "assistant", content: "Checked the wrong result" },
    { role: "user", content: "Wrong, " + control + " and " + literal },
  ];
  for (const [i, message] of turns.entries()) appendJsonl(transcriptFile, {
    type: message.role, sessionId: "audit-session", timestamp: new Date(Date.parse(TIME) + i * 1_000).toISOString(), message,
  });
  const audit = await runPipelineAudit(f.config, f.paths, { date: DATE });
  assert.equal(audit.summary.globalIncidents, 1);
  assert.equal(audit.summary.prompts, 4);
  assert.ok(!audit.violations.some((item) => item.check === "redaction-hygiene"), JSON.stringify(audit.violations));
});
