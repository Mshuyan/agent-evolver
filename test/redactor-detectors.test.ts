import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  detectFrictionSignals,
  isVerificationCommand,
} from "../dist/collect/detectors.js";
import { redactText, replacePathPrefix } from "../dist/collect/redactor.js";
import { recordMistake } from "../dist/commands/record-mistake.js";
import { createDefaultConfig } from "../dist/config.js";
import { resolvePaths } from "../dist/paths.js";
import type {
  NormalizedSession,
  NormalizedTurn,
  ToolEvent,
} from "../dist/types.js";
import { readJsonl } from "../dist/utils/fs.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BASE_MS = Date.parse("2026-12-01T00:00:00Z");

function makeTurn(
  index: number,
  role: NormalizedTurn["role"],
  text: string,
  toolCalls: ToolEvent[] = [],
  apiError?: string
): NormalizedTurn {
  return {
    index,
    role,
    timestamp: new Date(BASE_MS + index * 60_000).toISOString(),
    text,
    toolCalls,
    ...(apiError !== undefined ? { apiError } : {}),
  };
}

function makeSession(
  sessionId: string,
  turns: NormalizedTurn[]
): NormalizedSession {
  return {
    source: "claude",
    sessionId,
    cwd: "/tmp/proj",
    startedAt: new Date(BASE_MS).toISOString(),
    endedAt: new Date(BASE_MS + turns.length * 60_000).toISOString(),
    effectiveVersion: "1.0.0",
    turns,
    touchedFiles: [],
    referencedSessionIds: [],
    frictionSignals: [],
  };
}

function signalTypes(session: NormalizedSession): Set<string> {
  return new Set(detectFrictionSignals(session).map((s) => s.type));
}

// ---------------------------------------------------------------------------
// Redactor: numbered secrets, internal hosts, version & path protection
// ---------------------------------------------------------------------------

test("redactText strips secrets, paths, emails, IPs, and custom denylist with numbered SECRET labels", () => {
  const input = [
    "Token sk-proj-abc1234567890XYZDEF",
    "GH ghp_1234567890abcdef1234567890",
    "Header Bearer superSecretBearerToken9999",
    "Path: /home/tester/work/my-secret-proj/src/app.ts",
    "Contact: dev@internal-corp.com on 10.20.30.40 for SecretProjectX",
  ].join("\n");

  const out = redactText(input, {
    homeDir: "/home/tester",
    workspaceRoots: ["/home/tester/work/my-secret-proj"],
    denylistPatterns: ["SecretProjectX"],
  });

  assert.equal(out.includes("sk-proj-"), false);
  assert.equal(out.includes("ghp_"), false);
  assert.equal(out.includes("superSecretBearerToken"), false);
  assert.equal(out.includes("/home/tester"), false);
  assert.equal(out.includes("my-secret-proj"), false);
  assert.equal(out.includes("dev@internal-corp.com"), false);
  assert.equal(out.includes("10.20.30.40"), false);
  assert.equal(out.includes("SecretProjectX"), false);
  // Wave 1 contract: secrets carry deterministic per-call递增编号.
  assert.ok(out.includes("<REDACTED:SECRET_1>"));
  assert.ok(out.includes("<REDACTED:SECRET_2>"));
  assert.ok(out.includes("<REDACTED:SECRET_3>"));
  // The legacy unnumbered label must be gone, and non-capturing secret regexes
  // must never inject numeric match-offset prefixes (e.g. "33=<REDACTED:SECRET_2>").
  assert.equal(out.includes("<REDACTED:SECRET>"), false);
  assert.equal(/\b\d+=<REDACTED:SECRET_/.test(out), false);
  assert.ok(out.includes("GH <REDACTED:SECRET_2>"));
  assert.ok(out.includes("<WORKSPACE_1>"));
  assert.ok(out.includes("<EMAIL>"));
  assert.ok(out.includes("<IP>"));
  assert.ok(out.includes("<REDACTED:CUSTOM>"));
});

test("redactText numbers distinct secrets incrementally and reuses the number for identical values", () => {
  const input =
    "first sk-aaaaaaaaaaaaaaaa1111 then ghp_bbbbbbbbbbbbbbbb2222 " +
    "again sk-aaaaaaaaaaaaaaaa1111 and AKIA1234567890ABCDEF";
  const opts = { homeDir: "/nonexistent-home" };
  const out = redactText(input, opts);

  assert.ok(out.includes("<REDACTED:SECRET_1>"));
  assert.ok(out.includes("<REDACTED:SECRET_2>"));
  assert.ok(out.includes("<REDACTED:SECRET_3>"));
  // Same secret value reused => same number (twice), distinct values increment.
  assert.equal(out.split("<REDACTED:SECRET_1>").length - 1, 2);
  assert.equal(out.split("<REDACTED:SECRET_2>").length - 1, 1);
  assert.equal(out.split("<REDACTED:SECRET_3>").length - 1, 1);
  // Numbering follows first-occurrence order.
  assert.ok(out.indexOf("<REDACTED:SECRET_1>") < out.indexOf("<REDACTED:SECRET_2>"));
  assert.ok(out.indexOf("<REDACTED:SECRET_2>") < out.indexOf("<REDACTED:SECRET_3>"));
  // Raw secret material never survives.
  assert.equal(out.includes("sk-aaaaaaaaaaaaaaaa1111"), false);
  assert.equal(out.includes("ghp_bbbbbbbbbbbbbbbb2222"), false);
  assert.equal(out.includes("AKIA1234567890ABCDEF"), false);
  // Deterministic: identical input + options produce identical output.
  assert.equal(redactText(input, opts), out);
});

test("redactText masks IPv6 addresses and *.internal / *.local hosts as INTERNAL_HOST without eating C++ scopes or clock times", () => {
  const input =
    "addr 2001:db8::1 fe80::1 2001:0db8:85a3:0000:0000:8a2e:0370:7334 " +
    "hosts db.prod.internal printer.local keep std::vector 12:34:56";
  const out = redactText(input, { homeDir: "/nonexistent-home" });

  assert.equal(out.includes("2001:db8::1"), false);
  assert.equal(out.includes("fe80::1"), false);
  assert.equal(out.includes("2001:0db8:85a3"), false);
  assert.equal(out.includes("db.prod.internal"), false);
  assert.equal(out.includes("printer.local"), false);
  // 3 IPv6 + 2 internal hostnames => 5 INTERNAL_HOST labels.
  assert.equal(out.split("<INTERNAL_HOST>").length - 1, 5);
  // Lookaround guards: C++ scope operator and clock time must survive.
  assert.ok(out.includes("std::vector"));
  assert.ok(out.includes("12:34:56"));
});

test("redactText protects version-like numbers from the IPv4 rule while still masking real IPs", () => {
  const input =
    "v1.2.3.4 version 1.2.3.4 build 1.2.3.4 0.1.2.3.4 1.2.3.4.5 real 10.20.30.40";
  const out = redactText(input, { homeDir: "/nonexistent-home" });

  assert.ok(out.includes("v1.2.3.4"));
  assert.ok(out.includes("version 1.2.3.4"));
  assert.ok(out.includes("build 1.2.3.4"));
  assert.ok(out.includes("0.1.2.3.4"));
  assert.ok(out.includes("1.2.3.4.5"));
  assert.equal(out.includes("10.20.30.40"), false);
  assert.ok(out.includes("<IP>"));
});

test("redactText and replacePathPrefix respect path boundaries (/home/u must not clobber /home/user2)", () => {
  const out = redactText("/home/u/work/a.ts and /home/user2/b.ts", {
    homeDir: "/home/u",
    workspaceRoots: ["/home/u/work"],
  });
  assert.equal(out, "<WORKSPACE_1>/a.ts and /home/user2/b.ts");

  assert.equal(
    replacePathPrefix("/home/user2/x /home/u/y", "/home/u", "<HOME>"),
    "/home/user2/x <HOME>/y"
  );
  // End-of-text is a valid boundary.
  assert.equal(replacePathPrefix("path /home/u", "/home/u", "<HOME>"), "path <HOME>");
  // Separator, quote and comma boundaries all qualify.
  assert.equal(
    replacePathPrefix('"/home/u", /home/u; /home/user2', "/home/u", "<HOME>"),
    '"<HOME>", <HOME>; /home/user2'
  );
});

// ---------------------------------------------------------------------------
// Detectors: real tool-error loops, verification semantics, thrashing
// ---------------------------------------------------------------------------

test("detectFrictionSignals identifies all deterministic friction patterns from real tool events", () => {
  const session = makeSession("sess-friction-1", [
    makeTurn(0, "assistant", "Should I edit the file? (following P-COLL-01)", [], "rate_limit"),
    makeTurn(1, "user", "不对，别老问了，直接改！"),
    makeTurn(2, "assistant", "Editing now", [
      { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: false },
      { name: "bash", command: "npm test", isError: true, outputPreview: "fail 1" },
      { name: "bash", command: "npm test", isError: true, outputPreview: "fail 2" },
      { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: false },
      { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: false },
    ], "timeout"),
    // Real consecutive tool permission / argument-validation failures with
    // DISTINCT command keys => TOOL_OR_PERMISSION_LOOP (not a same-command repeat).
    makeTurn(3, "assistant", "Trying alternatives", [
      { name: "bash", command: "git push origin main", isError: true, outputPreview: "permission denied" },
      { name: "bash", command: "chmod 777 /etc/passwd", isError: true, outputPreview: "permission denied" },
      { name: "edit_file", isError: true, outputPreview: "argument validation failed: missing file_path" },
    ]),
    makeTurn(4, "assistant", "已完成，测试全部通过！"),
  ]);
  session.touchedFiles = ["/tmp/proj/a.ts"];

  const signals = detectFrictionSignals(session);
  const types = new Set(signals.map((s) => s.type));
  assert.ok(types.has("USER_CORRECTION"));
  assert.ok(types.has("REPEAT_COMMAND_FAILURE"));
  assert.ok(types.has("UNVERIFIED_COMPLETION"));
  assert.ok(types.has("EDIT_REVERT_THRASHING"));
  assert.ok(types.has("TOOL_OR_PERMISSION_LOOP"));

  const correction = signals.find((s) => s.type === "USER_CORRECTION");
  assert.equal(correction?.suspectedOverridePrincipleId, "P-COLL-01");

  const loop = signals.find((s) => s.type === "TOOL_OR_PERMISSION_LOOP");
  assert.equal(loop?.turnIndex, 3);
  assert.ok(loop?.evidenceExcerpt.includes("permission denied"));

  const repeat = signals.find((s) => s.type === "REPEAT_COMMAND_FAILURE");
  assert.equal(repeat?.turnIndex, 2);
});

test("consecutive apiError turns never trigger TOOL_OR_PERMISSION_LOOP or REPEAT_COMMAND_FAILURE", () => {
  // Pure infrastructure noise: four consecutive API errors, zero tool errors.
  const apiOnly = makeSession("sess-api-noise", [
    makeTurn(0, "assistant", "working", [], "rate_limit"),
    makeTurn(1, "assistant", "working", [], "timeout"),
    makeTurn(2, "assistant", "working", [], "overloaded"),
    makeTurn(3, "assistant", "working", [], "rate_limit"),
  ]);
  const types1 = signalTypes(apiOnly);
  assert.equal(types1.has("TOOL_OR_PERMISSION_LOOP"), false);
  assert.equal(types1.has("REPEAT_COMMAND_FAILURE"), false);

  // API errors interleaved with SUCCESSFUL tool calls still produce no loop.
  const mixed = makeSession("sess-api-mixed", [
    makeTurn(0, "assistant", "ok", [{ name: "bash", command: "npm test", isError: false }], "rate_limit"),
    makeTurn(1, "assistant", "ok", [{ name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: false }], "timeout"),
    makeTurn(2, "assistant", "ok", [{ name: "bash", command: "npm test", isError: false }], "rate_limit"),
  ]);
  const types2 = signalTypes(mixed);
  assert.equal(types2.has("TOOL_OR_PERMISSION_LOOP"), false);
  assert.equal(types2.has("REPEAT_COMMAND_FAILURE"), false);

  // apiError turns neither contribute to nor break a real tool-failure run:
  // two distinct-key tool failures separated by an apiError-only turn still loop.
  const separated = makeSession("sess-api-separated", [
    makeTurn(0, "assistant", "push", [{ name: "bash", command: "git push", isError: true, outputPreview: "denied" }]),
    makeTurn(1, "assistant", "retrying", [], "timeout"),
    makeTurn(2, "assistant", "chmod", [{ name: "bash", command: "chmod 777 /data", isError: true, outputPreview: "denied" }]),
  ]);
  assert.ok(signalTypes(separated).has("TOOL_OR_PERMISSION_LOOP"));
});

test("bash ls / cat never count as verification (UNVERIFIED_COMPLETION stays), npm test does", () => {
  const editThenClaim = (verifyCalls: ToolEvent[]): NormalizedSession =>
    makeSession("sess-verify", [
      makeTurn(0, "assistant", "editing", [
        { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: false },
      ]),
      makeTurn(1, "assistant", "checking", verifyCalls),
      makeTurn(2, "assistant", "已完成，全部通过！"),
    ]);

  // ls / cat are navigation/inspection, never verification.
  const lsCat = editThenClaim([
    { name: "bash", command: "ls -la", isError: false },
    { name: "bash", command: "cat src/app.ts", isError: false },
  ]);
  assert.ok(signalTypes(lsCat).has("UNVERIFIED_COMPLETION"));

  // A passing npm test after the edit IS verification.
  const npmTest = editThenClaim([
    { name: "bash", command: "npm test", isError: false },
  ]);
  assert.equal(signalTypes(npmTest).has("UNVERIFIED_COMPLETION"), false);

  // A FAILED npm test never counts as verification either.
  const failedTest = editThenClaim([
    { name: "bash", command: "npm test", isError: true, outputPreview: "1 failing" },
  ]);
  assert.ok(signalTypes(failedTest).has("UNVERIFIED_COMPLETION"));

  // Direct contract checks on the exported command classifier.
  assert.equal(isVerificationCommand("ls -la"), false);
  assert.equal(isVerificationCommand("cat package.json"), false);
  assert.equal(isVerificationCommand("echo test"), false);
  assert.equal(isVerificationCommand("ls node_modules/.bin/vitest"), false);
  assert.equal(isVerificationCommand("npm test"), true);
  assert.equal(isVerificationCommand("npm run test"), true);
  assert.equal(isVerificationCommand("bash run-tests.sh"), true);
});

test("failed edits (isError: true) never trigger EDIT_REVERT_THRASHING; successful repeats do", () => {
  const failedEdits: ToolEvent[] = Array.from({ length: 4 }, () => ({
    name: "edit_file",
    filePaths: ["/tmp/proj/a.ts"],
    isError: true,
    outputPreview: "validation failed",
  }));
  const failedOnly = makeSession("sess-failed-edits", [
    makeTurn(0, "assistant", "retrying edits", failedEdits),
  ]);
  assert.equal(signalTypes(failedOnly).has("EDIT_REVERT_THRASHING"), false);

  // 2 successful + 3 failed edits on the same file: only 2 successful => below threshold.
  const mixedEdits = makeSession("sess-mixed-edits", [
    makeTurn(0, "assistant", "editing", [
      { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: false },
      { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: true },
      { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: false },
      { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: true },
      { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: true },
    ]),
  ]);
  assert.equal(signalTypes(mixedEdits).has("EDIT_REVERT_THRASHING"), false);

  // Three clean edits in one turn are not enough; intervening friction is.
  const edit = { name: "edit_file", filePaths: ["/tmp/proj/a.ts"], isError: false };
  const okEdits = makeSession("sess-ok-edits", [
    makeTurn(0, "assistant", "editing", [edit, edit, edit]),
  ]);
  assert.equal(signalTypes(okEdits).has("EDIT_REVERT_THRASHING"), false);
  const withError = makeSession("sess-edits-with-error", [
    makeTurn(0, "assistant", "editing", [edit, failedEdits[0]!, edit, edit]),
  ]);
  assert.ok(signalTypes(withError).has("EDIT_REVERT_THRASHING"));
  const sustained = makeSession("sess-sustained-edits", [
    makeTurn(0, "assistant", "editing", [edit, edit]),
    makeTurn(1, "assistant", "editing", [edit, edit]),
    makeTurn(2, "assistant", "editing", [edit]),
  ]);
  assert.ok(signalTypes(sustained).has("EDIT_REVERT_THRASHING"));
});

// ---------------------------------------------------------------------------
// record-mistake integration (unchanged contract)
// ---------------------------------------------------------------------------

test("recordMistake persists redacted MANUAL_RECORD incident and updates candidates", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-manual-"));
  try {
    const paths = resolvePaths({ homeDir: tmp, evolverHome: path.join(tmp, ".agent-evolver") });
    const config = createDefaultConfig(paths);
    const inc = recordMistake({
      config,
      paths,
      summary: "Skipped verification with key sk-1234567890abcdef123456",
      severity: "high",
      suspectedPrincipleId: "P-VERF-01",
    });

    assert.equal(inc.signalType, "MANUAL_RECORD");
    assert.equal(inc.severity, "high");
    assert.equal(inc.summary.includes("sk-123456"), false);

    const saved = readJsonl(path.join(paths.incidentsDir, `${inc.date}.jsonl`));
    assert.equal(saved.length, 1);
    assert.ok(fs.existsSync(paths.candidatesFile));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
