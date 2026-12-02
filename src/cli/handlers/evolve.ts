import path from "node:path";
import { collectSessionsAndIncidents } from "../../collect/collector.js";
import { findRegisteredProject } from "../../commands/project.js";
import { getGlobalDenylistPatterns, parseRunnerSpec } from "../../config.js";
import { evaluateVersionEfficacy } from "../../evolve/eval.js";
import { applyGlobalReview, inspectGlobalPack, listGlobalReviews, runEvolve, runScopedEvolve } from "../../evolve/evolver.js";
import { lintPack } from "../../pack/lint.js";
import { rollbackPack } from "../../pack/publish.js";
import { expandTilde, resolveProjectRepoPaths } from "../../paths.js";
import { withPackWriteLock } from "../../sync/syncer.js";
import type { EvolutionScope } from "../../types.js";
import { readRunLogs } from "../../utils/run-log.js";
import { asString, oneOfFlag, rejectUnsupportedDryRun, textFlag, validateDateFlag, versionAt } from "../args.js";
import type { CliContext } from "../context.js";

export async function collect({ flags, logRun, config, paths }: CliContext): Promise<void> {
  const dryRun = Boolean(flags["dry-run"]);
  const summary = await logRun("collect", { disabled: dryRun }, async (log) => {
    const collected = await collectSessionsAndIncidents(config, paths, {
      since: asString(flags.since),
      dryRun,
      ignoreWatermarks: Boolean(flags["ignore-watermarks"]),
    });
    log.summary = "Collected " + collected.sessionsCollected + " session(s) and " +
      collected.incidentsCreated + " incident(s)";
    if (collected.failedSources.length) {
      log.status = "warn";
      log.details = { failedSources: collected.failedSources };
    }
    return collected;
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        sessionsCollected: summary.sessionsCollected,
        arcsStitched: summary.arcsStitched,
        incidentsCreated: summary.incidentsCreated,
        bySource: summary.bySource,
        failedSources: summary.failedSources,
        dryRun,
      },
      null,
      2
    )}\n`
  );
}

export async function evaluate({ flags, logRun, config, paths }: CliContext): Promise<void> {
  const dryRun = Boolean(flags["dry-run"]);
  const date = validateDateFlag(flags);
  const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
  const scorecard = await logRun("eval", { disabled: dryRun }, (log) => {
    const evaluated = evaluateVersionEfficacy({ config, paths, packDir, date, dryRun });
    log.versionAfter = evaluated.activeVersion;
    log.status = evaluated.rollbackDecision.shouldRollback ? "warn" : "ok";
    log.summary = "Evaluated " + evaluated.totalSessionsScanned + " session(s)";
    return evaluated;
  });
  process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
}

export async function evolve({ flags, config, globalVersion, logRun, paths }: CliContext): Promise<void> {
  const modeRaw = asString(flags.mode) ?? "daily";
  if (modeRaw !== "daily" && modeRaw !== "weekly") {
    throw new Error(`Invalid --mode "${modeRaw}", expected daily or weekly`);
  }
  const date = validateDateFlag(flags);
  const runnerOverride = asString(flags.runner);
  if (runnerOverride) {
    config.runner.primary = parseRunnerSpec(runnerOverride, config.runner.primary);
  }
  const requestedScope: EvolutionScope | undefined = oneOfFlag(flags, "scope", ["global", "project", "all"]);
  const projectDir = textFlag(flags, "project");
  const effectiveScope = requestedScope ?? config.projects?.defaultScope ?? "global";
  const options = {
    mode: modeRaw,
    dryRun: Boolean(flags["dry-run"]),
    date,
    since: asString(flags.since),
    force: Boolean(flags.force),
  } satisfies Parameters<typeof runEvolve>[2];
  const version = () => {
    if (effectiveScope !== "project") return globalVersion();
    const enabled = (config.projects?.registered ?? []).filter((entry) => entry.enabled);
    const project = projectDir ? findRegisteredProject(config, projectDir) : enabled.length === 1 ? enabled[0] : undefined;
    return project ? versionAt(resolveProjectRepoPaths(project.rootPath).manifestFile) : null;
  };
  const result = await logRun("evolve", {
    disabled: options.dryRun, runtime: true, action: modeRaw, scope: effectiveScope, version,
  }, async (log) => {
    if (effectiveScope === "global" && !projectDir) {
      const res = await runEvolve(config, paths, options);
      log.summary = "Evolution: " + res.action;
      if (res.action === "lint_rejected") {
        log.status = "error";
        process.exitCode = 1;
      } else if (res.action === "reviewer_rejected") {
        log.status = "warn";
      } else if (res.action === "no_incidents") {
        log.status = "skipped";
      }
      return res;
    }
    const res = await runScopedEvolve(config, paths, { ...options, scope: effectiveScope, projectDir });
    log.summary = "Evolution processed " + res.projects.length + " project(s)" +
      (res.global ? " and the global pack (" + res.global.action + ")" : "");
    if (!res.ok) {
      log.status = "error";
      process.exitCode = 1;
    }
    return res;
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

export async function review({ positional, paths, flags, config, trigger }: CliContext): Promise<void> {
  const sub = positional[1];
  if (sub === "list") {
    process.stdout.write(JSON.stringify({ ok: true, pendingReviews: listGlobalReviews(paths) }, null, 2) + "\n");
  } else if (sub === "apply") {
    rejectUnsupportedDryRun(flags, "review apply");
    const result = await applyGlobalReview(config, paths, { reviewPath: textFlag(flags, "review"), expectedDigest: textFlag(flags, "digest"), trigger });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    throw new Error("Usage: agent-evolver review <list|apply> [--review <path>]");
  }
}

export function inspect({ config, paths }: CliContext): void {
  process.stdout.write(JSON.stringify(inspectGlobalPack(config, paths), null, 2) + "\n");
}

export async function rollback({ flags, config, paths, logRun, globalVersion, cliEntryPath }: CliContext): Promise<void> {
  rejectUnsupportedDryRun(flags, "rollback");
  const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
  const reason = asString(flags.reason) ?? "Manual rollback requested via CLI";
  const result = await logRun("rollback", { version: globalVersion }, (log) => withPackWriteLock(config, paths, (sync) => {
    const rb = rollbackPack(packDir, {
      toTag: asString(flags.to),
      reason,
      autoGitCommitTag: config.publish.autoGitCommitTag,
      autoGitPush: config.publish.autoGitPush,
      branch: config.pack.branch,
      remote: config.pack.remoteUrl,
      extraDenylist: getGlobalDenylistPatterns(config),
    });
    const synced = sync({ noPull: true, cliEntryPath, force: true });
    log.status = synced.warnings?.length ? "warn" : "ok";
    log.versionAfter = rb.newVersion;
    return { rollback: rb, synced };
  }));
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

export function lint({ positional, config, paths }: CliContext): void {
  const targetDir = positional[1]
    ? path.resolve(positional[1])
    : expandTilde(config.pack.localRepo, paths.homeDir);
  const res = lintPack(targetDir, {
    extraDenylist: getGlobalDenylistPatterns(config),
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (!res.ok) process.exitCode = 1;
}

export function logs({ flags, paths, trigger }: CliContext): void {
  const rawLimit = textFlag(flags, "limit");
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  if (rawLimit !== undefined && (!/^-?\d+$/.test(rawLimit) || !Number.isSafeInteger(limit))) {
    throw new Error("Invalid --limit: expected an integer");
  }
  const result = readRunLogs(paths, {
    limit, command: textFlag(flags, "command"), status: textFlag(flags, "status"),
    trigger: flags.trigger === undefined ? undefined : trigger,
  });
  process.stdout.write(JSON.stringify({ ok: true, logFile: paths.runsLogFile, ...result }, null, 2) + "\n");
}
