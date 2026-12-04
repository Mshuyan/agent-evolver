import fs from "node:fs";
import path from "node:path";
import { readJson } from "../utils/fs.js";
import { isValidDateString } from "../utils/time.js";

export interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | boolean>;
}

/** `--flag=false` / `--flag=0` mean boolean false ( likewise true/1 ). */
function parseFlagValue(raw: string): string | boolean {
  if (raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  return raw;
}

export function parseArgs(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const projectBooleans = new Set(["claude-rules", "skills", "keep-config", "remove-private", "keep-default-scope"]);
  const freeText = new Set(["summary", "context", "reason", "patch", "set", "name", "digest", "evolver-home"]);
  const textOptions = new Set([...freeText, "backend", "command", "limit", "review", "status", "trigger",
    "scope", "mode", "project", "publish-mode", "to", "revert", "expect-head", "expect-preview", "branch", "confirm", "role-choice",
    "severity", "principle", "session-id", "source",
    "since", "date", "runner", "set-runner", "set-fallback", "set-reviewer", "sources", "targets", "pack", "id"]);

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
        const value = body.slice(eq + 1);
        flags[key] = textOptions.has(key) ? value : parseFlagValue(value);
      } else {
        const next = argv[i + 1];
        if (key === "dry-run" || (positional[0] === "project" && projectBooleans.has(key))) {
          if (next !== undefined && /^(true|false|0|1)$/.test(next)) {
            flags[key] = parseFlagValue(next);
            i++;
          } else {
            flags[key] = true;
          }
        } else if (textOptions.has(key)) {
          if (next === undefined || next.startsWith("--") ||
              (next.startsWith("-") && !freeText.has(key) && !(key === "limit" && /^-\d+$/.test(next)))) {
            throw new Error("--" + key + " requires a value");
          }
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

export function printHelp(): void {
  process.stdout.write(`agent-evolver — Cross-agent self-evolution & methodology sync CLI

Usage:
  agent-evolver [--evolver-home <dir>] <command> [options]
  agent-evolver --version | -v          Print the package version

Commands:
  init                                Initialize ~/.agent-evolver, config, and OS scheduler
       [--seed-pack | --pack <source>] [--no-sync] [--no-scheduler] [--force] [--verify]
       --no-sync skips deployment after seeding; --pack subscribes and syncs.
  config [show] [--set k=v]           View or modify configuration
  config --capabilities               Report supported config capabilities without changing settings
  config --check-push                 Check Git push connectivity and authentication without updating the remote
  config --patch <json> --preview     Preview a transition to pull-only with local generation
         [--role-choice keep|overwrite --confirm <preview>]
         [--set-runner adapter/model] Configure single primary runner (and optional --set-fallback / --set-reviewer)
         [--sources a,b,c] [--targets a,b,c] Shortcut list updates
         [--patch <json>] [--reload-scheduler]
  subscribe <pack-path-or-git-url>    Connect and reconcile rules (active changes use --preview / --confirm)
            [--no-scheduler]          (installs the OS scheduler by default)
  sync [--if-stale] [--no-pull]       Sync CORE.md and skills to enabled targets
       [--project <dir>] [--quiet] [--force] [--dry-run]
  recovery list [--json]             List local rule pack recovery snapshots
  recovery restore <id>              Replay a saved rule pack and sync it
  recovery export <id> <directory>   Recover a saved checkout into a new directory
  credentials https <status|store|clear>       Store reads username/token JSON from private stdin only
  credentials ssh <status|generate|select|inspect-host|trust-host> [path-or-fingerprint]
  credentials test                             Check scoped Git fetch or push access
  scheduler <status|install|refresh-existing|uninstall> [--backend auto|systemd|cron|launchd|windows-task]
  logs [--limit <n>] [--command <cmd>] [--status <status>] [--trigger <trigger>]
  report [--list | --id <id>] [--limit <n>] [--json]  View evolution reports (last 30 days)
  review list                        List pending global pack reviews
  review apply [--review <path>] [--digest <sha256>]      Approve, publish, and sync a global pack review
  inspect                             Show global pack contents, reviews, candidates, and rollback tags
  audit [--since <date>] [--json]      Audit pipeline invariants without writing state
  doctor                              Inspect environment, pack lint, sync health, scheduler, and dedup
  uninstall                           Remove managed rules, skills, hooks, and scheduler timers
            [--keep-config | --delete-config] [--keep-data | --delete-data] [--purge]
                                       Keeps configuration and data unless explicitly deleted
  collect [--since <ISO-date>]        Collect incremental redacted incidents and stitch Task Arcs
          [--dry-run]
  eval [--date <YYYY-MM-DD>] [--dry-run]  Evaluate version efficacy and check rollback thresholds
  evolve [--mode daily|weekly]        Run collect -> eval -> single-runner retro -> lint -> publish
         [--runner adapter/model] [--dry-run] [--force] [--date <YYYY-MM-DD>]
         [--scope global|project|all] [--project <dir>]
  project enable [dir] [--name <name>] [--publish-mode review|auto]
                 [--claude-rules] [--skills=false|--no-skills] [--keep-default-scope]
  project disable [dir]              Disable collection and evolution for a registered project
  project list                       List registered projects and private pack status
  project status [dir]               Inspect the charter, snapshots, reviews, and scorecard
  project apply [dir] [--review <path>] [--digest <sha256>]
  project rollback [dir] [--revert <version> | --to <version> [--preview]] [--reason <msg>]
  project uninstall [dir] [--keep-config] [--remove-private]
  lint [pack-dir]                     Validate pack budgets, schema, SKILL frontmatter, and zero leakage
  rollback --revert <tag>            Undo one published rule change and sync
  rollback --to <tag> [--preview]    Restore a release or preview the publications this would undo
  record-mistake --summary <text>     Record a manual incident into today's evolution pool
                 [--severity high|normal] [--principle <ID>] [--source <name>]
                 [--scope global|project] [--project <dir>]

Project commands accept --project <dir> in place of [dir].
Logged commands accept --trigger cli|scheduler|paseo|hook. For logs it is a filter.

Boolean flags accept --flag, --flag=true/false, --flag=1/0, and --no-<flag>.
`);
}

export function asString(val: string | boolean | undefined): string | undefined {
  return typeof val === "string" ? val : undefined;
}

export function rejectUnsupportedDryRun(flags: ParsedFlags["flags"], label: string): void {
  if (flags["dry-run"]) throw new Error(`${label} does not support --dry-run`);
}

export function textFlag(flags: ParsedFlags["flags"], key: string): string | undefined {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error("--" + key + " requires a value");
  return value;
}

export function oneOfFlag<T extends string>(flags: ParsedFlags["flags"], key: string, allowed: readonly T[]): T | undefined {
  const raw = flags[key];
  if (raw === undefined) return undefined;
  const value = allowed.find((item) => item === raw);
  if (!value) throw new Error("Invalid --" + key + ' "' + String(raw) + '": expected ' + allowed.join("|"));
  return value;
}

export function readPackageVersion(cliEntryPath: string): string {
  try {
    const pkgPath = path.resolve(path.dirname(cliEntryPath), "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof pkg.version === "string" && pkg.version.length > 0
      ? pkg.version
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function validateCsvNames(csv: string, allowed: ReadonlySet<string>, flag: string): void {
  for (const item of csv.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!allowed.has(item)) {
      throw new Error(
        `Unknown name "${item}" in ${flag}. Allowed: ${[...allowed].join(", ")}`
      );
    }
  }
}

export function validateDateFlag(flags: Record<string, string | boolean>): string | undefined {
  const date = asString(flags.date);
  if (date !== undefined && !isValidDateString(date)) {
    throw new Error(`Invalid --date "${date}": expected a real YYYY-MM-DD calendar date`);
  }
  return date;
}

export function optionalBooleanFlag(flags: ParsedFlags["flags"], key: string): boolean | undefined {
  const value = flags[key];
  return typeof value === "boolean" ? value : undefined;
}

export function versionAt(manifestFile: string): string | null {
  const manifest = readJson<{ packVersion?: unknown } | null>(manifestFile, null);
  return typeof manifest?.packVersion === "string" ? manifest.packVersion : null;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function logErrorMessage(error: unknown): string {
  // execFileSync errors can embed original command arguments, including prompts.
  const e = error as { cmd?: unknown; spawnargs?: unknown; status?: unknown; code?: unknown } | null;
  if (e?.cmd || e?.spawnargs) {
    const reason = e.code ?? e.status;
    return "Child process failed" + (reason === undefined ? "" : " (" + String(reason) + ")");
  }
  return messageOf(error);
}
