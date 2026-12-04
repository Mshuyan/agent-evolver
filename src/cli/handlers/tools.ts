import { runPipelineAudit } from "../../commands/audit.js";
import { runDoctor } from "../../commands/doctor.js";
import {
  applyProjectReview,
  disableProject,
  enableProject,
  getProjectStatus,
  listProjects,
  rollbackProject,
  uninstallProject,
} from "../../commands/project.js";
import { recordMistake } from "../../commands/record-mistake.js";
import { loadConfig } from "../../config.js";
import { withPackReconcileLock } from "../../sync/reconcile.js";
import { asString, oneOfFlag, optionalBooleanFlag, rejectUnsupportedDryRun, textFlag } from "../args.js";
import type { CliContext } from "../context.js";

export async function audit({ config, paths, flags }: CliContext): Promise<void> {
  const report = await runPipelineAudit(config, paths, {
    since: asString(flags.since), date: asString(flags.date),
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (!report.ok) process.exitCode = 1;
}

export async function doctor({ config, paths }: CliContext): Promise<void> {
  const report = await runDoctor(config, paths);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) process.exitCode = 1;
}

export async function project({ positional, flags, config, paths, logRun }: CliContext): Promise<void> {
  const sub = positional[1];
  const mutating = sub !== undefined && ["enable", "disable", "apply", "rollback", "uninstall"].includes(sub)
    && !(sub === "rollback" && flags.preview === true);
  if (mutating) rejectUnsupportedDryRun(flags, "project " + sub);
  const flaggedDir = textFlag(flags, "project");
  const positionalDir = positional[2];
  if (positional.length > 3 || (flaggedDir && positionalDir)) {
    throw new Error("Supply a single project directory as [dir] or --project <dir>");
  }
  const dir = flaggedDir ?? positionalDir;
  const execute = (config: CliContext["config"]) => {
    switch (sub) {
      case "enable": {
        const { config: _updatedConfig, ...enabled } = enableProject(config, paths, {
          dir,
          name: textFlag(flags, "name"),
          publishMode: oneOfFlag(flags, "publish-mode", ["review", "auto"]),
          syncClaudeProjectRules: optionalBooleanFlag(flags, "claude-rules"),
          syncSkills: optionalBooleanFlag(flags, "skills"),
          keepDefaultScope: flags["keep-default-scope"] === true,
        });
        return enabled;
      }
      case "disable":
        return disableProject(config, paths, dir);
      case "list":
        if (dir) throw new Error("Usage: agent-evolver project list (no directory)");
        return listProjects(config, paths);
      case "status":
        return getProjectStatus(config, paths, dir);
      case "apply":
        return applyProjectReview(config, paths, { dirOrId: dir, reviewPath: textFlag(flags, "review"), expectedDigest: textFlag(flags, "digest") });
      case "rollback":
        return rollbackProject(config, paths, { dirOrId: dir, toVersion: textFlag(flags, "to"),
          revertVersion: textFlag(flags, "revert"), preview: flags.preview === true, expectedPreview: textFlag(flags, "expect-preview"),
          reason: textFlag(flags, "reason") });
      case "uninstall":
        return uninstallProject(config, paths, {
          dirOrId: dir, keepConfig: flags["keep-config"] === true, removePrivate: flags["remove-private"] === true,
        });
      default:
        throw new Error("Usage: agent-evolver project <enable|disable|list|status|apply|rollback|uninstall> [dir] [options]");
    }
  };
  const writesConfig = sub === "enable" || sub === "disable" || (sub === "uninstall" && flags["keep-config"] !== true);
  const run = () => writesConfig ? withPackReconcileLock<Awaited<ReturnType<typeof execute>>>(
    paths, () => execute(loadConfig(paths)),
  ) : execute(config);
  const result = mutating ? await logRun("project", { action: sub, scope: "project" }, async (log) => {
    const result = await run();
    if (sub === "rollback" && result && "pending" in result && result.pending) {
      log.status = "warn";
      log.summary = "Project rollback pending automatic retry";
    }
    return result;
  }) : await run();
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

export function recordMistakeCommand({ flags, config, paths }: CliContext): void {
  rejectUnsupportedDryRun(flags, "record-mistake");
  const summary = asString(flags.summary);
  if (!summary) throw new Error("record-mistake requires --summary <text>");
  const sevRaw = asString(flags.severity);
  if (sevRaw !== undefined && sevRaw !== "normal" && sevRaw !== "high") {
    throw new Error(`Invalid --severity "${sevRaw}": expected "normal" or "high"`);
  }
  const inc = recordMistake({
    config,
    paths,
    summary,
    severity: sevRaw as "normal" | "high" | undefined,
    suspectedPrincipleId: asString(flags.principle),
    sessionId: asString(flags["session-id"]),
    context: asString(flags.context),
    source: asString(flags.source),
    scope: oneOfFlag(flags, "scope", ["global", "project"]),
    projectDir: textFlag(flags, "project"),
  });
  process.stdout.write(`${JSON.stringify(inc, null, 2)}\n`);
}
