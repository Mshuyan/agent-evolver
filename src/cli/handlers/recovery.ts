import fs from "node:fs";
import path from "node:path";
import { expandTilde } from "../../paths.js";
import { withPackReconcileLock } from "../../sync/reconcile.js";
import { listPackRecoveries } from "../../sync/recovery.js";
import { syncWithReconciliation } from "../../sync/syncer.js";
import { copyTreePreservingLinks, readJson } from "../../utils/fs.js";
import { isGitRepo } from "../../utils/git.js";
import { rejectUnsupportedDryRun } from "../args.js";
import type { CliContext } from "../context.js";

export async function recovery({ config, paths, flags, positional, cliEntryPath }: CliContext): Promise<void> {
  const [, action, id, output] = positional;
  const local = expandTilde(config.pack.localRepo, paths.homeDir);
  const directoryRoot = path.join(paths.privateDir, "recovery");
  const directoryId = /^(\d{13})-connection-[0-9a-f-]{36}$/;
  const directorySnapshot = (name: string) => {
    const match = directoryId.exec(name);
    if (!match) return;
    const root = path.join(directoryRoot, name);
    const pack = path.join(root, "pack");
    if (![directoryRoot, root, pack].every((dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())) return;
    const record = readJson<{ id?: string; reason?: string }>(path.join(root, "snapshot.json"), {});
    if (record?.id !== name || record.reason !== "rule-source-connection") return;
    return { pack, id: name, kind: "directory" as const, reason: record.reason,
      createdAt: new Date(Number(match[1])).toISOString(), files: [] };
  };
  if (action === "list" && !id) {
    const git = isGitRepo(local) ? listPackRecoveries(local) : [];
    const directory = fs.lstatSync(directoryRoot, { throwIfNoEntry: false })?.isDirectory()
      ? fs.readdirSync(directoryRoot).flatMap((name) => {
          const item = directorySnapshot(name);
          if (!item) return [];
          const { pack: _pack, ...publicFields } = item;
          return [publicFields];
        }) : [];
    const snapshots = [...git, ...directory].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    process.stdout.write(flags.json ? JSON.stringify({ snapshots }, null, 2) + "\n" :
      snapshots.length ? snapshots.map((entry) => [entry.id, entry.createdAt, entry.reason,
        "kind" in entry ? "recovery export <id> <directory>" : entry.files.join(", ")].join("\t")).join("\n") + "\n"
        : "没有本地 Git 恢复快照。\n");
    return;
  }
  if (action === "export" && id && output && positional.length === 4) {
    rejectUnsupportedDryRun(flags, "recovery export");
    await withPackReconcileLock(paths, () => {
      const snapshot = directorySnapshot(id);
      if (!snapshot) throw new Error("Unknown directory recovery snapshot");
      const requested = path.resolve(output);
      const destination = path.join(fs.realpathSync(path.dirname(requested)), path.basename(requested));
      const contains = (parent: string) => {
        const relative = path.relative(parent, destination);
        return !relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
      };
      const protectedPaths = [paths.evolverHome, local].filter((dir) => fs.existsSync(dir)).map((dir) => fs.realpathSync(dir));
      if (protectedPaths.some(contains)) throw new Error("Choose a new directory outside active or private rule state");
      fs.mkdirSync(destination);
      copyTreePreservingLinks(snapshot.pack, destination);
      process.stdout.write(JSON.stringify({ id, directory: destination, exported: true }, null, 2) + "\n");
    });
    return;
  }
  if (action !== "restore" || !id || positional.length !== 3) throw new Error("Usage: agent-evolver recovery list [--json] | restore <id> | export <id> <directory>");
  rejectUnsupportedDryRun(flags, "recovery restore");
  if (directorySnapshot(id)) throw new Error("Export this directory snapshot with 'recovery export <id> <directory>' to preserve the current repository");
  if (!isGitRepo(local)) throw new Error("No local Git pack with recovery snapshots");
  const synced = await syncWithReconciliation(config, paths, { cliEntryPath }, { push: true, reason: "recovery restore", restoreId: id });
  process.stdout.write(JSON.stringify(synced, null, 2) + "\n");
  if (synced.reconcile?.status === "failed" || synced.incompleteTargets.length) process.exitCode = 1;
}
