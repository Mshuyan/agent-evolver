import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acceptLintRepair, buildLintRepairPrompt, LintRepairPromptError, MAX_EVOLUTION_PROMPT_CHARS,
  parseEvolutionProposal, parseLintRepairPatch, selectLintRepairTargets,
} from "../dist/evolve/prompts.js";
import { lintRepairFailureNote } from "../dist/evolve/runners.js";
import type { EvolutionProposal, LintIssue, PackManifest, ProposedPrincipleChange } from "../src/types.js";

const CLASS = "unchecked-result";
const createStarterManifest = (): PackManifest => ({
  schemaVersion: 1, packVersion: "1.0.4", updatedAt: "2026-12-05T00:00:00.000Z",
  coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
  principles: [], skills: [], changelogSummary: "Fixture release",
});
const SKILLS = ["methodology-a", "methodology-b", "methodology-c", "methodology-d"];

function card(actionText = "核对当前输出"): ProposedPrincipleChange {
  return { id: "P-COLL-01", action: "update", title: "独立检验策略", domain: "collaboration", targetMistakeClass: CLASS,
    playbook: "methodology-a", trigger: "面对多步交付时", actionText, antiPattern: "盲从低效方案", selfCheck: "是否已自查？" };
}

/** Mirrors the failed weekly run: four large skill rewrites plus valid hardening evidence. */
function weeklyProposal(): EvolutionProposal {
  return {
    analysisSummary: "Weekly consolidation",
    l0ToL3Findings: [{ mistakeClass: CLASS, l0Symptom: "symptom", l1ActionError: "action", l2ProcessGap: "gap",
      l3CognitiveRootCause: "root", severity: "high", evidenceIncidentIds: ["incident-1"], recommendedAction: "tune_existing" }],
    selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "" },
    bumpLevel: "minor",
    changelogBullets: ["Consolidate collaboration guidance"],
    principleChanges: [card("长".repeat(151))],
    skillUpdates: SKILLS.map((name) => ({ name, replaceBodyMarkdown: "# " + name + "\n\n" + "步骤说明。".repeat(800) })),
    hardenSuggestions: [{ title: "Automate the check", targetMistakeClass: CLASS, mechanism: "lint",
      description: "Fail the gate when the check is skipped", relatedPrincipleId: "P-COLL-01" }],
  };
}

const coreIssue: LintIssue = { severity: "error", code: "PRINCIPLE_CHINESE_BUDGET_EXCEEDED", file: "CORE.md",
  message: "Principle P-COLL-01 body has 151 Chinese characters, exceeding per-principle hard limit 140" };

function section(prompt: string, heading: string): unknown {
  const lines = prompt.split("\n");
  const index = lines.indexOf("## " + heading);
  assert.ok(index >= 0, heading);
  return JSON.parse(lines[index + 1]!);
}

test("lint repair sends only the failing parts verbatim and keeps everything else from the original", () => {
  const original = weeklyProposal();
  assert.ok(JSON.stringify(original).length > 16_000, "fixture must exceed the old clipping budget");
  const prompt = buildLintRepairPrompt({ mode: "weekly", date: "2026-12-06", originalProposal: original,
    lintIssues: [coreIssue], coreMarkdown: "# Core\n", manifest: createStarterManifest() });
  assert.ok(prompt.length <= MAX_EVOLUTION_PROMPT_CHARS);
  assert.deepEqual(section(prompt, "Editable proposal"), { principleChanges: original.principleChanges, skillUpdates: [] });
  assert.deepEqual(section(prompt, "Unchanged skill updates (kept as-is, do not return)"), SKILLS);
  assert.doesNotMatch(prompt, /hardenSuggestions|l0ToL3Findings|步骤说明/);

  // The model answered the old contract with a whole proposal and an invalid
  // hardening entry. Those fields are outside the repair contract now.
  const output = JSON.stringify({ ...original, principleChanges: [card("核对当前输出并保留证据")],
    hardenSuggestions: [{ title: "x", targetMistakeClass: CLASS, rationale: "missing mechanism" }] });
  assert.throws(() => parseEvolutionProposal(output), /Invalid proposal hardenSuggestions/);
  const merged = acceptLintRepair(original, parseLintRepairPatch(output), selectLintRepairTargets(original, [coreIssue]));
  assert.equal(merged.principleChanges[0]?.actionText, "核对当前输出并保留证据");
  assert.deepEqual(merged.hardenSuggestions, original.hardenSuggestions);
  assert.deepEqual(merged.l0ToL3Findings, original.l0ToL3Findings);
  assert.deepEqual(merged.skillUpdates, original.skillUpdates);
  assert.equal(merged.bumpLevel, "minor");
});

test("skill and changelog issues select only their own targets; unmapped files make everything editable", () => {
  const original = weeklyProposal();
  const skillIssue: LintIssue = { severity: "error", code: "LEAKAGE", file: "skills/methodology-c/SKILL.md", message: "leak" };
  const windowsIssue: LintIssue = { ...skillIssue, file: "skills\\methodology-b\\SKILL.md" };
  const warning: LintIssue = { ...skillIssue, severity: "warning", file: "skills/methodology-d/SKILL.md" };
  assert.deepEqual(selectLintRepairTargets(original, [coreIssue, skillIssue, windowsIssue, warning]),
    { skillNames: ["methodology-b", "methodology-c"], changelog: false });
  assert.deepEqual(selectLintRepairTargets(original, [{ ...skillIssue, file: "CHANGELOG.md" }]), { skillNames: [], changelog: true });
  assert.deepEqual(selectLintRepairTargets(original, [{ ...skillIssue, file: "skills/unknown/SKILL.md" }]),
    { skillNames: SKILLS, changelog: true });

  const repairedC = { name: "methodology-c", replaceBodyMarkdown: "# Fixed" };
  const merged = acceptLintRepair(original, { skillUpdates: [repairedC] });
  assert.deepEqual(merged.skillUpdates.map((item) => item.name), SKILLS);
  assert.deepEqual(merged.skillUpdates[2], repairedC);
  assert.deepEqual(merged.principleChanges, original.principleChanges);
  // Echoed parts that were not offered (skill d, changelog) keep their original text.
  const targets = selectLintRepairTargets(original, [skillIssue]);
  const echoed = acceptLintRepair(original, { skillUpdates: [repairedC, { name: "methodology-d", replaceBodyMarkdown: "# Clipped…" }],
    changelogBullets: ["Rewritten"] }, targets);
  assert.deepEqual(echoed.skillUpdates[2], repairedC);
  assert.deepEqual(echoed.skillUpdates[3], original.skillUpdates[3]);
  assert.deepEqual(echoed.changelogBullets, original.changelogBullets);
  assert.throws(() => acceptLintRepair(original, { skillUpdates: [{ name: "methodology-z" }] }), /skill update scope/);
  assert.throws(() => acceptLintRepair(original, { skillUpdates: [repairedC, repairedC] }), /skill update scope/);
  assert.throws(() => acceptLintRepair(original, { principleChanges: [card(), { ...card(), id: "P-COLL-02" }] }),
    /operation scope or principle order/);
  assert.throws(() => parseLintRepairPatch('{"analysisSummary":"only"}'), /missing a recognized proposal field/);
  assert.throws(() => parseLintRepairPatch('{"principleChanges":[{"id":"P-COLL-01"}]}'), /Invalid proposal principleChanges/);
});

test("an oversized editable payload fails before invocation instead of being clipped", () => {
  const original = weeklyProposal();
  original.skillUpdates = original.skillUpdates.map((item) => ({ ...item, replaceBodyMarkdown: "步骤说明。".repeat(1_500) }));
  const allSkills: LintIssue = { severity: "error", code: "X", file: "skills/unknown/SKILL.md", message: "x" };
  assert.throws(() => buildLintRepairPrompt({ mode: "weekly", date: "2026-12-06", originalProposal: original,
    lintIssues: [allSkills], coreMarkdown: "", manifest: createStarterManifest() }), LintRepairPromptError);
});

test("lint repair failure notes keep a safe reason and never echo runner output", () => {
  const after = "PRINCIPLE_CHINESE_BUDGET_EXCEEDED";
  assert.match(lintRepairFailureNote(new Error("Invalid proposal hardenSuggestions"), after),
    /after: PRINCIPLE_CHINESE_BUDGET_EXCEEDED \(reason: Invalid proposal hardenSuggestions\)$/);
  let syntax: unknown;
  try { JSON.parse("secret-model-text"); } catch (error) { syntax = error; }
  const note = lintRepairFailureNote(syntax, after);
  assert.match(note, /reason: runner output was not valid JSON/);
  assert.doesNotMatch(note, /secret-model-text/);
  assert.match(lintRepairFailureNote(new Error("spawn failed: secret-model-text"), after), /reason: runner invocation failed\)$/);
  assert.throws(() => lintRepairFailureNote(new Error("spawn failed"), after, true), /spawn failed/);
  const budget = new LintRepairPromptError("Lint repair editable proposal exceeds the prompt budget");
  assert.match(lintRepairFailureNote(budget, after, true), /reason: Lint repair editable proposal exceeds the prompt budget/);
});
