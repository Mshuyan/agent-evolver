import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import zlib from "node:zlib";
import { collectClaudeSessions } from "../dist/collect/adapters/claude.js";
import { collectCodexSessions } from "../dist/collect/adapters/codex.js";
import { collectOpenCodeSessions } from "../dist/collect/adapters/opencode.js";
import {
  extractCommandFromArgs, extractFilePathsFromArgs, normalizeFilePath, unquoteJsonString,
} from "../dist/collect/adapters/shared.js";
import { collectSessionsAndIncidents } from "../dist/collect/collector.js";
import { detectFrictionSignals, isVerificationCommand } from "../dist/collect/detectors.js";
import { redactText } from "../dist/collect/redactor.js";
import { runPipelineAudit } from "../dist/commands/audit.js";
import { enableProject } from "../dist/commands/project.js";
import { createDefaultConfig } from "../dist/config.js";
import {
  gateNewPrinciples, loadCandidates, markCandidatesPromoted, mistakeClassKey,
  returnPrinciplesToIncubator, saveCandidates, updateCandidatesFromRun,
} from "../dist/evolve/candidates.js";
import { computeVersionScorecardCore, evaluateVersionEfficacy } from "../dist/evolve/eval.js";
import { runEvolve } from "../dist/evolve/evolver.js";
import { buildProjectReviewerPrompt, runProjectEvolve } from "../dist/evolve/project-evolver.js";
import {
  buildReviewerPrompt, MAX_EVOLUTION_PROMPT_CHARS, parseEvolutionProposal, parseReviewerFeedback,
} from "../dist/evolve/prompts.js";
import { runReviewerGate, runWithOptionalFallback } from "../dist/evolve/runners.js";
import { applyCoreAndManifestChanges, readManifest } from "../dist/pack/manifest.js";
import {
  applyProjectChangesToStaging, createInitialProjectManifest, renderProjectCharterMarkdown,
} from "../dist/pack/project-pack.js";
import { resolvePaths, resolveProjectPrivatePaths, resolveProjectRepoPaths } from "../dist/paths.js";
import {
  appendJsonl, ensureDir, extractManagedBlockBody, formatManagedBlock, readJson,
  readJsonl, removeManagedBlock, upsertManagedBlock, writeFileAtomic, writeJsonAtomic,
} from "../dist/utils/fs.js";
import { parseCandidatesYaml, parseSkillFrontmatter, stringifyCandidatesYaml } from "../dist/utils/yaml.js";
import { decompressMultiFrameZstd, decompressMultiFrameZstdBuffer } from "../dist/utils/zstd.js";
import type {
  CandidateItem, EvolutionProposal, PackManifest, PrincipleMeta, PrincipleVerdict,
  ProposedPrincipleChange, RedactedIncident, WatermarkStore,
} from "../src/types.js";

const DATE = "2026-11-18";
const TIME = DATE + "T20:00:00.000Z";
const CLASS = "verify-results";
const API_KEY = "sk-" + "fixturekey123456789abcdef";
const REVISION = "2.2.0";

const emptyWatermarks = (): WatermarkStore => ({ schemaVersion: 1, entries: {} });

function tempDir(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-wave11a-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function manifest(principles: PrincipleMeta[] = []): PackManifest {
  return {
    schemaVersion: 1, packVersion: REVISION, updatedAt: TIME, principles, skills: [],
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12_000 },
    changelogSummary: "Core integrity fixtures",
  };
}

function fixture(t: TestContext) {
  const root = tempDir(t);
  const paths = resolvePaths({ homeDir: path.join(root, "home"), evolverHome: path.join(root, "state") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.schedule.timezone = "UTC";
  config.paseo.enabled = "off";
  config.sources.enabled = ["claude"];
  config.sources.autoDetect = false;
  config.sources.arcStitching.enabled = true;
  config.runner = { primary: { adapter: "mock", model: "fixture", timeoutSeconds: 5 }, fallback: null, reviewer: null };
  config.publish.autoGitCommitTag = false;
  config.publish.autoGitPush = false;
  config.pack.localRepo = paths.defaultPackRepo;
  writeJsonAtomic(path.join(paths.defaultPackRepo, "manifest.json"), manifest());
  writeFileAtomic(path.join(paths.defaultPackRepo, "CORE.md"), "# Fixture methodology\n");
  writeFileAtomic(path.join(paths.defaultPackRepo, "CHANGELOG.md"), "# Changelog\n");
  return { root, paths, config, packDir: paths.defaultPackRepo };
}

function incident(id: string, overrides: Partial<RedactedIncident> = {}): RedactedIncident {
  return {
    id, date: DATE, createdAt: TIME, occurredAt: TIME, arcId: id,
    sources: ["claude"], sessionIds: [id], effectiveVersion: REVISION,
    signalType: "MANUAL_RECORD", severity: "normal", summary: "Independent result not checked",
    contextExcerpt: "Result mismatch was reported by the user", inferredMistakeClass: CLASS, ...overrides,
  };
}

function candidate(overrides: Partial<CandidateItem> = {}): CandidateItem {
  return {
    mistakeClass: "Verify_Results", severity: "high", occurrences: 2, sessionIds: ["old-a", "old-b"],
    firstSeen: "2026-11-01", lastSeen: "2026-11-16", status: "promoted",
    proposedDomain: "verification", summary: "Double-check results", l3RootCause: "Unchecked assumption",
    ...overrides,
  };
}

function change(id = "P-VERF-01", action: ProposedPrincipleChange["action"] = "add"): ProposedPrincipleChange {
  return {
    id, action, title: "核验当前结果", targetMistakeClass: CLASS, domain: "verification", playbook: "",
    trigger: "报告成功之前", actionText: "核对当前操作结果", antiPattern: "沿用旧记录",
    selfCheck: "是否读取了本次结果？",
  };
}

function proposal(principleChanges: ProposedPrincipleChange[] = []): EvolutionProposal {
  return {
    analysisSummary: "Core integrity review", l0ToL3Findings: [], changelogBullets: ["Validate result"],
    selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "" },
    bumpLevel: "patch", principleChanges, skillUpdates: [],
  };
}

function principle(id = "P-VERF-01", introducedIn = "1.0.0", lastTouchedIn = introducedIn): PrincipleMeta {
  return {
    id, title: "Verify results", status: "probation", domain: "verification", playbook: "",
    targetMistakeClass: CLASS, introducedIn, lastTouchedIn,
  };
}

test("managed block model preserves layout, requires standalone markers and never swallows text after an orphan", () => {
  const marker = "FIXTURE.1";
  const begin = " \t<!-- FIXTURE.1:BEGIN version=\"old\" --> \t";
  const end = "\t<!-- FIXTURE.1:END --> ";
  for (const eol of ["\n", "\r\n"]) {
    const prefix = ["\t", end, "inline <!-- FIXTURE.1:BEGIN --> prose", "<!-- FIXTUREX1:BEGIN -->", "Header", ""].join(eol);
    const nestedBody = "first\nsecond".replaceAll("\n", eol);
    const suffix = ["# User heading", "", "<!-- OTHER:BEGIN -->", "Other", "<!-- OTHER:END -->", "untouched EOF"].join(eol);
    const input = prefix + begin + eol + "  Keep this prose" + eol +
      begin + eol + nestedBody + eol + end + eol + suffix + eol + begin;
    assert.equal(extractManagedBlockBody(input, marker), nestedBody);
    const newBlock = formatManagedBlock("new", "first\nsecond", eol, marker) + eol;
    const updated = upsertManagedBlock(input, "new", "first\nsecond", marker);
    const kept = "  Keep this prose" + eol + suffix + eol;
    assert.equal(updated, prefix + newBlock + kept);
    assert.equal(upsertManagedBlock(updated, "new", "first\nsecond", marker), updated);
    assert.deepEqual(removeManagedBlock(input, marker), { content: prefix + kept, changed: true, isEmpty: false });
    assert.equal(removeManagedBlock(updated, marker).content, prefix + kept);
    assert.equal(extractManagedBlockBody(begin + eol + "user text", marker), null);
    assert.equal(removeManagedBlock(end, marker).changed, false);
    const paired = begin + eol + "old" + eol + end + eol + "# User heading";
    assert.equal(upsertManagedBlock(paired, "new", "first\nsecond", marker), newBlock + "# User heading");
  }
  const mixed = "before\n" + begin + "\r\nold\n" + end + "\r\n# User heading\n   ";
  assert.equal(removeManagedBlock(mixed, marker).content, "before\n# User heading\n   ");
  assert.ok(upsertManagedBlock(" \n\t", "new", "body", marker).startsWith(" \n\t\n"));
});

function skippable(payload: Buffer, magic: number): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(magic);
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

test("zstd reads exact raw, RLE, checksum and skippable frame boundaries and rejects truncation", () => {
  const a = zlib.zstdCompressSync(Buffer.from("A"), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
  const b = zlib.zstdCompressSync(Buffer.from("B".repeat(900)));
  const skip = skippable(Buffer.concat([a, b]), 0x184d2a5f);
  const emptySkip = skippable(Buffer.alloc(0), 0x184d2a50);
  assert.equal(decompressMultiFrameZstdBuffer(Buffer.concat([emptySkip, a, skip, b, emptySkip])), "A" + "B".repeat(900));
  assert.equal(decompressMultiFrameZstdBuffer(skip), "");
  for (const [index, frame] of [a, b].entries()) {
    for (let offset = 0; offset < frame.length; offset++) {
      const broken = Buffer.concat([frame.subarray(0, offset), frame.subarray(offset + 1)]);
      assert.throws(() => decompressMultiFrameZstdBuffer(Buffer.concat(index === 0 ? [broken, b] : [a, broken])),
        "removed byte " + offset + " from frame " + index);
    }
  }
  const raw = Buffer.from("28b52ffd200421000028b52ffd", "hex"); // Raw payload itself contains Zstd magic.
  const rle = Buffer.from("28b52ffd20084300005a", "hex"); // Eight Z's encoded in one byte.
  assert.equal(decompressMultiFrameZstdBuffer(Buffer.concat([raw, rle, a])),
    raw.subarray(9).toString("utf8") + "ZZZZZZZZA");
  assert.throws(() => decompressMultiFrameZstdBuffer(skip.subarray(0, 7)), /truncated skippable.*header/i);
  assert.throws(() => decompressMultiFrameZstdBuffer(skip.subarray(0, -1)), /truncated skippable.*payload/i);
  assert.throws(() => decompressMultiFrameZstdBuffer(a.subarray(0, -1)), /truncated.*checksum/i);
  assert.throws(() => decompressMultiFrameZstdBuffer(Buffer.concat([a, Buffer.from("junk")])), new RegExp("invalid zstd magic at offset " + a.length, "i"));
  const reserved = Buffer.from(rle);
  reserved[6] = reserved[6]! | 4;
  assert.throws(() => decompressMultiFrameZstdBuffer(reserved), /reserved zstd block type/i);
  const badSize = Buffer.from(raw);
  badSize[5] = 5;
  assert.throws(() => decompressMultiFrameZstdBuffer(badSize));
});

test("file decoder invokes zstd -dc only after pure Node rejects the stream", (t) => {
  const file = path.join(tempDir(t), "frames.zstd");
  const cli = t.mock.method(childProcess, "execFileSync", () => "external fallback");
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from("pure Node")));
  assert.equal(decompressMultiFrameZstd(file), "pure Node");
  assert.equal(cli.mock.callCount(), 0);
  fs.writeFileSync(file, Buffer.from([0x28]));
  assert.equal(decompressMultiFrameZstd(file), "external fallback");
  assert.equal(cli.mock.callCount(), 1);
  assert.deepEqual(cli.mock.calls[0]?.arguments.slice(0, 2), ["zstd", ["-dc", file]]);
});

test("YAML scalars retain quoted hashes and strip comments, with candidates in any key order", () => {
  const frontmatter = (name: string, description: string) => parseSkillFrontmatter([
    "---", "name: " + name, "description: " + description, "---", "Body",
  ].join("\r\n"));
  assert.deepEqual(frontmatter("foo # comment", "# empty"), {
    keys: ["name", "description"], fields: { name: "foo", description: "" }, body: "Body",
  });
  assert.deepEqual(frontmatter("foo#literal", '"Say \\"hello\\": # text" # comment')?.fields, {
    name: "foo#literal", description: 'Say "hello": # text',
  });
  assert.equal(frontmatter("foo", "'It''s # retained' # comment")?.fields.description, "It's # retained");
  assert.equal(frontmatter("foo", "it's plain # removed")?.fields.description, "it's plain");
  const items = parseCandidatesYaml([
    "schemaVersion: 1", "candidates:", "  - sessionIds: # nested first field",
    '      - "session: #1" # tail', "    occurrences: 12 # count", "    mistakeClass: first",
    "    summary: 'Summary # not a comment' # tail", "  - occurrences: broken # tail",
    "    status: ready", "    mistakeClass: second # tail", "    sessionIds:",
    "      - session2", "  - severity: high", "    mistakeClass: third", "    occurrences: 1.5",
  ].join("\n"));
  assert.deepEqual(items.map(({ mistakeClass, occurrences, sessionIds, summary, severity }) =>
    [mistakeClass, occurrences, sessionIds, summary, severity]), [
    ["first", 12, ["session: #1"], "Summary # not a comment", "normal"],
    ["second", 0, ["session2"], "", "normal"],
    ["third", 0, [], "", "high"],
  ]);
  assert.deepEqual(parseCandidatesYaml(stringifyCandidatesYaml(items)), items);
});

function writeClaudeSession(file: string, cwd: string, sessionId: string, offsetMs = 0) {
  const timestamp = (step: number) => new Date(Date.parse(TIME) + offsetMs + step * 1000).toISOString();
  const turns = [
    { type: "user", message: { content: "Check candidate integration and preserve the approval workflow." } },
    { type: "assistant", message: { content: "Candidate integration workflow was changed." } },
    { type: "user", message: { content: "不对，不能跳过审批，先保留原来的审批流程。" } },
  ];
  writeFileAtomic(file, turns.map((turn, i) => JSON.stringify({ ...turn, cwd, sessionId, timestamp: timestamp(i) })).join("\n"));
}

test("Claude compaction summaries are system turns, so their quoted corrections are not user corrections", (t) => {
  const root = tempDir(t);
  const file = path.join(root, "compact.jsonl");
  writeClaudeSession(file, root, "c3a1f2d4-0000-4000-8000-00000000c0de");
  const rows = fs.readFileSync(file, "utf8").split("\n").map((line) => JSON.parse(line));
  rows[2] = { ...rows[2], isCompactSummary: true };
  writeFileAtomic(file, rows.map((row) => JSON.stringify(row)).join("\n"));
  const [session] = collectClaudeSessions(root, emptyWatermarks());
  assert.equal(session?.turns[2]?.origin, "system");
  assert.equal(session?.turns[0]?.origin, undefined);
  assert.ok(!detectFrictionSignals(session!).some(({ type }) => type === "USER_CORRECTION"));
});

test("Claude tolerates JSON primitives and isolates file identities while linking each subagent to its parent", (t) => {
  const root = tempDir(t);
  const parentId = "2b075ce3-37f8-4f7b-a9c0-8042dcbbb4ad";
  writeClaudeSession(path.join(root, "parent.jsonl"), root, parentId);
  for (const stem of ["agent-a", "agent-b"]) {
    const file = path.join(root, parentId, "subagents", stem + ".jsonl");
    writeClaudeSession(file, root, parentId);
    writeFileAtomic(file, 'null\nfalse\n23\n[]\n"valid JSON string"\n' + fs.readFileSync(file, "utf8"));
  }
  const sessions = collectClaudeSessions(root, emptyWatermarks());
  assert.deepEqual(sessions.map(({ sessionId }) => sessionId).sort(), [
    parentId, "subagent:" + parentId + ":agent-a", "subagent:" + parentId + ":agent-b",
  ]);
  assert.ok(sessions.filter(({ sessionId }) => sessionId !== parentId)
    .every(({ referencedSessionIds, turns }) => turns.length === 3 && referencedSessionIds.includes(parentId)));
});

const event = (type: string, payload: Record<string, unknown>) => ({ type, payload, timestamp: TIME });

function writeCodex(file: string, messages: unknown[]) {
  writeFileAtomic(file, messages.map((item) => JSON.stringify(item)).join("\n"));
}

test("Codex retains unmatched messages and pairs both function and custom tool output with the correct call", (t) => {
  const root = tempDir(t);
  const messages = [
    event("session_meta", { id: "codex-rollout", cwd: root }),
    event("event_msg", { type: "user_message", message: "Check  this result" }),
    event("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Check this result" }] }),
    event("event_msg", { type: "agent_message", message: "Reviewing the files" }),
    event("response_item", {
      type: "custom_tool_call", call_id: "patch", name: "apply_patch",
      input: "*** Begin Patch\n*** Update File: a.ts\n*** Add File: b.ts\n*** Delete File: c.ts\n*** End Patch",
    }),
    event("response_item", { type: "function_call", call_id: "shell", name: "exec_command", arguments: '{"cmd":"npm test"}' }),
    event("response_item", { type: "custom_tool_call_output", call_id: "patch", output: "Process exited with code 3\nError: patch failed" }),
    event("response_item", { type: "function_call_output", call_id: "shell", output: "Process exited with code 0\nError: none" }),
    event("response_item", { type: "custom_tool_call", call_id: "json", name: "apply_patch", input: { patch: "*** Add File: d.ts" } }),
    event("response_item", { type: "custom_tool_call_output", call_id: "json", output: { exit_code: 9, text: "write failed" } }),
    event("event_msg", { type: "user_message", message: "Check this result" }), // Independent later repetition.
    event("event_msg", { type: "user_message", message: "Do not overwrite the source." }),
  ];
  writeCodex(path.join(root, "rollout.jsonl"), messages);
  const sessions = collectCodexSessions(root, emptyWatermarks());
  assert.equal(sessions.length, 1);
  const turns = sessions[0]!.turns;
  assert.deepEqual(turns.map(({ role, text }) => [role, text]), [
    ["user", "Check this result"], ["assistant", "Reviewing the files"],
    ["user", "Check this result"], ["user", "Do not overwrite the source."],
  ]);
  assert.deepEqual(turns[1]!.toolCalls.map(({ callId, name, command, filePaths, isError }) =>
    [callId, name, command, filePaths, isError]), [
    ["patch", "apply_patch", undefined, ["a.ts", "b.ts", "c.ts"], true],
    ["shell", "exec_command", "npm test", [], false],
    ["json", "apply_patch", undefined, ["d.ts"], true],
  ]);
  assert.match(turns[1]!.toolCalls[0]!.outputPreview!, /patch failed/);
  assert.equal(turns[1]!.toolCalls[2]!.outputPreview, "write failed");
});

test("patch extraction anchors at line starts and Codex exec custom_tool_call normalizes cleanly", (t) => {
  const root = tempDir(t);
  assert.equal(normalizeFilePath('"C:\\dir\\file.ts"'), "C:\\dir\\file.ts");
  assert.equal(unquoteJsonString('"program" "arg"'), '"program" "arg"');
  assert.equal(extractCommandFromArgs('echo "hello"', { toolName: "exec" }), 'echo "hello"');
  assert.equal(extractCommandFromArgs("*** Begin Patch", { toolName: "apply_patch" }), undefined);

  const scriptText = 'node -e "console.log(\\"*** Add File: \\"+target+\\"\\n\\");"';
  const patchCrlf = [
    "*** Begin Patch",
    "*** Update File: src/real.ts",
    '+  write("*** Add File: " + fake.ts);',
    "*** Move to: \"src/moved.ts\"",
    "*** End Patch",
  ].join("\r\n");
  assert.deepEqual(extractFilePathsFromArgs(patchCrlf, { toolName: "apply_patch" }), ["src/real.ts", "src/moved.ts"]);

  writeCodex(path.join(root, "exec-custom.jsonl"), [
    event("session_meta", { id: "codex-exec-custom", cwd: root }),
    event("event_msg", { type: "user_message", message: "Inspect inline script" }),
    event("event_msg", { type: "agent_message", message: "Running check script" }),
    event("response_item", {
      type: "custom_tool_call", call_id: "exec-inline", name: "exec", input: scriptText,
    }),
    event("response_item", {
      type: "custom_tool_call", call_id: "patch-crlf", name: "apply_patch", input: patchCrlf,
    }),
  ]);
  const sessions = collectCodexSessions(root, emptyWatermarks());
  assert.equal(sessions.length, 1);
  const tools = sessions[0]!.turns[1]!.toolCalls;
  assert.equal(tools[0]!.command, scriptText);
  assert.deepEqual(tools[0]!.filePaths, []);
  assert.equal(tools[1]!.command, undefined);
  assert.deepEqual(tools[1]!.filePaths, ["src/real.ts", "src/moved.ts"]);
});

test("OpenCode selects optional path and model only on databases that contain them", async (t) => {
  const root = tempDir(t);
  for (const columns of [[], ["path"], ["model"], ["path", "model"]]) {
    const file = path.join(root, "opencode-" + columns.join("-") + ".db");
    const db = new DatabaseSync(file);
    try {
      const optional = columns.map((name) => ", " + name + " TEXT").join("");
      db.exec("CREATE TABLE session (id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER" + optional + ")");
      db.exec("CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT)");
      db.prepare("INSERT INTO session VALUES (" + new Array(4 + columns.length).fill("?").join(", ") + ")")
        .run("legacy", null, Date.parse(TIME), Date.parse(TIME), ...columns.map((name) => name === "path" ? root : "fixture-model"));
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("msg", "legacy", Date.parse(TIME),
        '{"role":"user","content":"Collected from the actual SQLite schema"}');
    } finally {
      db.close();
    }
    const watermarks = emptyWatermarks();
    const [session] = await collectOpenCodeSessions(file, watermarks);
    assert.equal(session?.sessionId, "legacy");
    assert.equal(session?.cwd, columns.includes("path") ? root : null);
    assert.equal(session?.model, columns.includes("model") ? "fixture-model" : null);
    assert.equal(session?.turns[0]?.text, "Collected from the actual SQLite schema");
    assert.equal((await collectOpenCodeSessions(file, watermarks)).length, 0);
  }
});

test("failed adapters do not abort healthy sources or modify their own prior watermarks", async (t) => {
  const { root, config, paths } = fixture(t);
  const claudeDir = paths.claudeProjectsDir;
  writeClaudeSession(path.join(claudeDir, "a.jsonl"), root, "partial-a");
  writeClaudeSession(path.join(claudeDir, "b.jsonl"), root, "partial-b");
  const codex = path.join(paths.codexSessionsDir, "healthy.jsonl");
  writeCodex(codex, [
    event("session_meta", { id: "healthy", cwd: root }),
    event("event_msg", { type: "user_message", message: "Inspect the result" }),
    event("event_msg", { type: "agent_message", message: "Result inspected" }),
    event("event_msg", { type: "user_message", message: "不对，不能跳过审批，先保留原来的审批流程。" }),
  ]);
  const readFile = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (typeof args[0] === "string" && args[0].startsWith(claudeDir + path.sep) && ++reads === 2) {
      throw new Error("failed after the first transcript advanced its local watermark");
    }
    return readFile(...args);
  });
  const previous = { mtimeMs: 11, size: 20, lastTimestamp: TIME };
  writeJsonAtomic(paths.watermarksFile, { schemaVersion: 1, entries: { "claude:previous": previous } });
  config.sources.enabled = ["claude", "codex"];
  const result = await collectSessionsAndIncidents(config, paths);
  assert.equal(reads, 2);
  assert.deepEqual(result.bySource, { claude: 0, codex: 1 });
  assert.match(result.warnings?.[0] ?? "", /claude adapter failed/i);
  assert.equal(result.incidents.filter(({ signalType }) => signalType === "USER_CORRECTION").length, 1);
  const { entries } = readJson(paths.watermarksFile, emptyWatermarks());
  assert.deepEqual(entries["claude:previous"], previous);
  assert.ok(entries["codex:" + codex]);
  assert.equal(Object.keys(entries).length, 2);
  assert.deepEqual((await collectSessionsAndIncidents(config, paths)).bySource, { claude: 2, codex: 0 });
});

test("concurrent collectors merge progress without losing another source's committed watermark", async (t) => {
  const { root, config, paths } = fixture(t);
  const claude = path.join(paths.claudeProjectsDir, "one.jsonl");
  const codex = path.join(paths.codexSessionsDir, "two.jsonl");
  writeClaudeSession(claude, root, "one");
  writeCodex(codex, [
    event("session_meta", { id: "two", cwd: root }),
    event("event_msg", { type: "user_message", message: "Inspect the current result" }),
  ]);
  const only = (enabled: typeof config.sources.enabled) => ({ ...config, sources: { ...config.sources, enabled } });
  await Promise.all([
    collectSessionsAndIncidents(only(["claude"]), paths),
    collectSessionsAndIncidents(only(["codex"]), paths),
  ]);
  const { entries } = readJson(paths.watermarksFile, emptyWatermarks());
  assert.deepEqual(Object.keys(entries).sort(), ["claude:" + claude, "codex:" + codex].sort());
  const unchanged = await collectSessionsAndIncidents(only(["claude", "codex"]), paths);
  assert.equal(unchanged.sessionsCollected, 0);
});

test("project append failure leaves watermarks untouched and retry deduplicates already persisted global incidents", async (t) => {
  const f = fixture(t);
  const repo = path.join(f.root, "repo");
  ensureDir(repo);
  const { project, config } = enableProject(f.config, f.paths, { dir: repo });
  const ledger = resolveProjectPrivatePaths(f.paths, project.id);
  const projectDayFile = path.join(ledger.incidentsDir, DATE + ".jsonl");
  const globalDayFile = path.join(f.paths.incidentsDir, DATE + ".jsonl");
  ensureDir(projectDayFile); // Make a real ledger write fail before a watermark can be committed.
  writeClaudeSession(path.join(f.paths.claudeProjectsDir, "repo.jsonl"), repo, "retry-owner");
  await assert.rejects(collectSessionsAndIncidents(config, f.paths));
  assert.equal(fs.existsSync(f.paths.watermarksFile), false);
  const globalIncidents = readJsonl<RedactedIncident>(globalDayFile);
  assert.ok(globalIncidents.some(({ signalType }) => signalType === "USER_CORRECTION"));
  fs.rmdirSync(projectDayFile);
  const retried = await collectSessionsAndIncidents(config, f.paths);
  assert.equal(retried.incidentsCreated, 0);
  assert.ok(fs.existsSync(f.paths.watermarksFile));
  const projectIncidents = readJsonl<RedactedIncident>(projectDayFile);
  assert.deepEqual(projectIncidents.map(({ id }) => id), globalIncidents.map(({ id }) => id));
  assert.ok(projectIncidents.every((item) => item.scope === "project" && item.projectId === project.id));
});

test("incident identity is tied to the owning source/session/turn and not its current arc", async (t) => {
  const { root, config, paths } = fixture(t);
  for (const [index, sessionId] of ["owner-one", "owner-two"].entries()) {
    writeClaudeSession(path.join(paths.claudeProjectsDir, sessionId + ".jsonl"), root, sessionId, index * 10_000);
  }
  const corrections = (output: Awaited<ReturnType<typeof collectSessionsAndIncidents>>) =>
    output.incidents.filter(({ signalType }) => signalType === "USER_CORRECTION");
  const stitched = await collectSessionsAndIncidents(config, paths);
  assert.equal(stitched.arcs.length, 1);
  assert.equal(stitched.arcs[0]?.frictionSignals.filter(({ type }) => type === "USER_CORRECTION").length, 1);
  const events = corrections(stitched);
  assert.equal(events.length, 2);
  assert.equal(events[0]?.contextExcerpt, events[1]?.contextExcerpt);
  assert.equal(new Set(events.map((item) => item.id)).size, 2);
  assert.deepEqual(events.map((item) => item.sessionIds), [["owner-one"], ["owner-two"]]);
  config.sources.arcStitching.enabled = false;
  const restitched = await collectSessionsAndIncidents(config, paths, { dryRun: true });
  assert.equal(restitched.arcs.length, 2);
  assert.deepEqual(corrections(restitched).map(({ id }) => id).sort(), events.map(({ id }) => id).sort());
  assert.ok(corrections(restitched).every(({ arcId }) => arcId !== events[0]?.arcId));
  assert.equal((await collectSessionsAndIncidents(config, paths, { ignoreWatermarks: true })).incidentsCreated, 0);
});

test("redaction masks key-value credentials and foreign homes without losing known-home suffixes", () => {
  const input = [
    'password=abcdefgh; "password": "a complicated password";',
    "'token': 'two words' api-key=abcdefgh", '"secret":"a \\"quoted\\" secret"',
    '"/home/owner/work/file.ts" /home/other/private/content "(/Users/someone/private/file.ts)"',
  ].join("\n");
  const output = redactText(input, { homeDir: "/home/owner" });
  assert.match(output, /password=<REDACTED:SECRET_1>;/);
  assert.match(output, /"password": <REDACTED:SECRET_2>;/);
  assert.match(output, /'token': <REDACTED:SECRET_3> api-key=<REDACTED:SECRET_1>/);
  assert.match(output, /"secret":<REDACTED:SECRET_4>/);
  assert.match(output, /"<HOME>\/work\/file\.ts" <HOST_PATH> "\(<HOST_PATH>\)"/);
  assert.doesNotMatch(output, /abcdefgh|complicated|two words|quoted|private\/file/);
  assert.equal(redactText(output, { homeDir: "/home/owner" }), output);
  assert.equal(redactText("/home/owner/a /home/other/b /Users/other/c", {
    homeDir: "/home/owner", maskUnknownHomes: true,
  }), "<HOME>/a <HOME>/b <HOME>/c");
  assert.equal(redactText("Documentation: /home/...、/Users/...", { homeDir: "/home/owner" }),
    "Documentation: /home/...、/Users/...");
});

test("audit checks prompts and stored global and project incident fields for credentials and absolute paths", async (t) => {
  const f = fixture(t);
  const repo = path.join(f.root, "audit-project");
  ensureDir(repo);
  const { project, config } = enableProject(f.config, f.paths, { dir: repo });
  const ledger = resolveProjectPrivatePaths(f.paths, project.id);
  writeFileAtomic(path.join(f.packDir, "CORE.md"),
    "# Fixture methodology\nPrompt leak: " + API_KEY + " /mnt/host-d/prompt.log\n");
  appendJsonl(path.join(f.paths.incidentsDir, DATE + ".jsonl"), incident("global-history", {
    summary: "Stored path /home/foreign/file.ts",
    contextExcerpt: "Bearer " + "fixture-token-abcdefghijk",
  }));
  appendJsonl(path.join(ledger.incidentsDir, DATE + ".jsonl"), incident("project-history", {
    summary: "Stale summary contains /Users/foreign/file.ts",
    contextExcerpt: '"password": "spaces in password"',
    scope: "project", projectId: project.id,
  }));
  const result = await runPipelineAudit(config, f.paths, { date: DATE });
  const leaks = result.violations.filter(({ check }) => check === "redaction-hygiene");
  const reasonsAt = (location: string) => leaks.filter((item) => item.location === location).map(({ reason }) => reason);
  assert.equal(result.ok, false);
  assert.deepEqual(reasonsAt("global.storedIncident[0]"), ["Raw home path remains", "Bearer credential remains"]);
  assert.deepEqual(reasonsAt("project[0].storedIncident[0]"), ["Raw home path remains", "Unmasked secret assignment remains"]);
  for (const location of ["global.daily", "global.weekly", "global.reviewer", "global.lint-repair"]) {
    assert.ok(reasonsAt(location).includes("OpenAI-style API key remains"), location);
    assert.ok(reasonsAt(location).includes("Host mount path remains"), location);
  }
  assert.doesNotMatch(JSON.stringify(result), /fixturekey|foreign\/file|spaces in password/);
});

test("verification classification requires an actual test, check, lint or build command", () => {
  for (const cmd of [
    "npm run dev", "npm start", "git status --short", "git diff", "git log --all",
    "curl https://example.test/npm/test", 'echo "npm test"', 'echo "ignored; npm test || gradle build"',
    "printf '%s\\n' 'first; npm test | npm run build'", 'node -e "npm test"',
    '"C:\\Tools\\echo.exe" "x && npm run build"', "git diff -- src/verify-results.ts",
  ]) assert.equal(isVerificationCommand(cmd), false, cmd);
  for (const cmd of [
    "npm test", "npm.cmd run typecheck", "npm run build && npm test", "pnpm run lint:fix",
    "./gradlew test", "go test ./...", "npx vitest run", "node ./node_modules/typescript/bin/tsc -p tsconfig.json",
    'printf "Starting the checks; wait" && pytest -q', "cd repo; ./run-tests.sh",
    "kubectl diff -f config.yaml", "python -m unittest",
  ]) assert.equal(isVerificationCommand(cmd), true, cmd);
});

test("only merge consumes replacesIds in both pack writers, and both project skill creation paths quote YAML", (t) => {
  const root = tempDir(t);
  const projectName = 'Fixture: "quoted" # literal';
  const description = 'Check results: "quotes" # literal\nand a second line';
  for (const action of ["add", "update", "promote", "demote", "deprecate", "merge"] as const) {
    for (const scoped of [false, true]) {
      const dir = path.join(root, (scoped ? "project-" : "global-") + action);
      const prefix = scoped ? "PP" : "P";
      const first = change(prefix + "-VERF-01");
      const second = change(prefix + "-VERF-02");
      const skill = scoped ? "project-verification" : "methodology-verification";
      const operation = {
        ...first,
        id: action === "add" ? prefix + "-VERF-03" : first.id, action,
        replacesIds: [second.id], demoteToSkill: skill, demotedGuidance: "Keep the previous operating guidance.",
      };
      let written: PrincipleMeta[];
      if (scoped) {
        const seed = createInitialProjectManifest({ id: "fixture", name: projectName });
        writeJsonAtomic(path.join(dir, "manifest.json"), seed);
        writeFileAtomic(path.join(dir, "CORE.md"), renderProjectCharterMarkdown(projectName, seed.packVersion, []));
        applyProjectChangesToStaging(dir, [first, second], [], "1.0.1");
        written = applyProjectChangesToStaging(dir, [operation], [{
          name: "new-checks", description, appendSectionMarkdown: "## Steps\n\nCheck the fresh result.",
        }], "1.0.2").principles;
        const created = fs.readFileSync(path.join(dir, "skills", "project-new-checks", "SKILL.md"), "utf8");
        assert.equal(parseSkillFrontmatter(created)?.fields.description, description);
        if (action === "demote") {
          const sink = fs.readFileSync(path.join(dir, "skills", skill, "SKILL.md"), "utf8");
          assert.equal(parseSkillFrontmatter(sink)?.fields.description,
            "Project-specific operational procedures for " + projectName + " (" + skill + ").");
          assert.match(sink, /Keep the previous operating guidance\./);
        }
      } else {
        const seed = manifest();
        seed.skills.push({ name: skill, path: "skills/" + skill + "/SKILL.md", description: "Check the result" });
        writeJsonAtomic(path.join(dir, "manifest.json"), seed);
        writeFileAtomic(path.join(dir, "CORE.md"), "# Fixture\n");
        writeFileAtomic(path.join(dir, "skills", skill, "SKILL.md"), "---\nname: " + skill + "\ndescription: Check the result\n---\n# Checks\n");
        applyCoreAndManifestChanges(dir, [first, second], "1.0.1");
        applyCoreAndManifestChanges(dir, [operation], "1.0.2");
        written = readManifest(dir).principles;
      }
      assert.equal(written.some(({ id }) => id === second.id), action !== "merge", action + " scoped=" + scoped);
      assert.equal(written.some(({ id }) => id === first.id), action !== "demote" && action !== "deprecate");
      if (action === "promote") assert.equal(written.find(({ id }) => id === first.id)?.status, "active");
    }
  }
});

test("normalized candidate keys match across promotion and rollback, without reusing historical evidence", (t) => {
  const file = path.join(tempDir(t), "candidates.yaml");
  const before = candidate({ status: "ready" });
  assert.equal(mistakeClassKey("  Verify_\tResults  "), CLASS);
  saveCandidates(file, [before]);
  markCandidatesPromoted(file, ["VERIFY RESULTS"]);
  assert.equal(loadCandidates(file)[0]?.status, "promoted");
  const [reset] = returnPrinciplesToIncubator(loadCandidates(file), ["P-VERF-01"], "Regression", DATE, [principle()], TIME);
  assert.ok(reset);
  assert.deepEqual([reset.status, reset.sessionIds, reset.occurrences, reset.severity, reset.firstSeen, reset.l3RootCause],
    ["observing", [], 0, "normal", before.firstSeen, before.l3RootCause]);
  assert.match(reset.summary, /Regression.*Double-check results/);
  saveCandidates(file, [reset]);
  assert.deepEqual(loadCandidates(file), [reset]);

  const history = [
    incident("old-a", { severity: "high", occurredAt: DATE + "T19:59:59Z", createdAt: DATE + "T20:30:00Z" }),
    incident("old-b", { occurredAt: TIME }), // Time exactly at cutoff is not fresh.
    incident("unknown-time", { signalType: "USER_CORRECTION", severity: "high", occurredAt: undefined, createdAt: DATE + "T20:30:00Z" }),
  ];
  const [finding] = parseEvolutionProposal(JSON.stringify({
    l0ToL3Findings: [{ mistakeClass: "verify results", evidenceIncidentIds: history.map(({ id }) => id).concat("fresh-a", "fresh-b") }],
  })).l0ToL3Findings;
  const input = { ...proposal([change()]), l0ToL3Findings: [finding!] };
  const pool = updateCandidatesFromRun(file, history, input.l0ToL3Findings, { persist: false });
  assert.deepEqual(pool, [reset]);
  const unprovenCross = [{ targetMistakeClass: CLASS, domain: "verification", severity: "high" as const,
    sessionIds: ["unknown-when"], principleTitles: [], summary: "Undated cross-project evidence" }];
  const gate = (list: RedactedIncident[]) => gateNewPrinciples(input, list, pool, unprovenCross, DATE);
  assert.equal(gate(history).proposal.bumpLevel, "none");
  const a = incident("fresh-a", { occurredAt: DATE + "T20:00:01Z" });
  const b = incident("fresh-b", { occurredAt: DATE + "T20:00:02Z" });
  assert.equal(gate([...history, a]).proposal.bumpLevel, "none");
  assert.equal(gate([...history, a, b]).proposal.bumpLevel, "patch");
  const rebuilt = updateCandidatesFromRun(file, [...history, a, b], input.l0ToL3Findings, { persist: false });
  assert.deepEqual(rebuilt[0]?.sessionIds, ["fresh-a", "fresh-b"]);
  assert.equal(rebuilt[0]?.evidenceAfter, TIME);
  assert.equal(rebuilt[0]?.status, "ready");
});

test("evidence gate guards disguised additions, and promotion requires the exact scorecard verdict", () => {
  const existing = principle();
  const opts = { existingPrinciples: [existing], verdicts: [] as PrincipleVerdict[] };
  for (const action of ["add", "update", "merge"] as const) {
    const input = proposal([change("P-VERF-02", action)]);
    const denied = gateNewPrinciples(input, [incident("only-normal")], [], [], DATE, opts);
    assert.equal(denied.proposal.bumpLevel, "none");
    assert.deepEqual(denied.proposal.principleChanges, []);
    assert.equal(denied.candidates[0]?.status, "observing");
    assert.equal(denied.gatedDowngrades[0]?.action, action);
    assert.equal(gateNewPrinciples(input, [incident("severe", { severity: "high" })], [], [], DATE, opts)
      .proposal.principleChanges.length, 1);
    const skillEdit = { ...input, skillUpdates: [{ name: "checks" }] };
    assert.equal(gateNewPrinciples(skillEdit, [], [], [], DATE, opts).proposal.bumpLevel, "patch");
  }
  for (const action of ["update", "merge"] as const) {
    assert.equal(gateNewPrinciples(proposal([change(existing.id, action)]), [], [], [], DATE, opts)
      .proposal.principleChanges.length, 1);
  }
  const promote = proposal([change(existing.id, "promote")]);
  const verdict: PrincipleVerdict = {
    principleId: existing.id, status: "probation", introducedIn: existing.introducedIn,
    daysObserved: 3, relevantSessions: 5, overrideSignals: 0, positiveEvidenceCount: 1,
    verdict: "promote", rationale: "Clean window",
  };
  for (const verdicts of [[], [{ ...verdict, principleId: "P-VERF-99" }], [{ ...verdict, verdict: "keep" as const }]]) {
    const denied = gateNewPrinciples(promote, [], [], [], DATE, { ...opts, verdicts });
    assert.equal(denied.proposal.bumpLevel, "none");
    assert.match(denied.gatedDowngrades[0]?.reason ?? "", /matching promote verdict/);
  }
  assert.equal(gateNewPrinciples(promote, [], [], [], DATE, { ...opts, verdicts: [verdict] }).proposal.bumpLevel, "patch");
});

test("proposal parsing rejects malformed structured data and triggers runner fallback", async (t) => {
  const { config } = fixture(t);
  for (const raw of [
    "{}", '{"unknown":true}', '{"bumpLevel":"unknown"}', '{"l0ToL3Findings":[null]}',
    '{"l0ToL3Findings":[{}]}', '{"l0ToL3Findings":[{"mistakeClass":12}]}',
    '{"principleChanges":null}', '{"principleChanges":[{"id":"P-VERF-01","action":"explode"}]}',
    '[{"bumpLevel":"none"}]', '{"skillUpdates":[null]}',
  ]) assert.throws(() => parseEvolutionProposal(raw), raw);
  assert.equal(parseEvolutionProposal('{"principleChanges":[]}').bumpLevel, "none");
  assert.equal(parseEvolutionProposal('{"l0ToL3Findings":[{"mistakeClass":"verify"}]}').l0ToL3Findings[0]?.mistakeClass, "verify");
  for (const invalid of ["{}", '{"l0ToL3Findings":[null]}']) {
    let calls = 0;
    const fallback = await runWithOptionalFallback({ ...config.runner, fallback: { ...config.runner.primary, model: "fallback" } }, "Test", {
      mockHandler: () => ++calls === 1 ? invalid : '{"bumpLevel":"none"}', parseAndValidate: parseEvolutionProposal,
    });
    assert.equal(fallback.usedFallback, true);
    assert.equal(fallback.parsed?.bumpLevel, "none");
    assert.equal(calls, 2);
  }
});

test("review gates fail closed and reviewer prompts contain capped, independently redacted evidence", async (t) => {
  const f = fixture(t);
  for (const raw of ["{}", '{"approved":"true"}', '{"approved":true,"blockingIssues":[null]}', '[{"approved":true}]']) {
    assert.throws(() => parseReviewerFeedback(raw), raw);
  }
  assert.equal(await runReviewerGate(f.config, () => { throw new Error("not invoked"); }), null);
  f.config.runner.reviewer = { ...f.config.runner.primary, model: "reviewer" };
  const results = [
    () => { throw new Error("exception includes " + API_KEY); },
    () => "{}",
    () => '{"approved":false,"blockingIssues":[]}',
    () => '{"approved":true,"blockingIssues":["Contradictory reviewer decision"]}',
  ];
  for (const mockHandler of results) {
    const review = await runReviewerGate(f.config, () => "Prompt", { mockHandler });
    assert.equal(review?.approved, false);
    assert.ok(review?.blockingIssues.length);
    assert.doesNotMatch(JSON.stringify(review), new RegExp(API_KEY));
  }
  assert.equal((await runReviewerGate(f.config, () => "Prompt", {
    mockHandler: () => '{"approved":true,"blockingIssues":[]}',
  }))?.approved, true);
  const big = "long text ".repeat(5_000);
  const scorecard = evaluateVersionEfficacy({ ...f, date: DATE, dryRun: true });
  const ctx = {
    currentCore: big, stagedCore: big, scorecard, proposal: { ...proposal(), analysisSummary: big },
    incidents: [incident("review-important", {
      severity: "high", summary: "Important evidence " + API_KEY,
      contextExcerpt: 'Validate the result at /mnt/host-c/evidence with password="quoted fixture value"',
    })],
    candidates: [candidate({ mistakeClass: "top-candidate", summary: "Candidate evidence /home/other/log.txt" })],
  };
  for (const prompt of [
    buildReviewerPrompt({ ...ctx, stagedManifest: manifest() }),
    buildProjectReviewerPrompt({ ...ctx, stagedManifest: createInitialProjectManifest({ id: "test", name: "Fixture" }) }),
  ]) {
    assert.ok(prompt.length <= MAX_EVOLUTION_PROMPT_CHARS);
    assert.match(prompt, /review-important/);
    assert.match(prompt, /top-candidate/);
    assert.match(prompt, /REDACTED:SECRET/);
    assert.match(prompt, /<HOST_PATH>/);
    assert.doesNotMatch(prompt, /fixturekey|host-c\/evidence|quoted fixture value|other\/log/);
  }
});

test("both evolution entry points enforce the scorecard, creation and independent reviewer gates", async (t) => {
  const f = fixture(t);
  const repo = path.join(f.root, "evolution-project");
  ensureDir(repo);
  const { project, config } = enableProject(f.config, f.paths, { dir: repo, publishMode: "auto" });
  const ledger = resolveProjectPrivatePaths(f.paths, project.id);
  config.runner.reviewer = { ...config.runner.primary, model: "review-fixture" };
  const options = { mode: "daily" as const, date: DATE, force: true, skipCollect: true };
  const liveGlobalManifest = fs.readFileSync(path.join(f.packDir, "manifest.json"), "utf8");
  const { manifestFile, agentsMdFile } = resolveProjectRepoPaths(repo);
  const snapshot = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  const liveProjectFiles = [manifestFile, agentsMdFile].map(snapshot);
  for (const scoped of [false, true]) {
    const newId = scoped ? "PP-VERF-01" : "P-VERF-01";
    const run = (mockHandler: (prompt: string) => string) => scoped
      ? runProjectEvolve(config, f.paths, project, { ...options, mockHandler })
      : runEvolve(config, f.paths, { ...options, mockHandler });
    const dir = scoped ? ledger.incidentsDir : f.paths.incidentsDir;
    const file = path.join(dir, DATE + ".jsonl");
    const scope = scoped ? { scope: "project" as const, projectId: project.id } : { scope: "global" as const };
    appendJsonl(file, incident("one-normal", scope));
    const unsupported = await run(() => JSON.stringify(proposal([change(newId, "merge"), change(newId, "promote")])));
    assert.equal(unsupported.action, "no_change");
    assert.deepEqual(unsupported.gatedDowngrades?.map(({ action }) => action), ["merge", "promote"]);

    appendJsonl(file, incident("one-high", { ...scope, severity: "high" }));
    for (const reply of [
      () => { throw new Error("review runner failed"); },
      () => "{}",
      () => '{"approved":false}',
      () => '{"approved":true,"blockingIssues":["blocked"]}',
    ]) {
      let reviewed = false;
      const result = await run((prompt) => {
        if (/独立对抗审校员|项目演进独立红队评审/.test(prompt)) {
          reviewed = true;
          return reply();
        }
        return JSON.stringify(proposal([change(newId)]));
      });
      assert.equal(reviewed, true, JSON.stringify(result));
      assert.equal(result.action, "reviewer_rejected");
      assert.equal(result.reviewerOutcome?.approved, false);
    }
  }
  assert.equal(fs.readFileSync(path.join(f.packDir, "manifest.json"), "utf8"), liveGlobalManifest);
  assert.deepEqual([manifestFile, agentsMdFile].map(snapshot), liveProjectFiles);
});

test("rollback selects the latest available version strictly before the earliest offending revision", (t) => {
  const { config } = fixture(t);
  config.rollback.immediateMinSessions = 1;
  const a = principle("P-VERF-01", "1.2.0", "1.5.0");
  const b = principle("P-VERF-02", "1.4.0", "2.0.0");
  const evidence = [a, b].map((item, i) => incident("offender-" + i, {
    signalType: "USER_CORRECTION", suspectedOverridePrincipleId: item.id,
  }));
  const score = (principles: PrincipleMeta[], versions: string[]) => computeVersionScorecardCore({
    config, date: DATE, now: new Date(TIME), refNowMs: Date.parse(TIME),
    manifest: manifest(principles), deployments: [], activeVersion: REVISION, deployedTargets: [],
    incidents: evidence, sessionVersions: new Map(), scannedSessions: [], listRollbackVersions: () => versions,
  }).rollbackDecision;
  const result = score([a, b], ["v2.1.0", "v1.4.0", "v1.5.0", "v1.0.0", "not-a-tag"]);
  assert.equal(result.shouldRollback, true);
  assert.deepEqual(result.offendingPrincipleIds, [a.id, b.id]);
  assert.equal(result.targetVersion, "v1.4.0");
  const noTarget = score([a, b], ["v1.5.0", "v2.0.0", "v2.1.0"]);
  assert.equal(noTarget.shouldRollback, false);
  assert.equal(noTarget.targetVersion, null);
  assert.match(noTarget.reason, /predates the offending revisions/);
  assert.equal(score([{ ...a, lastTouchedIn: "invalid" }], ["v1.1.0", "v1.2.0"]).shouldRollback, false);
});
