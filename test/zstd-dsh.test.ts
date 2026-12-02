import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  decompressMultiFrameZstd,
  decompressMultiFrameZstdBuffer,
} from "../dist/utils/zstd.js";

test("decompressMultiFrameZstdBuffer decodes all concatenated zstd frames without truncating at frame 1", () => {
  const frame1 = zlib.zstdCompressSync(
    Buffer.from('{"type":"session","id":"s1"}\n')
  );
  const frame2 = zlib.zstdCompressSync(
    Buffer.from('{"type":"user/message","data":{"content":[{"type":"text","text":"hello"}]}}\n')
  );
  const frame3 = zlib.zstdCompressSync(
    Buffer.from('{"type":"assistant/message","data":{"message":{"content":"world"}}}\n')
  );
  const combined = Buffer.concat([frame1, frame2, frame3]);

  // Node's built-in zlib.zstdDecompressSync may stop after frame 1 on older
  // runtimes or decode every frame on newer ones; our RFC 8878 frame walker
  // must always decode all concatenated frames identically.
  const fullText = decompressMultiFrameZstdBuffer(combined);
  const lines = fullText.trim().split("\n");
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[0]!).id, "s1");
  assert.equal(JSON.parse(lines[2]!).type, "assistant/message");
});

test("decompressMultiFrameZstd decodes multi-frame file on disk and real DSH session if present", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-zstd-test-"));
  try {
    const f = path.join(tmpDir, "session.v4.jsonl.zstd");
    const combined = Buffer.concat([
      zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s2"}\n')),
      zlib.zstdCompressSync(Buffer.from('{"type":"turn/start"}\n')),
    ]);
    fs.writeFileSync(f, combined);
    const decoded = decompressMultiFrameZstd(f);
    assert.equal(decoded.trim().split("\n").length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Optional read-only verification on live DSH multi-frame session if present
  const dshSessions = path.join(os.homedir(), ".dsh", "sessions");
  if (fs.existsSync(dshSessions)) {
    const candidates: Array<{ p: string; size: number }> = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 3) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p, depth + 1);
        else if (ent.name.endsWith(".jsonl.zstd")) {
          candidates.push({ p, size: fs.statSync(p).size });
        }
      }
    };
    walk(dshSessions, 0);
    candidates.sort((a, b) => b.size - a.size);
    if (candidates[0] && candidates[0].size > 1000) {
      const text = decompressMultiFrameZstd(candidates[0].p);
      assert.ok(text.trim().split("\n").length > 1);
    }
  }
});
