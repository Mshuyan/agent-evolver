import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { collectSessionsAndIncidents } from "../dist/collect/collector.js";
import { detectFrictionSignals } from "../dist/collect/detectors.js";
import { enableProject } from "../dist/commands/project.js";
import { createDefaultConfig, saveConfig } from "../dist/config.js";
import { loadCandidates, saveCandidates, updateCandidatesFromRun } from "../dist/evolve/candidates.js";
import { evaluateVersionEfficacy } from "../dist/evolve/eval.js";
import { runEvolve } from "../dist/evolve/evolver.js";
import { collectCrossProjectSignals, evaluateProjectEfficacy, runProjectEvolve } from "../dist/evolve/project-evolver.js";
import { invokeRunner } from "../dist/evolve/runners.js";
import { applySkillUpdate, readManifest } from "../dist/pack/manifest.js";
import { lintPack } from "../dist/pack/lint.js";
import { resolvePaths, resolveProjectPrivatePaths } from "../dist/paths.js";
import type {
  EvolutionProposal, NormalizedSession, NormalizedTurn, PackManifest, ProposedPrincipleChange,
  RedactedIncident, RunnerSpec,
} from "../dist/types.js";
import { appendJsonl, writeJsonAtomic } from "../dist/utils/fs.js";
import { gitCommitAll, gitInit, gitTag, runGit } from "../dist/utils/git.js";
import { formatDateInTimezone } from "../dist/utils/time.js";

const SKILL = "methodology-verification";
const SKILL_PATH = "skills/" + SKILL + "/SKILL.md";
const CLASS = "verification-uses-wrong-output";
const DATE = formatDateInTimezone(new Date(), "UTC");
const WHEN = DATE + "T00:00:01.000Z";
const baselineCard: ProposedPrincipleChange = {
  id: "P-VERF-01", action: "add", title: "核验结果", domain: "verification",
  targetMistakeClass: "missing-real-check", playbook: SKILL,
  trigger: "准备报告结果", actionText: "核验实际结果", antiPattern: "猜测结果", selfCheck: "是否有验证记录？",
};
const newCard: ProposedPrincipleChange = {
  ...baselineCard, id: "P-VERF-02", title: "核对证据归属", targetMistakeClass: CLASS,
};

function fixture(t: TestContext, seed = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-v050-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: root, evolverHome: path.join(root, "evolver") });
  const config = createDefaultConfig(paths);
  config.runner = { primary: { adapter: "mock", model: "fixture", timeoutSeconds: 5 }, fallback: null, reviewer: null };
  config.schedule.timezone = "UTC";
  config.publish = { mode: "auto", autoGitCommitTag: false, autoGitPush: false };
  config.pack.remoteUrl = null;
  config.targets.enabled = ["claude"];
  config.targets.syncHooks = false;
  config.sources.enabled = [];
  config.paseo.enabled = "off";
  const pack = paths.defaultPackRepo;
  const write = (file: string, data: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  if (seed) {
    const manifest: PackManifest = {
      schemaVersion: 1, packVersion: "1.0.0", updatedAt: WHEN,
      coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
      principles: [{
        id: baselineCard.id, title: baselineCard.title, domain: baselineCard.domain,
        targetMistakeClass: baselineCard.targetMistakeClass, playbook: SKILL, status: "probation",
        introducedIn: "1.0.0", lastTouchedIn: "1.0.0",
      }],
      skills: [{ name: SKILL, path: SKILL_PATH, description: "Verify the final outcome." }],
      changelogSummary: "Initial fixture",
    };
    writeJsonAtomic(path.join(pack, "manifest.json"), manifest);
    write(path.join(pack, "CORE.md"), [
      "# 工程智能体通用方法论宪章 (" + String.fromCharCode(96) + "CORE.md" + String.fromCharCode(96) + " v1.0.0)",
      "", "## 核心认知原则", "", "### P-VERF-01 核验结果",
      "- **触发**：准备报告结果", "- **动作**：核验实际结果",
      "- **反模式**：猜测结果", "- **自检**：是否有验证记录？", "",
    ].join("\n"));
    write(path.join(pack, SKILL_PATH), "---\nname: " + SKILL +
      "\ndescription: Verify the final outcome.\n---\n\n# Verification\n\n## Checks\n\nOld check.\n");
    write(path.join(pack, "CHANGELOG.md"), "# Changelog\n\n## [1.0.0] - " + DATE + "\n\n- Initial fixture\n");
    assert.equal(lintPack(pack).ok, true, JSON.stringify(lintPack(pack).issues));
  }
  saveConfig(paths, config);
  const cli = (...args: string[]) => spawnSync(process.execPath, ["dist/cli.js", ...args], {
    encoding: "utf8", env: { ...process.env, AGENT_EVOLVER_TEST_HOME: root, AGENT_EVOLVER_HOME: paths.evolverHome },
  });
  return { root, paths, config, pack, write, cli };
}

function cliJson(result: ReturnType<ReturnType<typeof fixture>["cli"]>) {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

function proposal(changes: Partial<EvolutionProposal> = {}): EvolutionProposal {
  return {
    analysisSummary: "Evidence review", l0ToL3Findings: [], bumpLevel: "minor",
    selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "Checked" },
    changelogBullets: ["Improve evidence checks"], principleChanges: [newCard], skillUpdates: [], ...changes,
  };
}

function finding(ids?: string[], severity: "normal" | "high" = "normal"): EvolutionProposal["l0ToL3Findings"][number] {
  return {
    mistakeClass: CLASS, l0Symptom: "Output belonged to a different run", l1ActionError: "Wrong lookup",
    l2ProcessGap: "Missing identity check", l3CognitiveRootCause: "Assumed identical context", severity,
    recommendedAction: "promote_principle", ...(ids !== undefined ? { evidenceIncidentIds: ids } : {}),
  };
}

function incident(id: string, sessions: string[], overrides: Partial<RedactedIncident> = {}): RedactedIncident {
  return {
    id, sessionIds: sessions, signalType: "USER_CORRECTION", severity: "normal", arcId: "arc-" + id,
    date: DATE, createdAt: WHEN, occurredAt: WHEN, sources: ["claude"], effectiveVersion: "1.0.0",
    summary: "Evidence attribution failed", contextExcerpt: "The completion referred to a different run.",
    ...overrides,
  };
}

function seedIncidents(f: ReturnType<typeof fixture>, incidents: RedactedIncident[]) {
  for (const record of incidents) appendJsonl(path.join(f.paths.incidentsDir, DATE + ".jsonl"), record);
}

function evolve(f: ReturnType<typeof fixture>, handler: (prompt: string) => EvolutionProposal | string) {
  return runEvolve(f.config, f.paths, {
    mode: "daily", date: DATE, force: true, skipCollect: true,
    mockHandler: (prompt) => {
      const output = handler(prompt);
      return typeof output === "string" ? output : JSON.stringify(output);
    },
  });
}

test("v0.5 forwards effort to each supported adapter and omits defaults and DSH", async (t) => {
  const { paths } = fixture(t, false);
  const specs = [
    ["claude-cli", "claude", ["-p", "fixture", "--output-format", "text", "--no-session-persistence", "--tools", "", "--disable-slash-commands", "--effort", "high"],
      ["-p", "--output-format", "text", "--no-session-persistence", "--tools", "", "--disable-slash-commands", "--effort", "high"]],
    ["antigravity-cli", "agy", ["-p", "fixture", "--output-format", "text", "--disable-slash-commands", "--effort", "high"], undefined],
    ["opencode-cli", "opencode", ["run", "--variant", "high", "fixture"], ["run", "--variant", "high"]],
    ["codex-cli", "codex", ["exec", "-c", 'model_reasoning_effort="high"', "fixture"], ["exec", "-c", 'model_reasoning_effort="high"', "-"]],
    ["dsh-cli", "dsh", ["headless", "fixture"], ["headless", "-"]],
  ] as const;
  for (const [adapter, expectedCommand, expectedArgs, expectedStdinArgs] of specs) {
    let calls = 0;
    assert.equal(await invokeRunner({ adapter, model: "default", timeoutSeconds: 5, effort: "high" }, "fixture", {
      paths,
      execCli(command, args, opts) {
        calls++;
        assert.equal(command, expectedCommand);
        const codexArgs = (expected: readonly string[] | undefined) => adapter === "codex-cli"
          ? ["exec", "--cd", opts?.cwd, "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", ...expected!.slice(1)]
          : expected;
        assert.deepEqual(args, codexArgs(expectedArgs));
        assert.deepEqual(opts?.windowsPrompt?.stdinArgs, codexArgs(expectedStdinArgs));
        return "captured";
      },
    }), "captured");
    assert.equal(calls, 1);
  }
  for (const effort of ["", "auto", " DEFAULT "]) {
    for (const [adapter] of specs) {
      await invokeRunner({ adapter, model: "default", timeoutSeconds: 5, effort }, "fixture", {
        paths,
        execCli(_cmd, args) {
          assert.ok(!args.some((arg) => /^(--effort|--variant|-c|model_reasoning_effort=)/.test(arg)));
          return "captured";
        },
      });
    }
  }
  const apiKeyEnv = "EVOLVER_FIXTURE_API_KEY";
  const previous = process.env[apiKeyEnv];
  process.env[apiKeyEnv] = "fixture-key";
  t.after(() => { if (previous === undefined) delete process.env[apiKeyEnv]; else process.env[apiKeyEnv] = previous; });
  const payloads: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, opts: RequestInit) => {
    payloads.push(JSON.parse(String(opts.body)));
    return new Response(JSON.stringify({ choices: [{ message: { content: "captured" } }] }));
  });
  const apiSpec: RunnerSpec = { adapter: "openai-compatible", baseUrl: "https://example.test/v1", model: "fixture", timeoutSeconds: 5, apiKeyEnv };
  assert.equal(await invokeRunner({ ...apiSpec, effort: "minimal" }, "fixture"), "captured");
  await invokeRunner({ ...apiSpec, effort: "auto" }, "fixture");
  assert.equal(payloads[0]?.reasoning_effort, "minimal");
  assert.ok(!Object.hasOwn(payloads[1]!, "reasoning_effort"));
});

test("v0.5 config --patch accepts adapter-specific effort and removes it for null or blank", (t) => {
  const f = fixture(t, false);
  for (const effort of ["off", "minimal", "variant-x", "max", null, ""]) {
    cliJson(f.cli("config", "--patch", JSON.stringify({ runner: { primary: { effort } }, projects: { crossProjectPromoteMinProjects: 1 } })));
    const saved = JSON.parse(fs.readFileSync(f.paths.configFile, "utf8"));
    assert.equal(saved.projects.crossProjectPromoteMinProjects, 1);
    if (effort) assert.equal(saved.runner.primary.effort, effort);
    else assert.ok(!Object.hasOwn(saved.runner.primary, "effort"));
  }
  const invalid = f.cli("config", "--patch", '{"runner":{"primary":{"effort":42}}}');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /runner\.primary\.effort/);
});

test("v0.5 samples substantive clean sessions and enriches real correction evidence", () => {
  const turn = (index: number, role: NormalizedTurn["role"], text: string, toolCalls: NormalizedTurn["toolCalls"] = []): NormalizedTurn =>
    ({ index, role, text, toolCalls, timestamp: WHEN });
  const turns = [
    turn(0, "user", "整理验证记录"),
    turn(1, "assistant", "先检查已有记录", [{ name: "exec", command: "inspect evidence", isError: true, outputPreview: "fixture failure" }]),
    turn(2, "user", "要不要加回滚功能？"),
    turn(3, "assistant", "可以先列出几个选择", [{ name: "exec", command: "list options", isError: false }]),
    turn(4, "user", "如何设计回滚方案？撤回入口要放哪里？"),
    turn(5, "assistant", "可以讨论交互方案"),
  ];
  const session: NormalizedSession = {
    sessionId: "sample", source: "claude", cwd: "/mnt/host-x/work", startedAt: WHEN, endedAt: WHEN,
    effectiveVersion: null, turns, touchedFiles: [], referencedSessionIds: [], frictionSignals: [],
  };
  assert.deepEqual(detectFrictionSignals({ ...session, turns: turns.slice(0, 4) }), []);
  const [sample, ...rest] = detectFrictionSignals(session);
  assert.deepEqual(rest, []);
  assert.equal(sample?.type, "SESSION_REVIEW_SAMPLE");
  assert.equal(sample?.severity, "normal");
  assert.match(sample!.evidenceExcerpt, /整理验证记录[\s\S]*fixture failure[\s\S]*要不要加回滚功能[\s\S]*撤回入口/);
  assert.deepEqual(detectFrictionSignals({ ...session, turns: turns.map((item) => ({ ...item, toolCalls: [] })) }), []);
  const correction = detectFrictionSignals({ ...session, turns: [...turns, turn(6, "user", "请撤回你刚才的修改")] });
  assert.equal(correction.length, 1);
  assert.equal(correction[0]?.type, "USER_CORRECTION");
  assert.match(correction[0]!.evidenceExcerpt, /^User correction: 请撤回你刚才的修改[\s\S]*Prior assistant: 可以讨论交互方案[\s\S]*fixture failure[\s\S]*Initial goal: 整理验证记录/);
});

test("v0.5 stitched clean sessions each retain their own redacted sample incident", async (t) => {
  const f = fixture(t);
  f.config.sources.enabled = ["claude"];
  f.config.sources.arcStitching.enabled = true;
  const cwd = "/mnt/host-x/work";
  for (const sessionId of ["sample-a", "sample-b"]) {
    const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [
      { role: "user", content: "Review coverage and verify results for the workspace." },
      { role: "assistant", content: [{ type: "tool_use", id: "edit", name: "edit_file", input: { file_path: cwd + "/module.ts" } }] },
      { role: "user", content: "Should we add a rollback example?" },
      { role: "assistant", content: "We can consider an example." },
      { role: "user", content: "What inputs should that example cover?" },
      { role: "assistant", content: "Use small boundary inputs." },
    ];
    f.write(path.join(f.paths.claudeDir, "projects", "workspace-fixture", sessionId + ".jsonl"), messages.map((message) =>
      JSON.stringify({ type: message.role, sessionId, cwd, timestamp: WHEN, message })).join("\n") + "\n");
  }
  const result = await collectSessionsAndIncidents(f.config, f.paths, { since: WHEN, dryRun: true });
  assert.equal(result.arcsStitched, 1);
  const samples = result.incidents.filter((record) => record.signalType === "SESSION_REVIEW_SAMPLE");
  assert.deepEqual(samples.map((record) => record.sessionIds).sort(), [["sample-a"], ["sample-b"]]);
  assert.equal(new Set(samples.map((record) => record.id)).size, 2);
  for (const sample of samples) assert.doesNotMatch(sample.contextExcerpt, /\/mnt\/host-x/);
});

test("v0.5 review samples never count as global or project friction", (t) => {
  const f = fixture(t);
  const samples = [incident("s", ["one", "two"], {
    signalType: "SESSION_REVIEW_SAMPLE", severity: "high",
    suspectedOverridePrincipleId: baselineCard.id, inferredMistakeClass: baselineCard.targetMistakeClass,
  })];
  seedIncidents(f, samples);
  const card = evaluateVersionEfficacy({ config: f.config, paths: f.paths, packDir: f.pack, date: DATE, dryRun: true });
  assert.equal(card.totalIncidents, 0);
  assert.deepEqual(card.positiveEfficacy.mistakeClassCounts, {});
  assert.equal(card.negativeSideEffects.userCorrectionCount, 0);
  assert.deepEqual(card.negativeSideEffects.overrideFrictionByPrinciple, {});
  assert.equal(card.rollbackDecision.shouldRollback, false);
  const dir = path.join(f.root, "project-x");
  fs.mkdirSync(dir);
  const { project, config } = enableProject(f.config, f.paths, { dir, publishMode: "review" });
  appendJsonl(path.join(resolveProjectPrivatePaths(f.paths, project.id).incidentsDir, DATE + ".jsonl"), samples[0]);
  const projectCard = evaluateProjectEfficacy({ config, paths: f.paths, project, date: DATE, dryRun: true });
  assert.deepEqual(projectCard.positiveEfficacy.mistakeClassCounts, {});
  assert.equal(projectCard.negativeSideEffects.userCorrectionCount, 0);
  assert.deepEqual(projectCard.negativeSideEffects.overrideFrictionByPrinciple, {});
  assert.equal(projectCard.rollbackDecision.shouldRollback, false);
  seedIncidents(f, [incident("manual", ["third"], { signalType: "MANUAL_RECORD", inferredMistakeClass: CLASS })]);
  const manual = evaluateVersionEfficacy({ config: f.config, paths: f.paths, packDir: f.pack, date: DATE, dryRun: true });
  assert.equal(manual.positiveEfficacy.mistakeClassCounts[CLASS], 1);
});

test("v0.5 candidate IDs are exact and are not replaced by heuristic evidence when supplied", (t) => {
  const { paths } = fixture(t, false);
  const sample = incident("sample", ["sample-session"], { signalType: "SESSION_REVIEW_SAMPLE" });
  assert.deepEqual(updateCandidatesFromRun(paths.candidatesFile, [sample]), []);
  assert.deepEqual(updateCandidatesFromRun(paths.candidatesFile, [sample], [{ ...finding(["sample"]), recommendedAction: "no_change" }]), []);
  const evidence = [incident("one", ["s1"]), incident("two", ["s2"], { inferredMistakeClass: CLASS }), sample];
  const [exact] = updateCandidatesFromRun(paths.candidatesFile, evidence, [finding(["one", "one", "missing"])]);
  assert.deepEqual(exact?.sessionIds, ["s1"]);
  assert.equal(exact?.status, "observing");
  const [unknown] = updateCandidatesFromRun(paths.candidatesFile, evidence, [finding(["missing"])]);
  assert.deepEqual(unknown?.sessionIds, ["s1"]);
  const [heuristic] = updateCandidatesFromRun(paths.candidatesFile, evidence, [finding()]);
  assert.deepEqual(heuristic?.sessionIds, ["s1", "s2"]);
  assert.equal(heuristic?.status, "ready");
});

test("v0.5 normal one-session addition is stripped before staging even when it cites a real sample", async (t) => {
  const f = fixture(t);
  seedIncidents(f, [incident("sample-x", ["same"], { signalType: "SESSION_REVIEW_SAMPLE" })]);
  const before = fs.readFileSync(path.join(f.pack, "CORE.md"), "utf8");
  let invocations = 0;
  const result = await evolve(f, (prompt) => {
    invocations++;
    assert.match(prompt, /"id":\s*"sample-x"/);
    assert.match(prompt, /evidenceIncidentIds/);
    return proposal({ l0ToL3Findings: [finding(["sample-x"])], principleChanges: [{ ...newCard, actionText: "长".repeat(200) }] });
  });
  assert.equal(invocations, 1, "no staging or lint repair on a fully stripped proposal");
  assert.equal(result.action, "no_change");
  assert.deepEqual(result.proposal?.principleChanges, []);
  assert.equal(result.proposal?.bumpLevel, "none");
  assert.match(result.gatedDowngrades?.[0]?.reason ?? "", /1 independent session/);
  assert.match(fs.readFileSync(result.retroPath, "utf8"), /Principle changes blocked by the evidence or scorecard gate/);
  assert.equal(loadCandidates(f.paths.candidatesFile)[0]?.status, "observing");
  assert.equal(readManifest(f.pack).packVersion, "1.0.0");
  assert.equal(fs.readFileSync(path.join(f.pack, "CORE.md"), "utf8"), before);
});

test("v0.5 promotion accepts two actual sessions or one high incident or linked finding", async (t) => {
  for (const kind of ["normal", "incident-high", "finding-high", "cross-project"] as const) {
    await t.test(kind, async (st) => {
      const f = fixture(st);
      const records = [incident("one", ["s1"], {
        ...(kind === "incident-high" ? { severity: "high", inferredMistakeClass: CLASS } : {}),
      })];
      if (kind === "normal") records.push(incident("two", ["s2"]));
      seedIncidents(f, records);
      const output = proposal({ l0ToL3Findings: kind === "incident-high" ? [] : [
        finding(records.map((item) => item.id), kind === "finding-high" ? "high" : "normal"),
      ] });
      const result = kind !== "cross-project" ? await evolve(f, () => output) :
        await runEvolve(f.config, f.paths, {
          mode: "weekly", date: DATE, skipCollect: true, mockHandler: () => JSON.stringify(output),
          crossProjectSignals: [{
            targetMistakeClass: CLASS, domain: "verification", principleTitles: [], summary: "Explicit insight",
            projectIds: ["project-x"], explicitElevation: true, sessionIds: ["s1", "s2"],
          }],
        });
      assert.equal(result.action, "published", JSON.stringify(result.lint));
      assert.ok(!result.gatedDowngrades?.length);
      assert.ok(readManifest(f.pack).principles.some((item) => item.id === newCard.id));
    });
  }
});

test("v0.5 a skill edit survives a gated addition and appends no unapproved card", async (t) => {
  const f = fixture(t);
  saveCandidates(f.paths.candidatesFile, [{
    mistakeClass: CLASS, severity: "normal", sessionIds: ["s1"], occurrences: 1, status: "observing",
    firstSeen: WHEN, lastSeen: WHEN, proposedDomain: "verification", summary: "Fixture",
  }]);
  const result = await evolve(f, () => proposal({ bumpLevel: "patch", skillUpdates: [{
    name: SKILL, appendSectionMarkdown: "## Checks\n\nNew check.",
  }] }));
  assert.equal(result.action, "published");
  assert.equal(result.gatedDowngrades?.length, 1);
  assert.equal(readManifest(f.pack).principles.length, 1);
  assert.match(fs.readFileSync(path.join(f.pack, SKILL_PATH), "utf8"), /New check/);
});

test("v0.5 repairs lint once in a fresh global stage and rejects invalid or still failing repair", async (t) => {
  for (const repair of ["fixed", "still failing", "invalid JSON", "scope expansion"] as const) {
    await t.test(repair, async (st) => {
      const f = fixture(st);
      seedIncidents(f, [incident("one", ["s1"], { severity: "high", inferredMistakeClass: CLASS })]);
      const bad = proposal({ principleChanges: [{ ...newCard, actionText: "长".repeat(180) }] });
      let calls = 0;
      const result = await evolve(f, (prompt) => {
        calls++;
        if (calls === 1) return bad;
        assert.match(prompt, /^# Lint repair/);
        assert.match(prompt, /(?:140|too long)/i);
        return repair === "fixed" ? proposal() : repair === "still failing" ? bad :
          repair === "invalid JSON" ? "not-json" : proposal({ principleChanges: [newCard, { ...newCard, id: "P-VERF-03" }] });
      });
      assert.equal(calls, 2);
      assert.equal(result.action, repair === "fixed" ? "published" : "lint_rejected");
      assert.equal(readManifest(f.pack).packVersion, repair === "fixed" ? "1.1.0" : "1.0.0");
      if (repair === "fixed") {
        assert.equal((fs.readFileSync(path.join(f.pack, "CHANGELOG.md"), "utf8").match(/\[1\.1\.0\]/g) ?? []).length, 1);
        assert.match(fs.readFileSync(result.retroPath, "utf8"), /Lint repair passed/);
      }
    });
  }
});

test("v0.5 Skill replacement preserves frontmatter bytes and does not duplicate headings", (t) => {
  const f = fixture(t, false);
  const file = path.join(f.root, "SKILL.md");
  const front = "---\r\nname: example\r\n# retain this metadata comment\r\ndescription: 'Example'\r\n---\r\n";
  f.write(file, front + "\r\n# Example\r\n\r\n## Repeat\r\n\r\nold\r\n\r\n## Next\r\n\r\nstay\r\n");
  applySkillUpdate(file, { name: "example", appendSectionMarkdown: "## Repeat\n\nfirst" });
  applySkillUpdate(file, { name: "example", appendSectionMarkdown: "## Repeat\n\nsecond" });
  let text = fs.readFileSync(file, "utf8");
  assert.ok(text.startsWith(front));
  assert.equal((text.match(/^## Repeat$/gm) ?? []).length, 1);
  assert.match(text, /second[\s\S]*## Next[\s\S]*stay/);
  assert.doesNotMatch(text, /\bold\b|\bfirst\b/);
  applySkillUpdate(file, { name: "example", replaceSectionHeading: "## Repeat", sectionMarkdown: "explicit" });
  applySkillUpdate(file, { name: "example", replaceSectionHeading: "Absent", appendSectionMarkdown: "added" });
  text = fs.readFileSync(file, "utf8");
  assert.ok(text.startsWith(front));
  assert.match(text, /## Repeat\n\nexplicit[\s\S]*## Next[\s\S]*## Absent\n\nadded/);
  applySkillUpdate(file, { name: "example", replaceBodyMarkdown: " \n# Consolidated\n\nNew body.  " });
  assert.equal(fs.readFileSync(file, "utf8"), front + "# Consolidated\n\nNew body.\n");
});

test("v0.5 project lint repair and one-project qualitative elevation persist linked sessions", async (t) => {
  const f = fixture(t);
  const dir = path.join(f.root, "project-x");
  fs.mkdirSync(dir);
  const { project, config } = enableProject(f.config, f.paths, { dir, publishMode: "review" });
  const privatePaths = resolveProjectPrivatePaths(f.paths, project.id);
  appendJsonl(path.join(privatePaths.incidentsDir, DATE + ".jsonl"), incident("project-event", ["project-session"], {
    scope: "project", projectId: project.id, severity: "high",
  }));
  let calls = 0;
  const result = await runProjectEvolve(config, f.paths, project, {
    mode: "daily", date: DATE, skipCollect: true,
    mockHandler: (prompt) => {
      calls++;
      if (calls === 1) {
        assert.match(prompt, /"id":"project-event"/);
        assert.match(prompt, /完全不同的技术栈/);
      } else assert.match(prompt, /^# Lint repair/);
      return JSON.stringify(proposal({
        l0ToL3Findings: [{ ...finding(["project-event"]), elevateToGlobal: true }],
        principleChanges: [{ ...newCard, id: "PP-VERF-02", playbook: "", actionText: calls === 1 ? "长".repeat(180) : "核对证据" }],
      }));
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.action, "review_pending", JSON.stringify(result.lint));
  assert.equal(config.projects?.crossProjectPromoteMinProjects, 2);
  const [signal, ...other] = collectCrossProjectSignals(config, f.paths);
  assert.deepEqual(other, []);
  assert.equal(signal?.explicitElevation, true);
  assert.deepEqual(signal?.projectIds, [project.id]);
  assert.deepEqual(signal?.sessionIds, ["project-session"]);
});

test("v0.5 review CLI restores the reviewed Git tree, syncs, records approval, and exposes inspect state", async (t) => {
  const f = fixture(t);
  gitInit(f.pack);
  gitCommitAll(f.pack, "Fixture baseline");
  gitTag(f.pack, "v1.0.0");
  const initialHead = runGit(["rev-parse", "HEAD"], { cwd: f.pack });
  f.config.publish.mode = "review";
  saveConfig(f.paths, f.config);
  const { version } = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")) as {
    version: string;
  };
  assert.equal(f.cli("--version").stdout, version + "\n");
  assert.match(f.cli("--help").stdout, /review apply[\s\S]*inspect/);
  assert.deepEqual(cliJson(f.cli("review", "list")).pendingReviews, []);
  seedIncidents(f, [incident("one", ["s1"], { severity: "high", inferredMistakeClass: CLASS })]);
  const pending = await evolve(f, () => proposal({
    l0ToL3Findings: [finding(["one"])],
    skillUpdates: [{ name: SKILL, replaceBodyMarkdown: "# Approved playbook\n\nCapture evidence." }],
  }));
  assert.equal(pending.action, "review_pending");
  assert.ok(pending.reviewBranch);
  const listing = cliJson(f.cli("review", "list")).pendingReviews;
  assert.equal(listing[0].reviewArtifactPath, pending.reviewArtifactPath);
  assert.equal(listing[0].version, "1.1.0");
  assert.equal(readManifest(f.pack).packVersion, "1.0.0");
  const before = cliJson(f.cli("inspect"));
  assert.equal(before.version, "1.0.0");
  assert.equal(before.branch, "main");
  assert.equal(before.remoteUrl, null);
  assert.equal(before.packDir, f.pack);
  assert.match(before.coreMarkdown, /P-VERF-01/);
  assert.equal(before.manifest.packVersion, before.version);
  assert.match(before.skills[0].content, /Old check/);
  assert.match(before.changelogMarkdown, /Initial fixture/);
  assert.deepEqual(before.pendingReviews, listing);
  assert.ok(Array.isArray(before.hardenSuggestions));
  assert.equal(before.candidates[0].status, "ready");
  assert.ok(before.recentRetros.length > 0);
  assert.deepEqual(before.rollbackTags, ["v1.0.0"]);
  const branchCore = runGit(["show", pending.reviewBranch + ":CORE.md"], { cwd: f.pack });
  const applied = cliJson(f.cli("review", "apply", "--review", pending.reviewArtifactPath!));
  assert.equal(applied.appliedVersion, "1.1.0");
  assert.equal(applied.reviewBranch, pending.reviewBranch);
  assert.equal(applied.synced, true);
  assert.equal(fs.readFileSync(path.join(f.pack, "CORE.md"), "utf8").trim(), branchCore);
  assert.equal(runGit(["rev-parse", "HEAD"], { cwd: f.pack }), initialHead, "publish policy disables commit/tag");
  assert.match(fs.readFileSync(f.paths.claudeRulesFile, "utf8"), /P-VERF-02/);
  const after = cliJson(f.cli("inspect"));
  assert.equal(after.version, "1.1.0");
  assert.match(after.skills[0].content, /Approved playbook/);
  assert.deepEqual(after.pendingReviews, []);
  assert.equal(after.candidates[0].status, "promoted");
  const audit = cliJson(f.cli("logs", "--command", "review"));
  assert.equal(audit.entries[0].command, "review");
  assert.equal(audit.entries[0].action, "apply");
  assert.equal(audit.entries[0].versionAfter, "1.1.0");
  assert.notEqual(f.cli("review", "apply").status, 0);
});

test("v0.5 inspect is safe when uninitialized and branchless approval re-stages under the current lint gate", async (t) => {
  const empty = fixture(t, false);
  const uninitialized = cliJson(empty.cli("inspect"));
  assert.equal(uninitialized.version, null);
  assert.equal(uninitialized.manifest, null);
  assert.deepEqual(uninitialized.skills, []);
  assert.deepEqual(uninitialized.pendingReviews, []);

  const f = fixture(t);
  f.config.publish.mode = "review";
  saveConfig(f.paths, f.config);
  const pending = await evolve(f, () => proposal({
    bumpLevel: "patch", principleChanges: [],
    skillUpdates: [{ name: SKILL, appendSectionMarkdown: "## Checks\n\nCheck independent output." }],
  }));
  assert.equal(pending.reviewBranch, null);
  const file = path.join(f.pack, SKILL_PATH);
  const original = fs.readFileSync(file, "utf8");
  fs.appendFileSync(file, "\nAdditional local edit.\n");
  const stale = f.cli("review", "apply");
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /stale/);
  fs.writeFileSync(file, original);
  f.config.redaction.denylistPatterns = ["independent output"];
  saveConfig(f.paths, f.config);
  const rejected = f.cli("review", "apply");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /failed lint/);
  assert.equal(readManifest(f.pack).packVersion, "1.0.0");
  assert.equal(cliJson(f.cli("review", "list")).pendingReviews.length, 1);
  f.config.redaction.denylistPatterns = [];
  saveConfig(f.paths, f.config);
  assert.equal(cliJson(f.cli("review", "apply")).appliedVersion, "1.0.1");
  const receipt = JSON.parse(fs.readFileSync(pending.reviewArtifactPath!, "utf8"));
  assert.ok(receipt.appliedAt);
  assert.equal(receipt.appliedVersion, "1.0.1");
});

test("v0.5 global approval resumes sync without replaying a previously published tree", async (t) => {
  const f = fixture(t);
  f.config.publish.mode = "review";
  saveConfig(f.paths, f.config);
  const pending = await evolve(f, () => proposal({
    bumpLevel: "patch", principleChanges: [],
    skillUpdates: [{ name: SKILL, appendSectionMarkdown: "## Checks\n\nVerify expected result." }],
  }));
  fs.mkdirSync(f.paths.syncStateFile, { recursive: true });
  assert.notEqual(f.cli("review", "apply").status, 0);
  assert.equal(readManifest(f.pack).packVersion, "1.0.1");
  const during = cliJson(f.cli("review", "list")).pendingReviews[0];
  assert.equal(during.reviewArtifactPath, pending.reviewArtifactPath);
  assert.ok(during.publishedFingerprint);
  assert.equal(during.appliedAt, undefined);
  const before = fs.readFileSync(path.join(f.pack, "manifest.json"));
  fs.rmdirSync(f.paths.syncStateFile);
  assert.equal(cliJson(f.cli("review", "apply")).appliedVersion, "1.0.1");
  assert.deepEqual(fs.readFileSync(path.join(f.pack, "manifest.json")), before);
  assert.deepEqual(cliJson(f.cli("review", "list")).pendingReviews, []);
});
