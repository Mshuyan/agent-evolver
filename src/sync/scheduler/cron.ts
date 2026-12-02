import { execFileSync } from "node:child_process";
import type { EvolverPaths } from "../../paths.js";
import type { EvolverConfig } from "../../types.js";
import { DEFAULT_EXEC_TIMEOUT_MS, SCHEDULER_TRIGGER, errMessage, requireExecutor } from "./shared.js";
import type { SchedulerAdapter, SchedulerOptions, SchedulerResult } from "./types.js";

const CRON_BEGIN = "# AGENT-EVOLVER:BEGIN";
const CRON_END = "# AGENT-EVOLVER:END";

/**
 * Read the user crontab. ONLY the explicit "no crontab for <user>" condition
 * means "empty table". Any other failure (Permission denied, missing binary,
 * timeout, ...) must propagate so we never overwrite an unreadable crontab
 * with our block alone.
 */
function defaultCrontabRead(): string {
  try {
    return execFileSync("crontab", ["-l"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: DEFAULT_EXEC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
    const text = [
      typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? "",
      typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf8") ?? "",
      e.message ?? "",
    ].join("\n");
    if (text.includes("no crontab for")) return "";
    throw new Error(`Cannot safely read user crontab: ${errMessage(err)}`);
  }
}

function defaultCrontabWrite(content: string): void {
  execFileSync("crontab", ["-"], {
    windowsHide: true,
    input: content,
    encoding: "utf8",
    timeout: DEFAULT_EXEC_TIMEOUT_MS,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/**
 * Remove our managed cron block. A BEGIN marker without a matching END only
 * loses its own line — user cron entries after an orphan BEGIN are preserved.
 */
function stripCronBlock(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (trimmed === CRON_BEGIN) {
      let end = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const t = lines[j]!.trim();
        if (t === CRON_END) {
          end = j;
          break;
        }
        if (t === CRON_BEGIN) break; // nested/orphan BEGIN: stop searching
      }
      if (end !== -1) {
        i = end + 1; // drop the whole BEGIN..END block
        continue;
      }
      i++; // orphan BEGIN: drop only this line, keep everything after it
      continue;
    }
    if (trimmed === CRON_END) {
      i++; // stray END marker (ours): safe to drop
      continue;
    }
    out.push(lines[i]!);
    i++;
  }
  return out.join("\n").trim();
}

function buildCronLines(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string
): string[] {
  const envPrefix = `AGENT_EVOLVER_HOME='${paths.evolverHome}' AGENT_EVOLVER_TEST_HOME='${paths.homeDir}' TZ='${config.schedule.timezone}'`;
  const trigger = SCHEDULER_TRIGGER.join(" ");
  return [
    `${config.schedule.syncCron} ${envPrefix} '${process.execPath}' '${cliEntryPath}' sync --quiet ${trigger}`,
    `${config.schedule.dailyEvolveCron} ${envPrefix} '${process.execPath}' '${cliEntryPath}' evolve --mode daily ${trigger}`,
    `${config.schedule.weeklyEvolveCron} ${envPrefix} '${process.execPath}' '${cliEntryPath}' evolve --mode weekly ${trigger}`,
  ];
}

function installCron(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  opts: SchedulerOptions | undefined,
  warnings: string[]
): SchedulerResult {
  const readCron = requireExecutor(opts?.crontabRead, defaultCrontabRead, paths, opts, "crontab");
  const writeCron = requireExecutor(opts?.crontabWrite, defaultCrontabWrite, paths, opts, "crontab");

  const cronLines = buildCronLines(config, paths, cliEntryPath);
  // Throws on any read failure other than "no crontab for" — never clobber.
  const existing = readCron();
  const cleaned = stripCronBlock(existing);
  const block = [
    CRON_BEGIN,
    `CRON_TZ=${config.schedule.timezone}`,
    ...cronLines,
    CRON_END,
  ].join("\n");
  const nextCron = cleaned ? `${cleaned}\n${block}\n` : `${block}\n`;
  writeCron(nextCron);

  return { backend: "cron", filesWritten: [], cronLines, warnings };
}

function cronBlockJobCount(raw: string): number {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let inside = false;
  let count = 0;
  for (const line of lines) {
    const t = line.trim();
    if (t === CRON_BEGIN) {
      inside = true;
      continue;
    }
    if (t === CRON_END) {
      inside = false;
      continue;
    }
    if (inside && t.length > 0 && !t.startsWith("#") && !t.startsWith("CRON_TZ=")) count++;
  }
  return count;
}

export const cronAdapter = {
  backend: "cron",
  install: installCron,
  uninstall({ opts, allowHost }, result) {
    const readCron = opts?.crontabRead ?? (allowHost ? defaultCrontabRead : undefined);
    const writeCron = opts?.crontabWrite ?? (allowHost ? defaultCrontabWrite : undefined);
    if (readCron && writeCron) {
      try {
        const existing = readCron();
        if (existing.includes(CRON_BEGIN)) {
          const cleaned = stripCronBlock(existing);
          writeCron(cleaned ? `${cleaned}\n` : "");
          result.cronCleaned = true;
        }
      } catch {
        // Ignore if crontab unavailable/unreadable — never overwrite blindly.
      }
    }
  },
  inspect(config, { opts, allowHost }, details) {
    const readCron = opts?.crontabRead ?? (allowHost ? defaultCrontabRead : undefined);
    if (!readCron) return null;
    let raw: string;
    try {
      raw = readCron();
    } catch (err) {
      details.push(`crontab unreadable: ${errMessage(err)}`);
      return null;
    }
    if (!raw.includes(CRON_BEGIN)) return null;
    const jobs = cronBlockJobCount(raw);
    const hasTz = raw.includes(`CRON_TZ=${config.schedule.timezone}`);
    const hasEnd = raw.includes(CRON_END);
    const ok = jobs >= 3 && hasTz && hasEnd;
    details.push(
      `managed cron block present: ${jobs} job(s), CRON_TZ=${hasTz ? config.schedule.timezone : "missing"}, END marker=${hasEnd ? "present" : "MISSING"}`
    );
    return { ok, backend: "cron", details };
  },
} satisfies SchedulerAdapter;
