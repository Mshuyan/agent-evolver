import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EvolverPaths } from "../../paths.js";
import type { EvolverConfig } from "../../types.js";
import { resolveStandaloneNode } from "../../utils/standalone-node.mjs";
import { isWindows } from "../../utils/platform.js";
import { DEFAULT_EXEC_TIMEOUT_MS, DOW_NAMES, SCHEDULER_TRIGGER, errMessage, pad2, requireExecutor, schedulerRollback } from "./shared.js";
import type { SchedulerAdapter, SchedulerOptions, SchedulerResult } from "./types.js";

const WINDOWS_TASK_LABELS = ["Sync", "EvolveDaily", "EvolveWeekly"] as const;

const normalizeWindowsPath = (dir: string) => path.win32.resolve(dir).toLowerCase();

function windowsEvolverHome(paths: EvolverPaths): string | null {
  const home = normalizeWindowsPath(paths.evolverHome);
  return home === normalizeWindowsPath(path.join(paths.homeDir, ".agent-evolver")) ? null : home;
}

function windowsTaskNames(paths: EvolverPaths): string[] {
  const custom = windowsEvolverHome(paths);
  const suffix = custom ? "-" + createHash("sha256").update(custom).digest("hex").slice(0, 12) : "";
  return WINDOWS_TASK_LABELS.map((label) => "\\AgentEvolver" + suffix + "\\" + label);
}

function defaultSchtasks(args: string[]): string {
  return execFileSync("schtasks", args, {
    windowsHide: true,
    encoding: "utf8",
    timeout: DEFAULT_EXEC_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

interface WindowsSchedule {
  args: string[];
  warning?: string;
}

function windowsScheduleArgs(
  cronExpr: string,
  taskName: string,
  fallbackArgs: string[]
): WindowsSchedule {
  const fallback = (reason: string): WindowsSchedule => ({
    args: fallbackArgs,
    warning: `${taskName}: unrecognized cron expression "${cronExpr}" (${reason}); using fallback schedule ${fallbackArgs.join(" ")}`,
  });
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return fallback("expected 5 fields");
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];

  const hourStep = /^\*\/(\d+)$/.exec(hour);
  if (hourStep && /^\d+$/.test(min) && dom === "*" && mon === "*" && dow === "*") {
    const n = Number(hourStep[1]);
    const m = Number(min);
    if (n >= 1 && m >= 0 && m <= 59) {
      return { args: ["/SC", "HOURLY", "/MO", String(n), "/ST", `00:${pad2(m)}`] };
    }
    return fallback("invalid interval values");
  }

  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*") {
    const m = Number(min);
    const h = Number(hour);
    if (m > 59 || h > 23) return fallback("minute/hour out of range");
    const st = `${pad2(h)}:${pad2(m)}`;
    if (dow === "*") return { args: ["/SC", "DAILY", "/ST", st] };
    if (/^\d+$/.test(dow)) {
      const d = Number(dow);
      if (d <= 7) {
        return { args: ["/SC", "WEEKLY", "/D", DOW_NAMES[d % 7]!.toUpperCase(), "/ST", st] };
      }
    }
    return fallback("unsupported day-of-week syntax");
  }
  return fallback("unsupported field syntax");
}

type SchtasksExec = NonNullable<SchedulerOptions["schtasksExec"]>;

function snapshotWindowsTask(schtasks: SchtasksExec, name: string): string | undefined {
  let raw: string;
  try { raw = schtasks(["/Query", "/TN", name, "/XML"]).trim(); }
  catch (error) {
    // Do not interpret a failed XML export of an existing task as absence.
    try { schtasks(["/Query", "/TN", name]); }
    catch { return undefined; }
    throw new Error("Could not snapshot Windows task " + name + ": " + errMessage(error));
  }
  if (!raw) return undefined;
  if (!/<Task(?:\s|>)/.test(raw)) throw new Error("Invalid XML snapshot for Windows task " + name);
  return raw;
}

function decodeTaskXml(value: string): string {
  const names: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return value.replace(/&(amp|lt|gt|quot|apos|#x[\da-f]+|#\d+);/gi, (full, entity: string) => {
    if (!entity.startsWith("#")) return names[entity] ?? full;
    const code = /^#x/i.test(entity) ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
  });
}

function legacyWindowsTasks(paths: EvolverPaths, schtasks: SchtasksExec): Map<string, string> {
  const home = windowsEvolverHome(paths);
  const matches = new Map<string, string>();
  if (home === null) return matches;
  for (const label of WINDOWS_TASK_LABELS) {
    const name = "\\AgentEvolver\\" + label;
    const xml = snapshotWindowsTask(schtasks, name);
    if (!xml) continue;
    for (const [, exec] of xml.matchAll(/<Exec(?:\s[^>]*)?>([\s\S]*?)<\/Exec>/gi)) {
      const argumentText = /<Arguments>([\s\S]*?)<\/Arguments>/i.exec(exec!)?.[1];
      const commandText = /<Command>([\s\S]*?)<\/Command>/i.exec(exec!)?.[1];
      // Task XML normally separates the executable and arguments. Also
      // recognize an older action that stores the invocation in Command.
      const words = [...decodeTaskXml(argumentText ?? commandText ?? "")
        .matchAll(/(?:[^\s"]+|"[^"]*")+/g)].map(([word]) => word.replaceAll('"', ""));
      let value: string | undefined;
      for (let i = 0; i < words.length; i++) {
        const word = words[i]!;
        if (word === "--evolver-home") value = words[i + 1];
        else if (word.startsWith("--evolver-home=")) value = word.slice("--evolver-home=".length);
      }
      if (value && path.win32.isAbsolute(value) && normalizeWindowsPath(value) === home) {
        matches.set(name, xml);
        break;
      }
    }
  }
  return matches;
}

function restoreWindowsTask(schtasks: SchtasksExec, name: string, xml: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolver-task-"));
  try {
    const file = path.join(dir, "task.xml");
    // schtasks exports a UTF-16 document. Keep declaration and bytes in agreement.
    const body = xml.replace(/^<\?xml[^?]*\?>\s*/i, "");
    const declaration = '<?xml version="1.0" encoding="UTF-16"?>\r\n';
    fs.writeFileSync(file, Buffer.from("\uFEFF" + declaration + body, "utf16le"));
    schtasks(["/Create", "/TN", name, "/XML", file, "/F"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function taskEnabled(xml: string): boolean {
  const settings = /<Settings\b[^>]*>([\s\S]*?)<\/Settings>/i.exec(xml)?.[1] ?? "";
  const enabled = /<Enabled\b[^>]*>\s*([^<]*?)\s*<\/Enabled>/i.exec(settings)?.[1]?.toLowerCase();
  if (enabled === undefined || enabled === "true" || enabled === "1") return true;
  if (enabled === "false" || enabled === "0") return false;
  throw new Error("无法确认 Windows 任务原有的启停状态");
}

const taskNodeRepair = "Use agent-evolver scheduler refresh-existing --backend windows-task to repair the task.";
const taskExecPattern = /<Exec(?:\s[^>]*)?>([\s\S]*?)<\/Exec>/gi;
const taskCommandPattern = /(<Command>)([\s\S]*?)(<\/Command>)/i;
const taskArgumentsPattern = /(<Arguments>)([\s\S]*?)(<\/Arguments>)/i;

function taskCommand(xml: string): string | undefined {
  const actions = [...xml.matchAll(taskExecPattern)];
  const command = actions.length === 1 ? taskCommandPattern.exec(actions[0]![1]!)?.[2] : undefined;
  return command === undefined ? undefined : decodeTaskXml(command).trim().replace(/^"(.*)"$/, "$1");
}

function encodeTaskXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function refreshTaskAction(xml: string, nodeExecPath: string, cliEntryPath: string): string {
  if (!taskCommand(xml)) throw new Error("Expected one Windows task Exec action with a Command");
  return xml.replace(taskExecPattern, (exec) => {
    const args = taskArgumentsPattern.exec(exec)?.[2];
    // Migrate old CLI entry paths, but keep the existing argument text intact
    // when it already targets the managed core. Preserve all trailing arguments.
    const cliToken = args === undefined ? undefined : /^(\s*)(?:"([^"]+)"|&quot;(.+?)&quot;|([^\s]+))/i.exec(args);
    const oldCli = cliToken ? decodeTaskXml(cliToken[2] ?? cliToken[3] ?? cliToken[4] ?? "") : "";
    if (!oldCli || !(path.isAbsolute(oldCli) || path.win32.isAbsolute(oldCli)) ||
      path.win32.basename(oldCli).toLowerCase() !== "cli.js") {
      throw new Error("Cannot identify the existing agent-evolver CLI in Windows task Arguments");
    }
    const action = exec.replace(taskCommandPattern, (_m, start: string, previous: string, end: string) => {
      const quoted = decodeTaskXml(previous).trim().startsWith('"');
      return start + encodeTaskXml(quoted ? '"' + nodeExecPath + '"' : nodeExecPath) + end;
    });
    return normalizeWindowsPath(oldCli) === normalizeWindowsPath(cliEntryPath) ? action :
      action.replace(taskArgumentsPattern, (_m, start: string, _previous: string, end: string) =>
        start + cliToken![1] + '"' + encodeTaskXml(cliEntryPath) + '"' + args!.slice(cliToken![0].length) + end);
  });
}

function installWindowsTask(
  config: EvolverConfig,
  paths: EvolverPaths,
  cliEntryPath: string,
  nodeExecPath: string,
  opts: SchedulerOptions | undefined,
  warnings: string[]
): SchedulerResult {
  const schtasks = requireExecutor(opts?.schtasksExec, defaultSchtasks, paths, opts, "schtasks");
  const names = windowsTaskNames(paths);
  const specs = [
    { name: names[0]!, args: "sync --quiet", cron: config.schedule.syncCron, fallback: ["/SC", "HOURLY", "/MO", "6"] },
    { name: names[1]!, args: "evolve --mode daily", cron: config.schedule.dailyEvolveCron, fallback: ["/SC", "DAILY", "/ST", "03:00"] },
    { name: names[2]!, args: "evolve --mode weekly", cron: config.schedule.weeklyEvolveCron, fallback: ["/SC", "WEEKLY", "/D", "SUN", "/ST", "04:00"] },
  ];

  const before = new Map<string, string>();
  for (const { name } of specs) {
    const xml = snapshotWindowsTask(schtasks, name);
    if (xml) before.set(name, xml);
  }
  const legacy = legacyWindowsTasks(paths, schtasks);
  const refresh = opts?.refreshExisting === true;
  // A legacy task scoped to this home is already an entry. Update it in place in refresh mode.
  const selected = refresh ? specs.flatMap((spec, i) => {
    const legacyName = "\\AgentEvolver\\" + WINDOWS_TASK_LABELS[i];
    return [
      ...(before.has(spec.name) ? [spec] : []),
      ...(legacy.has(legacyName) ? [{ ...spec, name: legacyName }] : []),
    ];
  }) : specs;
  if (refresh) for (const [name, xml] of legacy) before.set(name, xml);
  const updates = new Map(refresh ? selected.map(({ name }) => {
    const original = before.get(name)!;
    return [name, { enabled: taskEnabled(original), xml: refreshTaskAction(original, nodeExecPath, cliEntryPath) }] as const;
  }) : []);
  const retiredLegacy: string[] = [];
  const customHome = windowsEvolverHome(paths) !== null;
  const homeArg = customHome ? ' --evolver-home "' + paths.evolverHome + '"' : "";
  const registered: string[] = [];
  const attempted: string[] = [];
  const localWarnings: string[] = [];
  try {
    for (const name of refresh ? [] : legacy.keys()) {
      retiredLegacy.push(name);
      schtasks(["/Delete", "/TN", name, "/F"]);
    }
    for (const spec of selected) {
      const update = updates.get(spec.name);
      if (update) {
        if (update.xml !== before.get(spec.name)) {
          attempted.push(spec.name);
          restoreWindowsTask(schtasks, spec.name, update.xml);
          const updated = snapshotWindowsTask(schtasks, spec.name);
          if (!updated || taskEnabled(updated) !== update.enabled ||
              normalizeWindowsPath(taskCommand(updated) ?? "") !== normalizeWindowsPath(nodeExecPath)) {
            throw new Error("Windows task action or enabled state did not match after refresh: " + spec.name);
          }
        }
      } else {
        const schedule = windowsScheduleArgs(spec.cron, spec.name, spec.fallback);
        if (schedule.warning) localWarnings.push(schedule.warning);
        const tr = '"' + nodeExecPath + '" "' + cliEntryPath + '" ' + spec.args + " " + SCHEDULER_TRIGGER.join(" ") + homeArg;
        attempted.push(spec.name);
        schtasks(["/Create", "/TN", spec.name, ...schedule.args, "/TR", tr, "/F"]);
      }
      registered.push(spec.name);
    }
  } catch (err) {
    schedulerRollback("schtasks /Create failed", err, (attempt) => {
      for (const name of attempted) {
        const xml = before.get(name);
        if (xml !== undefined) {
          attempt(() => restoreWindowsTask(schtasks, name, xml));
        } else if (registered.includes(name)) {
          attempt(() => schtasks(["/Delete", "/TN", name, "/F"]));
        }
      }
      for (const name of retiredLegacy) attempt(() => restoreWindowsTask(schtasks, name, legacy.get(name)!));
    });
  }

  warnings.push(...localWarnings);
  return {
    backend: "windows-task",
    filesWritten: [],
    cronLines: [],
    warnings,
    tasks: registered,
  };
}

export const windowsAdapter = {
  backend: "windows-task",
  install: installWindowsTask,
  probe({ paths, opts }) {
    requireExecutor(opts?.schtasksExec, defaultSchtasks, paths, opts, "schtasks")(["/Query", "/FO", "CSV", "/NH"]);
  },
  uninstall({ paths, opts, platform, allowHost }, { removedTasks }) {
    const schtasks = opts?.schtasksExec ?? (allowHost ? defaultSchtasks : undefined);
    if ((isWindows(platform) || Boolean(opts?.schtasksExec)) && schtasks) {
      const names = windowsTaskNames(paths);
      try { names.push(...legacyWindowsTasks(paths, schtasks).keys()); }
      catch { /* Unknown legacy ownership: leave those tasks untouched. */ }
      for (const name of names) {
        try {
          schtasks(["/Delete", "/TN", name, "/F"]);
          removedTasks.push(name);
        } catch {
          // task absent or schtasks unavailable
        }
      }
    }
  },
  inspect(_config, { paths, opts, platform, allowHost }, details) {
    if (!isWindows(platform) && !opts?.schtasksExec) return null;
    const schtasks = opts?.schtasksExec ?? (allowHost ? defaultSchtasks : undefined);
    if (!schtasks) return null;
    let found = 0;
    let valid = 0;
    let expected: string | undefined;
    let nodeError: string | undefined;
    const names = windowsTaskNames(paths);
    for (const name of names) {
      let xml: string | undefined;
      try { xml = snapshotWindowsTask(schtasks, name); }
      catch (error) { details.push(name + ": " + errMessage(error) + ". " + taskNodeRepair); }
      if (!xml) {
        details.push(name + ": not registered or XML unavailable");
        continue;
      }
      found++;
      if (!expected && !nodeError) {
        try { expected = resolveStandaloneNode(paths.evolverHome); }
        catch (error) { nodeError = errMessage(error); }
      }
      const actual = taskCommand(xml);
      if (expected && actual && path.win32.isAbsolute(actual) &&
          normalizeWindowsPath(actual) === normalizeWindowsPath(expected)) {
        valid++;
        details.push(name + ": registered, standalone Node " + actual);
      } else {
        details.push(name + ": unhealthy command " + (actual ?? "(unreadable)") +
          (expected ? "; expected standalone Node " + expected : "; " + nodeError) + ". " + taskNodeRepair);
      }
    }
    const legacy = legacyWindowsTasks(paths, schtasks);
    if (found === 0 && legacy.size === 0) return null;
    for (const name of legacy.keys()) {
      details.push(name + (found > 0 ? ": duplicate legacy task for this evolver home" : ": legacy task requires migration"));
    }
    return { ok: valid === names.length && legacy.size === 0, backend: "windows-task", details };
  },
} satisfies SchedulerAdapter;
