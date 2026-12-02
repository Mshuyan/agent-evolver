import crypto from "node:crypto";
import { isPosixExecutableFile } from "../utils/platform.js";
import fs from "node:fs";
import path from "node:path";
import type { ReviewContentBinding } from "../types.js";

export function sha256(bytes: string | Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** Hash framed records in byte-independent path order. Never follow links. */
export function fingerprintPackTree(root: string, opts?: { includeGit?: boolean; includeExecutable?: boolean }): string {
  const files: Array<[string, string, string]> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!opts?.includeGit && entry.name === ".git") continue;
      const file = path.join(dir, entry.name);
      const relative = path.relative(root, file).split(path.sep).join("/");
      if (entry.isDirectory()) walk(file);
      else if (entry.isSymbolicLink()) files.push([relative, "link", sha256(fs.readlinkSync(file))]);
      else if (entry.isFile()) {
        const executable = opts?.includeExecutable && isPosixExecutableFile(file);
        files.push([relative, executable ? "executable" : "file", sha256(fs.readFileSync(file))]);
      }
      else throw new Error("Unsupported pack entry: " + relative);
    }
  };
  walk(root);
  files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return sha256(JSON.stringify(files));
}

export function fingerprintReviewBundle(dir: string): string {
  return fingerprintPackTree(dir, { includeGit: true });
}

export function reviewArtifactStem(dir: string, stem: string, digest: string): string {
  const free = (name: string) =>
    ["", ".json", ".md"].every((suffix) => {
      try { fs.lstatSync(path.join(dir, name + suffix)); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
    });
  if (free(stem)) return stem;
  const bound = stem + "-" + digest.slice(0, 8);
  if (free(bound)) return bound;
  for (let i = 2; ; i++) if (free(bound + "-" + i)) return bound + "-" + i;
}

export function verifyReviewContent(record: Partial<ReviewContentBinding>, bundle: string, expectedDigest?: string): void {
  if (![record.contentSha256, record.baseFingerprint].every((value) =>
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) || typeof record.baseVersion !== "string") {
    throw new Error("Review is missing its content or base binding. Generate a new review.");
  }
  if (expectedDigest !== undefined && expectedDigest !== record.contentSha256) {
    throw new Error("Expected review digest does not match the selected review");
  }
  if (fingerprintReviewBundle(bundle) !== record.contentSha256) {
    throw new Error("Review bundle content changed since staging");
  }
}
