import { execFileSync } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";

const ZSTD_MAGIC = 0xfd2fb528;
const DICT_ID_SIZES = [0, 1, 2, 4];

/**
 * Decompresses multi-frame concatenated zstd streams (such as DSH session.v4.jsonl.zstd).
 * Node's zlib can stop after the first frame. Walk the RFC 8878 frame
 * structure to give it exactly one standard frame at a time.
 */
export function decompressMultiFrameZstdBuffer(buf: Buffer): string {
  const chunks: Buffer[] = [];
  const requireBytes = (end: number, section: string, offset: number) => {
    if (end > buf.length) throw new Error(`Truncated ${section} at offset ${offset}`);
  };
  let pos = 0;
  while (pos < buf.length) {
    requireBytes(pos + 4, "zstd frame magic", pos);
    const magic = buf.readUInt32LE(pos);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      requireBytes(pos + 8, "skippable zstd frame header", pos);
      const end = pos + 8 + buf.readUInt32LE(pos + 4);
      requireBytes(end, "skippable zstd frame payload", pos);
      pos = end;
      continue;
    }
    if (magic !== ZSTD_MAGIC) throw new Error(`Invalid zstd magic at offset ${pos}`);

    requireBytes(pos + 5, "zstd frame header", pos);
    const descriptor = buf[pos + 4]!;
    if (descriptor & 8) throw new Error(`Reserved zstd frame header bit at offset ${pos}`);
    const singleSegment = (descriptor & 32) !== 0;
    const fcsFlag = descriptor >>> 6;
    const fcsSize = fcsFlag === 0 ? Number(singleSegment) : 1 << fcsFlag;
    let cursor = pos + 5 + Number(!singleSegment) + DICT_ID_SIZES[descriptor & 3]!;
    requireBytes(cursor + fcsSize, "zstd frame header", pos);
    let expectedFcs: number | undefined;
    if (fcsSize === 1) expectedFcs = buf[cursor]!;
    else if (fcsSize === 2) expectedFcs = buf.readUInt16LE(cursor) + 256;
    else if (fcsSize === 4) expectedFcs = buf.readUInt32LE(cursor);
    else if (fcsSize === 8) expectedFcs = Number(buf.readBigUInt64LE(cursor));
    cursor += fcsSize;

    let lastBlock: boolean;
    do {
      requireBytes(cursor + 3, "zstd block header", cursor);
      const header = buf.readUIntLE(cursor, 3);
      lastBlock = (header & 1) !== 0;
      const blockType = (header >>> 1) & 3;
      if (blockType === 3) throw new Error(`Invalid reserved zstd block type at offset ${cursor}`);
      const payloadBytes = blockType === 1 ? 1 : header >>> 3;
      cursor += 3 + payloadBytes;
      requireBytes(cursor, "zstd block payload", pos);
    } while (!lastBlock);

    if (descriptor & 4) {
      requireBytes(cursor + 4, "zstd checksum", cursor);
      cursor += 4;
    }
    const decompressed = zlib.zstdDecompressSync(buf.subarray(pos, cursor));
    if (expectedFcs !== undefined && Number.isSafeInteger(expectedFcs) && decompressed.length !== expectedFcs) {
      throw new Error(`Zstd frame content size mismatch at offset ${pos}`);
    }
    chunks.push(decompressed);
    pos = cursor;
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
      windowsHide: true,
      timeout: 30_000,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
}
