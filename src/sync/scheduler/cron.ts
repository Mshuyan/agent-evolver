import { execFileSync } from "node:child_process";
import type { EvolverPaths } from "../../paths.js";
import type { EvolverConfig } from "../../types.js";
import { DEFAULT_EXEC_TIMEOUT_MS, SCHEDULER_TRIGGER, errMessage, requireExecutor, schedulerRollback } from "./shared.js";
import { nativeScheduleExpressions, scheduleTimezone, selectedTask } from "./plan.js";
import { SCHEDULER_TASK_KINDS, type SchedulerAdapter, type SchedulerOptions, type SchedulerResult, type SchedulerTaskKind } from "./types.js";

const CRON_BEGIN = "# AGENT-EVOLVER:BEGIN";
const CRON_END = "# AGENT-EVOLVER:END";
const COMMANDS = ["sync --quiet", "evolve --mode daily", "evolve --mode weekly"] as const;
const CRON_TIME_FIELDS = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+/;

function requireCronTimezoneSupport(opts?: SchedulerOptions): void {
  let supported = opts?.cronTimeZoneSupported;
  if (supported === undefined && !opts?.crontabRead && !opts?.crontabWrite) {
    // Only recognize a provider whose daemon documents CRON_TZ. Accepting a
    // variable assignment in `crontab -l` alone says nothing about its effect.
    try {
      supported = /\bCronie\b/i.test(execFileSync("crontab", ["-V"], {
        encoding: "utf8", timeout: DEFAULT_EXEC_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
      }));
    } catch { supported = false; }
  }
  if (!supported) throw new Error("未确认本机 cron 支持 CRON_TZ，未将宿主时区当作配置时区");
}

function cronModelExpressions(config: EvolverConfig, kind: SchedulerTaskKind, opts?: SchedulerOptions): string[] {
  const parts = nativeScheduleExpressions(config, kind, opts);
  if (parts.some((expr) => !/^[\d*/,\-]+ +[\d*/,\-]+ +[\d*/,\-]+ +[a-z\d*/,\-]+ +[a-z\d*/,\-]+$/i.test(expr))) {
    throw new Error(`无效的 ${kind} cron 排程`);
  }
  return parts;
}

function parseCronBlock(raw: string, paths: EvolverPaths) {
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const starts = lines.flatMap((line, i) => line.trim() === CRON_BEGIN ? [i] : []);
  const ends = lines.flatMap((line, i) => line.trim() === CRON_END ? [i] : []);
  const jobs: Array<{ index: number; kind: SchedulerTaskKind; expression: string; enabled: boolean; zone: string | undefined }> = [];
  if (!starts.length && !ends.length) return { lines, newline, jobs, start: -1, end: -1 };
  const start = starts[0]!, end = ends[0]!;
  if (starts.length !== 1 || ends.length !== 1 || start >= end) throw new Error("无法安全识别已有的 cron 定时任务区块");
  let zone: string | undefined;
  for (let i = 0; i < end; i++) {
    const text = lines[i]!.trim();
    const zoneMatch = /^CRON_TZ\s*=\s*["']?([^\s"']+)["']?$/.exec(text);
    if (zoneMatch) zone = zoneMatch[1];
    if (i <= start) continue;
    const body = text.replace(/^#\s*/, "");
    const expression = CRON_TIME_FIELDS.exec(body)?.[1]?.replace(/\s+/g, " ");
    const command = COMMANDS.findIndex((cmd) => body.endsWith(" " + cmd) || body.endsWith(" " + cmd + " --trigger scheduler"));
    if (command < 0 || !expression || !/^[0-9*/,-]/.test(expression)) continue;
    const home = /\bAGENT_EVOLVER_HOME='([^']*)'/.exec(body)?.[1];
    if (home !== undefined && home !== paths.evolverHome) throw new Error("cron 定时任务区块属于其他数据目录，未修改");
    jobs.push({ index: i, kind: SCHEDULER_TASK_KINDS[command]!, expression, enabled: !text.startsWith("#"), zone });
  }
  return { lines, newline, jobs, start, end };
}

function installModelCron(config: EvolverConfig, paths: EvolverPaths, cliEntryPath: string, nodeExecPath: string, opts: SchedulerOptions | undefined,
  warnings: string[], existing: string, readCron: () => string, writeCron: (text: string) => void): SchedulerResult {
  const { lines, newline, jobs, start, end } = parseCronBlock(existing, paths);
  const kinds = SCHEDULER_TASK_KINDS.filter((kind) => selectedTask(config, kind, jobs.some((job) => job.kind === kind), opts));
  const cronLines: string[] = [];
  if (!kinds.length) return { backend: "cron", filesWritten: [], cronLines, warnings };
  requireCronTimezoneSupport(opts);
  const zone = scheduleTimezone(config);
  const quoted = (value: string) => `'${value.replaceAll("'", "'\\''").replaceAll("%", "\\%")}'`;
  const cmdPrefix = `AGENT_EVOLVER_HOME=${quoted(paths.evolverHome)} AGENT_EVOLVER_TEST_HOME=${quoted(paths.homeDir)} TZ=${quoted(zone)} ${quoted(nodeExecPath)} ${quoted(cliEntryPath)}`;
  const replacements = new Map<number, string[]>();
  const inserted: string[] = [];
  for (const kind of kinds) {
    const entries = jobs.filter((job) => job.kind === kind);
    if (opts?.taskChanges?.[kind] === undefined && opts?.refreshExisting && entries.some((entry) => entry.enabled !== entries[0]!.enabled)) {
      throw new Error(`无法保留 ${kind} 的 cron 部分停用状态`);
    }
    const enabled = opts?.taskChanges?.[kind] ?? (!opts?.refreshExisting || entries[0]?.enabled === true);
    const next = cronModelExpressions(config, kind, opts).map((expression) =>
      `${enabled ? "" : "# "}${expression} ${cmdPrefix} ${COMMANDS[SCHEDULER_TASK_KINDS.indexOf(kind)]} ${SCHEDULER_TRIGGER.join(" ")}`);
    cronLines.push(...next);
    if (entries.length) entries.forEach(({ index }, i) => replacements.set(index, i === 0 ? next : []));
    else inserted.push(...next);
  }
  // Give each managed set its own zone. Unchanged tasks are already built with
  // the same zone except during a full timezone refresh.
  let next: string;
  if (start < 0) {
    next = [existing.replace(/\r?\n$/, ""), CRON_BEGIN, `CRON_TZ=${zone}`, ...inserted, CRON_END, ""].filter((line, i) => line || i > 0).join(newline);
  } else {
    const zoneLine = lines.findIndex((line, i) => i > start && i < end && /^\s*CRON_TZ\s*=/.test(line));
    if (lines.slice(start + 1, end).filter((line) => /^\s*CRON_TZ\s*=/.test(line)).length > 1) {
      throw new Error("cron 区块包含多个时区赋值，未修改");
    }
    const zoneChanged = zoneLine < 0 || lines[zoneLine]!.trim() !== `CRON_TZ=${zone}`;
    if (zoneChanged && lines.slice(end + 1).some((line) => line.trim() && !line.trimStart().startsWith("#"))) {
      throw new Error("更改 cron 区块的时区会影响后续非托管条目，未修改");
    }
    if (zoneLine >= 0) replacements.set(zoneLine, []);
    replacements.set(start, [CRON_BEGIN, `CRON_TZ=${zone}`]);
    replacements.set(end, [...inserted, CRON_END]);
    next = lines.flatMap((line, i) => replacements.get(i) ?? [line]).join(newline);
  }
  try {
    if (next !== existing) {
      writeCron(next);
      const comparable = (text: string) => text.replaceAll("\r\n", "\n").replace(/\n*$/, "");
      if (comparable(readCron()) !== comparable(next)) throw new Error("写入后回读的 crontab 与计划不一致");
    }
  }
  catch (error) { schedulerRollback("cron 定时任务更新失败", error, (attempt) => attempt(() => writeCron(existing))); }
  return { backend: "cron", filesWritten: [], cronLines, warnings };
}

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
    const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string; code?: string };
    const text = [
      typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? "",
      typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf8") ?? "",
      e.message ?? "",
    ].join("\n");
    if (text.includes("no crontab for")) return "";
    throw Object.assign(new Error(`Cannot safely read user crontab: ${errMessage(err)}`), { code: e.code });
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
  cliEntryPath: string,
  nodeExecPath: string,
): string[] {
  const envPrefix = `AGENT_EVOLVER_HOME='${paths.evolverHome}' AGENT_EVOLVER_TEST_HOME='${paths.homeDir}' TZ='${config.schedule.timezone}'`;
  const trigger = SCHEDULER_TRIGGER.join(" ");
  return [
    `${config.schedule.syncCron} ${envPrefix} '${nodeExecPath}' '${cliEntryPath}' sync --quiet ${trigger}`,
    `${config.schedule.dailyEvolveCron} ${envPrefix} '${nodeExecPath}' '${cliEntryPath}' evolve --mode daily ${trigger}`,
    `${config.schedule.weeklyEvolveCron} ${envPrefix} '${nodeExecPath}' '${cliEntryPath}' evolve --mode weekly ${trigger}`,
  ];
}

function installCron(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  nodeExecPath: string,
  opts: SchedulerOptions | undefined,
  warnings: string[]
): SchedulerResult {
  const readCron = requireExecutor(opts?.crontabRead, defaultCrontabRead, paths, opts, "crontab");
  const writeCron = requireExecutor(opts?.crontabWrite, defaultCrontabWrite, paths, opts, "crontab");

  const cronLines = buildCronLines(config, paths, cliEntryPath, nodeExecPath);
  // Throws on any read failure other than "no crontab for" — never clobber.
  let existing: string;
  try { existing = readCron(); }
  catch (error) {
    if (opts?.refreshExisting && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { backend: "cron", filesWritten: [], cronLines: [], warnings };
    }
    throw error;
  }
  if (config.syncModel) return installModelCron(config, paths, cliEntryPath, nodeExecPath, opts, warnings, existing, readCron, writeCron);
  if (opts?.refreshExisting) {
    const newline = existing.includes("\r\n") ? "\r\n" : "\n";
    const lines = existing.split(/\r?\n/);
    const starts = lines.flatMap((line, i) => line.trim() === CRON_BEGIN ? [i] : []);
    const ends = lines.flatMap((line, i) => line.trim() === CRON_END ? [i] : []);
    const updated: string[] = [];
    if (starts.length || ends.length) {
      if (starts.length !== 1 || ends.length !== 1 || starts[0]! >= ends[0]!) {
        throw new Error("无法安全识别已有的 cron 定时任务区块");
      }
      let otherHome = false;
      const jobs = [/\bsync\s+--quiet\b/, /\bevolve\s+--mode\s+daily\b/, /\bevolve\s+--mode\s+weekly\b/];
      for (let i = starts[0]! + 1; i < ends[0]!; i++) {
        const line = lines[i]!;
        const home = /\bAGENT_EVOLVER_HOME='([^']*)'/.exec(line)?.[1];
        if (home !== undefined && home !== paths.evolverHome) { otherHome = true; continue; }
        const index = jobs.findIndex((job) => new RegExp(job.source + "(?:\\s+--trigger\\s+scheduler)?\\s*$").test(line));
        if (index < 0 || !/^\s*(?:#\s*)?(?:[0-9*/,-]+\s+){3}(?:[0-9A-Za-z*/,-]+\s+){2}/.test(line)) continue;
        const prefix = /^\s*#\s*/.exec(line)?.[0] ?? "";
        lines[i] = prefix + cronLines[index]!;
        updated.push(lines[i]!);
      }
      if (updated.length) {
        if (otherHome) throw new Error("cron 定时任务区块包含多个数据目录，未更新");
        const zone = lines.findIndex((line, i) => i > starts[0]! && i < ends[0]! && /^\s*CRON_TZ=/.test(line));
        if (zone >= 0) lines[zone] = `CRON_TZ=${config.schedule.timezone}`;
        else lines.splice(starts[0]! + 1, 0, `CRON_TZ=${config.schedule.timezone}`);
        const next = lines.join(newline);
        try { if (next !== existing) writeCron(next); }
        catch (error) { schedulerRollback("cron 定时任务刷新失败", error, (attempt) => attempt(() => writeCron(existing))); }
      }
    }
    return { backend: "cron", filesWritten: [], cronLines: updated, warnings };
  }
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
  expectedSchedule(config, kind, { opts }) {
    requireCronTimezoneSupport(opts);
    return cronModelExpressions(config, kind, opts).map((expr) => `${expr} ${scheduleTimezone(config)}`).sort().join("\n");
  },
  inspectTasks({ paths, opts }) {
    const read = requireExecutor(opts?.crontabRead, defaultCrontabRead, paths, opts, "crontab");
    const { jobs } = parseCronBlock(read(), paths);
    return SCHEDULER_TASK_KINDS.flatMap((kind) => {
      const found = jobs.filter((job) => job.kind === kind);
      if (!found.length) return [];
      return [{ kind, name: kind, enabled: found.some((job) => job.enabled), schedule: found.map((job) => `${job.expression} ${job.zone ?? "本地时区"}`).sort().join("\n") }];
    });
  },
  probe({ paths, opts }) {
    requireExecutor(opts?.crontabRead, defaultCrontabRead, paths, opts, "crontab")();
  },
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
