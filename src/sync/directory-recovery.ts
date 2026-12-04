import fs from "node:fs";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import { copyTreePreservingLinks, ensureDir, readJson, writeJsonAtomic } from "../utils/fs.js";

const reason = "rule-source-connection";
const shortId = /^s-([0-9a-z]{8})-[a-z0-9]{6}$/i;
const oldId = /^(\d{13})-connection-[0-9a-f-]{36}$/;
const overlaps = (from: string, to: string) => {
  const relative = path.relative(from, to);
  return !relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
};

export const ruleDirectoryRecoveryRoot = (paths: EvolverPaths) => path.join(paths.privateDir, "recovery");

export function snapshotRuleDirectory(localRepo: string, paths: EvolverPaths, incoming?: string): string {
  const physicalRepo = fs.realpathSync(localRepo);
  ensureDir(paths.privateDir);
  const physicalPrivate = fs.realpathSync(paths.privateDir);
  if (overlaps(physicalRepo, physicalPrivate) || overlaps(physicalPrivate, physicalRepo)) {
    throw new Error("Rule repository overlaps its recovery directory");
  }
  const root = ruleDirectoryRecoveryRoot(paths);
  ensureDir(root);
  if (!fs.lstatSync(root).isDirectory()) throw new Error("Rule recovery root must be a real directory");
  // mkdtemp reserves a short unique name even if snapshots share a timestamp.
  const backup = fs.mkdtempSync(path.join(root, "s-" + Date.now().toString(36).padStart(8, "0") + "-"));
  const id = path.basename(backup);
  copyTreePreservingLinks(localRepo, path.join(backup, "pack"));
  if (incoming) copyTreePreservingLinks(incoming, path.join(backup, "comparison"));
  writeJsonAtomic(path.join(backup, "snapshot.json"), { id, reason });
  return id;
}

export function readRuleDirectorySnapshot(paths: EvolverPaths, id: string) {
  const compact = shortId.exec(id);
  const old = oldId.exec(id);
  if (!compact && !old) return;
  const directoryRoot = ruleDirectoryRecoveryRoot(paths);
  const root = path.join(directoryRoot, id);
  const pack = path.join(root, "pack");
  if (![directoryRoot, root, pack].every((dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())) return;
  const record = readJson<{ id?: string; reason?: string }>(path.join(root, "snapshot.json"), {});
  if (record?.id !== id || record.reason !== reason) return;
  const timestamp = compact ? Number.parseInt(compact[1]!, 36) : Number(old![1]);
  return { pack, id, kind: "directory" as const, reason, createdAt: new Date(timestamp).toISOString(), files: [] };
}
