import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { collectSessionsAndIncidents } from "../dist/collect/collector.js";
import { createDefaultConfig } from "../dist/config.js";
import { resolvePaths } from "../dist/paths.js";
import { ensureDir } from "../dist/utils/fs.js";

test("collectors parse Claude, Antigravity, DSH, OpenCode SQLite, and Codex with watermarks", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-collect-"));
  try {
    const paths = resolvePaths({
      homeDir: tmp,
      evolverHome: path.join(tmp, ".agent-evolver"),
    });

    // 1. Claude JSONL
    const claudeProj = path.join(paths.claudeProjectsDir, "proj-1");
    ensureDir(claudeProj);
    fs.writeFileSync(
      path.join(claudeProj, "c-sess-1.jsonl"),
      [
        JSON.stringify({
          type: "user",
          sessionId: "c-sess-1",
          cwd: "/repo/demo",
          timestamp: "2026-12-01T01:00:00Z",
          message: { role: "user", content: "Run tests" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "c-sess-1",
          cwd: "/repo/demo",
          timestamp: "2026-12-01T01:01:00Z",
          message: {
            role: "assistant",
            model: "claude-sonnet",
            content: [
              { type: "tool_use", id: "tu1", name: "bash", input: { command: "npm test" } },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          sessionId: "c-sess-1",
          timestamp: "2026-12-01T01:02:00Z",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu1", is_error: true, content: "fail" },
              { type: "text", text: "不对，搞错了方向" },
            ],
          },
        }),
      ].join("\n") + "\n"
    );

    // 2. Antigravity transcript + Paseo metadata index
    const agyLogs = path.join(
      paths.antigravityBrainDir,
      "agy-1",
      ".system_generated",
      "logs"
    );
    ensureDir(agyLogs);
    fs.writeFileSync(
      path.join(agyLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-01T02:00:00Z",
          content: "short...",
          truncated_fields: ["content"],
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-01T02:01:00Z",
          model: "gemini-pro",
          tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
        }),
      ].join("\n") + "\n"
    );
    fs.writeFileSync(
      path.join(agyLogs, "transcript_full.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-01T02:00:00Z",
        content: "Full expanded user prompt for agy-1",
      }) + "\n"
    );
    ensureDir(path.join(paths.paseoAgentsDir, "slug"));
    fs.writeFileSync(
      path.join(paths.paseoAgentsDir, "slug", "agent1.json"),
      JSON.stringify({
        id: "agent1",
        cwd: "/repo/demo",
        workspaceId: "wks_shared",
        persistence: {
          sessionId: 'plugin:{"version":1,"data":{"sessionId":"agy-1"}}',
        },
      })
    );

    // 3. DSH multi-frame zstd
    const dshSess = path.join(paths.dshSessionsDir, "slug", "dsh-1");
    ensureDir(dshSess);
    const dshFrames = Buffer.concat([
      zlib.zstdCompressSync(
        Buffer.from(
          JSON.stringify({
            type: "session",
            id: "dsh-1",
            createdAt: 1796112000000,
            cwd: "/repo/demo",
          }) + "\n"
        )
      ),
      zlib.zstdCompressSync(
        Buffer.from(
          JSON.stringify({
            type: "user/message",
            time: 1796112010000,
            data: { role: "user", content: [{ type: "text", text: "Hello DSH" }] },
          }) + "\n"
        )
      ),
    ]);
    fs.writeFileSync(path.join(dshSess, "session.v4.jsonl.zstd"), dshFrames);

    // 4. OpenCode SQLite
    ensureDir(path.dirname(paths.opencodeDb));
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(paths.opencodeDb);
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY);
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, path TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare(
      "INSERT INTO session VALUES ('oc-1', '/repo/oc', '/repo/oc', 'gpt-5', 1796115000000, 1796115060000)"
    ).run();
    db.prepare(
      "INSERT INTO message VALUES ('m1', 'oc-1', 1796115010000, ?)"
    ).run(JSON.stringify({ role: "user", content: "Check opencode" }));
    db.close();

    // 5. Codex rollout JSONL
    const codexDay = path.join(paths.codexSessionsDir, "2026", "12", "01");
    ensureDir(codexDay);
    fs.writeFileSync(
      path.join(codexDay, "rollout-1.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-01T04:00:00Z",
          payload: { id: "codex-1", cwd: "/repo/codex", model: "gpt-5-codex" },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-01T04:01:00Z",
          payload: { type: "message", role: "user", content: [{ type: "text", text: "Fix bug" }] },
        }),
      ].join("\n") + "\n"
    );

    const config = createDefaultConfig(paths);
    config.sources.enabled = ["claude", "antigravity", "dsh", "opencode", "codex"];

    const res1 = await collectSessionsAndIncidents(config, paths);
    assert.equal(res1.sessionsCollected, 5);
    assert.equal(res1.bySource.claude, 1);
    assert.equal(res1.bySource.antigravity, 1);
    assert.equal(res1.bySource.dsh, 1);
    assert.equal(res1.bySource.opencode, 1);
    assert.equal(res1.bySource.codex, 1);
    assert.ok(res1.incidentsCreated >= 1);

    const agySession = res1.sessions.find((s) => s.source === "antigravity");
    assert.equal(agySession?.cwd, "/repo/demo");
    assert.equal(agySession?.paseoWorkspaceId, "wks_shared");
    assert.equal(agySession?.turns[0]?.text, "Full expanded user prompt for agy-1");

    // Incremental watermark skip on second collect
    const res2 = await collectSessionsAndIncidents(config, paths);
    assert.equal(res2.sessionsCollected, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
