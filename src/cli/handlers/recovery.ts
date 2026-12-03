import { expandTilde } from "../../paths.js";
import { listPackRecoveries } from "../../sync/recovery.js";
import { syncWithReconciliation } from "../../sync/syncer.js";
import { isGitRepo } from "../../utils/git.js";
import { rejectUnsupportedDryRun } from "../args.js";
import type { CliContext } from "../context.js";

export async function recovery({ config, paths, flags, positional, cliEntryPath }: CliContext): Promise<void> {
  const [, action, id] = positional;
  const local = expandTilde(config.pack.localRepo, paths.homeDir);
  if (action === "list" && !id) {
    const snapshots = isGitRepo(local) ? listPackRecoveries(local) : [];
    process.stdout.write(flags.json ? JSON.stringify({ snapshots }, null, 2) + "\n" :
      snapshots.length ? snapshots.map((entry) => [entry.id, entry.createdAt, entry.reason, entry.files.join(", ")].join("\t")).join("\n") + "\n"
        : "没有本地 Git 恢复快照。\n");
    return;
  }
  if (action !== "restore" || !id || positional.length !== 3) throw new Error("Usage: agent-evolver recovery list [--json] | restore <id>");
  rejectUnsupportedDryRun(flags, "recovery restore");
  if (!isGitRepo(local)) throw new Error("No local Git pack with recovery snapshots");
  const synced = await syncWithReconciliation(config, paths, { cliEntryPath }, { push: true, reason: "recovery restore", restoreId: id });
  process.stdout.write(JSON.stringify(synced, null, 2) + "\n");
  if (synced.reconcile?.status === "failed" || synced.incompleteTargets.length) process.exitCode = 1;
}
