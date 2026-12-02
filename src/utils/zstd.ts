import { execFileSync } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * Decompresses multi-frame concatenated zstd streams (such as DSH session.v4.jsonl.zstd).
 * Node 24's built-in zlib stops after frame 1 when given a multi-frame buffer, so we split
 * on the 4-byte zstd frame magic (retrying merged boundaries on false-positive magic bytes)
 * and fall back to `zstd -dc` only if pure-Node decoding fails.
 */
export function decompressMultiFrameZstdBuffer(buf: Buffer): string {
  if (buf.length === 0) return "";

  const offsets: number[] = [];
  let searchFrom = 0;
  while (searchFrom < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC, searchFrom);
    if (idx === -1) break;
    offsets.push(idx);
    searchFrom = idx + 4;
  }

  if (offsets.length === 0 || offsets[0] !== 0) {
    throw new Error("Input buffer is not a valid zstd frame stream");
  }

  const chunks: Buffer[] = [];
  let startIdx = 0;
  while (startIdx < offsets.length) {
    let decompressed: Buffer | null = null;
    for (let endIdx = startIdx + 1; endIdx <= offsets.length; endIdx++) {
      const startByte = offsets[startIdx]!;
      const endByte = endIdx < offsets.length ? offsets[endIdx]! : buf.length;
      const slice = buf.subarray(startByte, endByte);
      try {
        decompressed = zlib.zstdDecompressSync(slice);
        startIdx = endIdx;
        break;
      } catch {
        // Likely false-positive magic inside frame payload; extend to next boundary
      }
    }
    if (!decompressed) {
      throw new Error(`Failed pure-Node multi-frame zstd decode at offset ${offsets[startIdx]}`);
    }
    chunks.push(decompressed);
  }

  return Buffer.concat(chunks).toString("utf8");
}

export function decompressMultiFrameZstd(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  if (buf.length === 0) return "";

  try {
    return decompressMultiFrameZstdBuffer(buf);
  } catch {
    return execFileSync("zstd", ["-dc", filePath], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
}
