#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { collectSessionsAndIncidents } from "./collect/collector.js";
import { runDoctor } from "./commands/doctor.js";
import {
  applyProjectReview,
  disableProject,
  enableProject,
  getProjectStatus,
  listProjects,
  rollbackProject,
  uninstallProject,
} from "./commands/project.js";
import { recordMistake } from "./commands/record-mistake.js";
import {
  createDefaultConfig,
  loadConfig,
  parseRunnerSpec,
  saveConfig,
  setConfigByDotPath,
  setConfigValue,
} from "./config.js";
import { evaluateVersionEfficacy } from "./evolve/eval.js";
import { runEvolve, runScopedEvolve } from "./evolve/evolver.js";
import { lintPack } from "./pack/lint.js";
import { rollbackPack } from "./pack/publish.js";
import { expandTilde, resolvePaths } from "./paths.js";
import { installScheduler, uninstallScheduler } from "./sync/scheduler.js";
import { subscribePack, syncNow } from "./sync/syncer.js";
import { uninstallTargets } from "./sync/targets.js";
import type { EvolutionScope } from "./types.js";
import { isValidDateString } from "./utils/time.js";

interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

/** `--flag=false` / `--flag=0` mean boolean false ( likewise true/1 ). */
function parseFlagValue(raw: string): string | boolean {
  if (raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  return raw;
}

function parseArgs(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const projectBooleans = new Set(["claude-rules", "skills", "keep-config", "remove-private"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      const key = eq === -1 ? body : body.slice(0, eq);
      // --no-<flag> is an explicit boolean false for <flag>.
      if (key.startsWith("no-") && key.length > 3) {
        flags[key.slice(3)] = false;
        continue;
      }
      if (eq !== -1) {
        flags[key] = parseFlagValue(body.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (positional[0] === "project" && projectBooleans.has(key)) {
          if (next !== undefined && /^(true|false|0|1)$/.test(next)) {
            flags[key] = parseFlagValue(next);
            i++;
          } else {
            flags[key] = true;
          }
        } else if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp(): void {
  process.stdout.write(`agent-evolver — Cross-agent self-evolution & methodology sync CLI

Usage:
  agent-evolver <command> [options]
  agent-evolver --version | -v          Print the package version

Commands:
  init                                Initialize ~/.agent-evolver, config, and OS scheduler
       [--no-scheduler] [--force]
  config [show] [--set k=v]           View or modify configuration
         [--set-runner adapter/model] Configure single primary runner (and optional --set-fallback / --set-reviewer)
         [--sources a,b,c] [--targets a,b,c] Shortcut list updates
  subscribe <pack-path-or-git-url>    Subscribe to a methodology-pack repo and sync now
            [--no-scheduler]          (installs the OS scheduler by default)
  sync [--if-stale] [--no-pull]       Sync CORE.md and skills to enabled targets
       [--project <dir>] [--quiet] [--force]
  doctor                              Inspect environment, pack lint, sync health, scheduler, and dedup
  uninstall [--keep-config]           Remove managed rules, skills, hooks, and scheduler timers
  collect [--since <ISO-date>]        Collect incremental redacted incidents and stitch Task Arcs
          [--dry-run]
  eval [--date <YYYY-MM-DD>]          Evaluate version efficacy and check rollback thresholds
  evolve [--mode daily|weekly]        Run collect -> eval -> single-runner retro -> lint -> publish
         [--runner adapter/model] [--dry-run] [--force] [--date <YYYY-MM-DD>]
         [--scope global|project|all] [--project <dir>]
  project enable [dir] [--name <name>] [--publish-mode review|auto]
                 [--claude-rules] [--skills=false|--no-skills]
  project disable [dir]              Disable collection and evolution for a registered project
  project list                       List registered projects and private pack status
  project status [dir]               Inspect the charter, snapshots, reviews, and scorecard
  project apply [dir] [--review <path>]
  project rollback [dir] [--to <version>] [--reason <msg>]
  project uninstall [dir] [--keep-config] [--remove-private]
  lint [pack-dir]                     Validate pack budgets, schema, SKILL frontmatter, and zero leakage
  rollback [--to <tag>] --reason <m>  Roll back pack to prior stable semver tag and sync
  record-mistake --summary <text>     Record a manual incident into today's evolution pool
                 [--severity high|normal] [--principle <ID>] [--source <name>]
                 [--scope global|project] [--project <dir>]

Project commands accept --project <dir> in place of [dir].

Boolean flags accept --flag, --flag=true/false, --flag=1/0, and --no-<flag>.
`);
}

function asString(val: string | boolean | undefined): string | undefined {
  return typeof val === "string" ? val : undefined;
}

function textFlag(flags: ParsedFlags["flags"], key: string): string | undefined {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error("--" + key + " requires a value");
  return value;
}

function oneOfFlag<T extends string>(flags: ParsedFlags["flags"], key: string, allowed: readonly T[]): T | undefined {
  const raw = flags[key];
  if (raw === undefined) return undefined;
  const value = allowed.find((item) => item === raw);
  if (!value) throw new Error("Invalid --" + key + ' "' + String(raw) + '": expected ' + allowed.join("|"));
  return value;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(import.meta.dirname, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof pkg.version === "string" && pkg.version.length > 0
      ? pkg.version
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const VALID_SOURCE_NAMES: ReadonlySet<string> = new Set([
  "claude",
  "antigravity",
  "dsh",
  "opencode",
  "codex",
]);
const VALID_TARGET_NAMES: ReadonlySet<string> = new Set([
  "claude",
  "antigravity",
  "dsh",
  "opencode",
  "codex",
  "shared-agents",
]);

function validateCsvNames(csv: string, allowed: ReadonlySet<string>, flag: string): void {
  for (const item of csv.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!allowed.has(item)) {
      throw new Error(
        `Unknown name "${item}" in ${flag}. Allowed: ${[...allowed].join(", ")}`
      );
    }
  }
}

function validateDateFlag(flags: Record<string, string | boolean>): string | undefined {
  const date = asString(flags.date);
  if (date !== undefined && !isValidDateString(date)) {
    throw new Error(`Invalid --date "${date}": expected a real YYYY-MM-DD calendar date`);
  }
  return date;
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  // --version / -v takes priority over help and any subcommand.
  if (flags.version) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }
  if (!cmd || flags.help) {
    printHelp();
    return;
  }

  const paths = resolvePaths();
  let config = loadConfig(paths);

  switch (cmd) {
    case "init": {
      if (!fs.existsSync(paths.configFile) || flags.force) {
        config = createDefaultConfig(paths);
        saveConfig(paths, config);
      }
      let schedInfo = "skipped (--no-scheduler)";
      if (flags.scheduler !== false) {
        const res = installScheduler(config, paths);
        schedInfo = `${res.backend} (${res.filesWritten.length || res.cronLines.length || res.tasks?.length || 0} entries)`;
        if (res.warnings.length > 0) {
          process.stderr.write(res.warnings.map((w) => `Warning: ${w}`).join("\n") + "\n");
        }
      }
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            evolverHome: paths.evolverHome,
            configFile: paths.configFile,
            sources: config.sources.enabled,
            targets: config.targets.enabled,
            runner: config.runner.primary,
            scheduler: schedInfo,
          },
          null,
          2
        ) + "\n"
      );
      return;
    }

    case "config": {
      const sub = positional[1];
      let mutated = false;
      const setRunner = asString(flags["set-runner"]);
      if (setRunner) {
        config.runner.primary = parseRunnerSpec(setRunner, config.runner.primary);
        mutated = true;
      }
      const setFallback = asString(flags["set-fallback"]);
      if (setFallback) {
        config.runner.fallback =
          setFallback === "null"
            ? null
            : parseRunnerSpec(setFallback, config.runner.fallback);
        mutated = true;
      }
      const setReviewer = asString(flags["set-reviewer"]);
      if (setReviewer) {
        config.runner.reviewer =
          setReviewer === "null"
            ? null
            : parseRunnerSpec(setReviewer, config.runner.reviewer);
        mutated = true;
      }
      const sourcesCsv = asString(flags.sources);
      if (sourcesCsv !== undefined) {
        validateCsvNames(sourcesCsv, VALID_SOURCE_NAMES, "--sources");
        config = setConfigValue(config, "sources.enabled", sourcesCsv);
        mutated = true;
      }
      const targetsCsv = asString(flags.targets);
      if (targetsCsv !== undefined) {
        validateCsvNames(targetsCsv, VALID_TARGET_NAMES, "--targets");
        config = setConfigValue(config, "targets.enabled", targetsCsv);
        mutated = true;
      }
      const setExpr = asString(flags.set);
      if (setExpr) {
        const eq = setExpr.indexOf("=");
        if (eq <= 0) throw new Error("--set requires key=value format");
        config = setConfigByDotPath(config, setExpr.slice(0, eq), setExpr.slice(eq + 1));
        mutated = true;
      }
      if (mutated || sub === "save") {
        saveConfig(paths, config);
      }
      process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
      return;
    }

    case "subscribe": {
      const src = positional[1];
      if (!src) throw new Error("subscribe requires <pack-path-or-git-url>");
      const res = subscribePack(src, config, paths);
      let scheduler: unknown = "skipped (--no-scheduler)";
      if (flags.scheduler !== false) {
        const sched = installScheduler(config, paths);
        scheduler = {
          backend: sched.backend,
          filesWritten: sched.filesWritten,
          cronLines: sched.cronLines,
          warnings: sched.warnings,
        };
        if (sched.warnings.length > 0) {
          process.stderr.write(sched.warnings.map((w) => `Warning: ${w}`).join("\n") + "\n");
        }
      }
      process.stdout.write(`${JSON.stringify({ ...res, scheduler }, null, 2)}\n`);
      return;
    }

    case "sync": {
      const res = syncNow(config, paths, {
        ifStale: Boolean(flags["if-stale"]),
        noPull: flags.pull === false,
        projectDir: asString(flags.project),
        quiet: Boolean(flags.quiet),
        force: Boolean(flags.force),
      });
      if (!flags.quiet) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      }
      return;
    }

    case "doctor": {
      const report = await runDoctor(config, paths);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (!report.ok) process.exitCode = 1;
      return;
    }

    case "uninstall": {
      const tgt = uninstallTargets(paths);
      const sched = uninstallScheduler(paths);
      if (!flags["keep-config"] && fs.existsSync(paths.configFile)) {
        fs.rmSync(paths.configFile, { force: true });
      }
      process.stdout.write(
        `${JSON.stringify({ ok: true, ...tgt, ...sched }, null, 2)}\n`
      );
      return;
    }

    case "collect": {
      const summary = await collectSessionsAndIncidents(config, paths, {
        since: asString(flags.since),
        dryRun: Boolean(flags["dry-run"]),
        ignoreWatermarks: Boolean(flags["ignore-watermarks"]),
      });
      process.stdout.write(
        `${JSON.stringify(
          {
            sessionsCollected: summary.sessionsCollected,
            arcsStitched: summary.arcsStitched,
            incidentsCreated: summary.incidentsCreated,
            bySource: summary.bySource,
            dryRun: Boolean(flags["dry-run"]),
          },
          null,
          2
        )}\n`
      );
      return;
    }

    case "eval": {
      const date = validateDateFlag(flags);
      const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
      const scorecard = evaluateVersionEfficacy({
        config,
        paths,
        packDir,
        date,
      });
      process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
      return;
    }

    case "project": {
      const sub = positional[1];
      const flaggedDir = textFlag(flags, "project");
      const positionalDir = positional[2];
      if (positional.length > 3 || (flaggedDir && positionalDir)) {
        throw new Error("Supply a single project directory as [dir] or --project <dir>");
      }
      const dir = flaggedDir ?? positionalDir;
      let result: unknown;
      switch (sub) {
        case "enable": {
          const { config: _updatedConfig, ...enabled } = enableProject(config, paths, {
            dir,
            name: textFlag(flags, "name"),
            publishMode: oneOfFlag(flags, "publish-mode", ["review", "auto"]),
            syncClaudeProjectRules: typeof flags["claude-rules"] === "boolean" ? flags["claude-rules"] : undefined,
            syncSkills: typeof flags.skills === "boolean" ? flags.skills : undefined,
          });
          result = enabled;
          break;
        }
        case "disable":
          result = disableProject(config, paths, dir);
          break;
        case "list":
          if (dir) throw new Error("Usage: agent-evolver project list (no directory)");
          result = listProjects(config, paths);
          break;
        case "status":
          result = getProjectStatus(config, paths, dir);
          break;
        case "apply":
          result = applyProjectReview(config, paths, { dirOrId: dir, reviewPath: textFlag(flags, "review") });
          break;
        case "rollback":
          result = rollbackProject(config, paths, { dirOrId: dir, toVersion: textFlag(flags, "to"), reason: textFlag(flags, "reason") });
          break;
        case "uninstall":
          result = uninstallProject(config, paths, {
            dirOrId: dir, keepConfig: flags["keep-config"] === true, removePrivate: flags["remove-private"] === true,
          });
          break;
        default:
          throw new Error("Usage: agent-evolver project <enable|disable|list|status|apply|rollback|uninstall> [dir] [options]");
      }
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return;
    }

    case "evolve": {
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
      if (effectiveScope === "global" && !projectDir) {
        const res = await runEvolve(config, paths, options);
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
        if (res.action === "lint_rejected") process.exitCode = 1;
      } else {
        const res = await runScopedEvolve(config, paths, { ...options, scope: effectiveScope, projectDir });
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
        if (!res.ok) process.exitCode = 1;
      }
      return;
    }

    case "lint": {
      const targetDir = positional[1]
        ? path.resolve(positional[1])
        : expandTilde(config.pack.localRepo, paths.homeDir);
      const res = lintPack(targetDir, {
        extraDenylist: config.redaction.denylistPatterns,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (!res.ok) process.exitCode = 1;
      return;
    }

    case "rollback": {
      const packDir = expandTilde(config.pack.localRepo, paths.homeDir);
      const reason = asString(flags.reason) ?? "Manual rollback requested via CLI";
      const rb = rollbackPack(packDir, {
        toTag: asString(flags.to),
        reason,
        autoGitCommitTag: config.publish.autoGitCommitTag,
        autoGitPush: config.publish.autoGitPush,
        extraDenylist: config.redaction.denylistPatterns,
      });
      const synced = syncNow(config, paths, { noPull: true });
      process.stdout.write(`${JSON.stringify({ rollback: rb, synced }, null, 2)}\n`);
      return;
    }

    case "record-mistake": {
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
      return;
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run 'agent-evolver --help' for usage.`);
  }
}

main().catch((err) => {
  process.stderr.write(`Error: ${(err as Error).message}\n`);
  process.exitCode = 1;
});
