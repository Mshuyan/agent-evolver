import path from "node:path";
import { collectSessionsAndIncidents } from "../../collect/collector.js";
import { findRegisteredProject } from "../../commands/project.js";
import { getGlobalDenylistPatterns, parseRunnerSpec } from "../../config.js";
import { evaluateVersionEfficacy } from "../../evolve/eval.js";
import { applyGlobalReview, inspectGlobalPack, listGlobalReviews, runEvolve, runScopedEvolve } from "../../evolve/evolver.js";
import { describeEvolutionFailure, renderEvolutionReport, type ReportRun } from "../../evolve/report-content.js";
import { writeReport } from "../../evolve/reports.js";
import { pruneRetros } from "../../evolve/retros.js";
import { lintPack } from "../../pack/lint.js";
import { inspectRuleRemote, requireRuleRemote, ruleGitEnv } from "../../pack/git-transport.js";
import { previewPackRollback } from "../../pack/publish.js";
import { expandTilde, resolveProjectPrivatePaths, resolveProjectRepoPaths } from "../../paths.js";
import { pushAppliedRollback, reconcilePublishedPack, withPackWriteLockAsync } from "../../sync/syncer.js";
import { rollbackRulePackLocked } from "../../sync/rollback-decision.js";
import type { EvolutionScope } from "../../types.js";
import { gitLsRemoteTags, parseSemverTuple, resolveGitRemote, runGit } from "../../utils/git.js";
import { readRunLogs } from "../../utils/run-log.js";
import { formatDateInTimezone } from "../../utils/time.js";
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

export async function evolve(context: CliContext): Promise<void> {
  const { flags, config, paths, trigger, warn } = context;
  const run: ReportRun = {
    mode: flags.mode === "weekly" ? "weekly" : "daily",
    scope: flags.scope === "all" || flags.scope === "project" || flags.scope === "global"
      ? flags.scope : config.projects?.defaultScope ?? "global",
    trigger, timezone: config.schedule.timezone, createdAt: new Date(), version: null, projects: [],
  };
  try {
    await executeEvolve(context, run);
  } catch (error) {
    run.failure = describeEvolutionFailure(error);
    throw error;
  } finally {
    if (!flags["dry-run"]) {
      run.createdAt = new Date();
      try {
        writeReport(path.join(paths.privateDir, "reports"), renderEvolutionReport(run));
        const today = formatDateInTimezone(run.createdAt, run.timezone);
        pruneRetros(paths.retrosDir, today, paths.evolverHome);
        for (const project of config.projects?.registered ?? []) {
          pruneRetros(resolveProjectPrivatePaths(paths, project.id).retrosDir, today, paths.evolverHome);
        }
      } catch {
        // Do not replace a failed run's exception or make a completed publish appear to have failed.
        warn(["进化报告保存或清理未完成，不影响本次进化结果；下次正式进化会再次尝试保存报告。"]);
      }
    }
  }
}

async function executeEvolve({ flags, config, globalVersion, logRun, paths }: CliContext, report: ReportRun): Promise<void> {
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
    // Lets the daily-watermark bootstrap ignore historical --date replays.
    if (date) log.details = { explicitDate: true };
    if (effectiveScope === "global" && !projectDir) {
      const res = await runEvolve(config, paths, options);
      report.global = res;
      log.summary = "Evolution: " + res.action;
      if (res.action === "lint_rejected") {
        log.status = "error";
        process.exitCode = 1;
      } else if (res.action === "reviewer_rejected") {
        log.status = "warn";
      } else if (res.warnings?.length || res.push?.warnings.length) {
        log.status = "warn";
      } else if (res.action === "no_incidents") {
        log.status = "skipped";
      }
      return res;
    }
    const units: NonNullable<ReportRun["units"]> = [];
    report.units = units;
    const recordedUnits: Array<Record<string, unknown>> = [];
    log.details = { ...(date ? { explicitDate: true } : {}), units: recordedUnits };
    const res = await runScopedEvolve(config, paths, { ...options, scope: effectiveScope, projectDir,
      onProjectResult: (project) => report.projects.push(project),
      onUnitResult: (unit) => {
        units.push(unit);
        // Human labels are shown in the report, not copied into structured diagnostics.
        if (unit.unit === "project") {
          const { projectName: _name, ...safe } = unit;
          recordedUnits.push(safe);
        } else recordedUnits.push(unit);
      },
    });
    report.global = res.global;
    report.scopedStatus = res.status;
    report.push = res.push;
    log.details.scopedStatus = res.status;
    log.summary = "Scoped evolution " + res.status + " (" + res.units.filter((unit) => unit.status === "completed").length +
      " completed, " + res.units.filter((unit) => unit.status === "failed").length + " failed)";
    if (!res.ok) {
      log.status = "error";
      process.exitCode = 1;
    } else if (res.warnings?.length || res.global?.warnings?.length || res.global?.push?.warnings.length) {
      log.status = "warn";
    }
    return res;
  });
  report.version = version();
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
  const toTag = asString(flags.to);
  const revertTag = asString(flags.revert);
  if ((flags.to && !toTag) || (flags.revert && !revertTag)) throw new Error("Rollback selection requires a version");
  if (toTag && revertTag) throw new Error("--to and --revert select different rollback operations");
  const remote = config.pack.remoteUrl && resolveGitRemote(config.pack.remoteUrl);
  const checkRemoteBase = () => {
    if (!config.syncModel?.pull.enabled || !remote) return;
    const env = ruleGitEnv(remote, paths, config.pack.credentials);
    const probe = inspectRuleRemote(remote, config.pack.branch, env);
    if (probe.status === "empty") return;
    requireRuleRemote(probe);
    try { runGit(["merge-base", "--is-ancestor", probe.head, "HEAD"], { cwd: packDir }); }
    catch { throw new Error("Remote rules have not been incorporated; sync before rolling back"); }
    // A branch may have been fetched before the publisher confirmed its tag.
    // Read the advertised tags without importing or moving any local refs.
    const tags = gitLsRemoteTags(remote, packDir, true, env).flatMap(({ tag, hash, peeled }) => {
      const oid = peeled ?? hash;
      return parseSemverTuple(tag) && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid) ? [[tag, oid] as const] : [];
    });
    if (!tags.length) return;
    const input = [...new Set(tags.map(([, oid]) => oid))].join("\n") + "\n";
    const commits = new Set(runGit(["cat-file", "--batch-check=%(objectname) %(objecttype)"], { cwd: packDir, input })
      .split("\n").filter((line) => line.endsWith(" commit")).map((line) => line.split(" ")[0]));
    return new Map(tags.filter(([, oid]) => commits.has(oid)));
  };
  if (flags.preview === true) {
    if (!toTag || revertTag) throw new Error("Rollback preview requires --to <tag>");
    const remoteReleases = checkRemoteBase();
    process.stdout.write(JSON.stringify(previewPackRollback(packDir, toTag, remoteReleases), null, 2) + "\n");
    return;
  }
  const result = await logRun("rollback", { version: globalVersion }, async (log) => {
    const applied = await withPackWriteLockAsync(config, paths, async (sync) => {
      const remoteReleases = revertTag ? undefined : checkRemoteBase();
      const decision = await rollbackRulePackLocked(config, paths, {
        toTag,
        revertTag,
        expectedHead: asString(flags["expect-head"]),
        expectedPreview: asString(flags["expect-preview"]),
        reason,
        autoGitCommitTag: config.schemaVersion === 2 || config.publish.autoGitCommitTag,
        autoGitPush: config.publish.autoGitPush,
        deferPush: true,
        deferTag: config.schemaVersion === 2,
        branch: config.pack.branch,
        remote: config.pack.remoteUrl,
        remoteReleases,
        extraDenylist: getGlobalDenylistPatterns(config),
      });
      if ("pending" in decision) {
        log.status = "warn";
        log.summary = "Rollback pending automatic retry";
        return { ...decision, pushed: false };
      }
      const rb = decision.result;
      let synced;
      try { synced = sync({ noPull: true, cliEntryPath, force: true }); }
      catch (error) {
        if (config.schemaVersion !== 2) throw error;
        throw new Error("Rollback committed locally but application did not complete; no push attempted: " + (error as Error).message);
      }
      let pushed = false;
      if (!synced.incompleteTargets.length && (config.schemaVersion === 2 ||
          (config.publish.autoGitPush && config.publish.autoGitCommitTag))) {
        try {
          pushed = pushAppliedRollback(config, paths, rb.newTag);
        } catch (error) {
          if (config.schemaVersion === 1) {
            const denied = /pre-receive hook declined/i.test(String((error as { stderr?: unknown }).stderr ?? ""));
            throw new Error("Rollback applied locally; Git push failed" + (denied ? " (pre-receive hook declined)" : ""));
          }
          synced.warnings = [...(synced.warnings ?? []), "Rollback applied locally; ordinary Git push was not confirmed"];
        }
      }
      log.status = synced.warnings?.length || synced.incompleteTargets.length ? "warn" : "ok";
      log.versionAfter = rb.newVersion;
      return { rollback: rb, synced, pushed };
    });
    if (applied.synced && !applied.synced.incompleteTargets.length && config.schemaVersion === 2 && config.publish.autoGitPush) {
      const push = await reconcilePublishedPack(config, paths, { push: true, reason: "rollback" });
      if (push.warnings.length) log.status = "warn";
      return { ...applied, pushed: push.pushed, push };
    }
    return applied;
  });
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
