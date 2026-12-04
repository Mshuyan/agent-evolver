import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { resolvePaths } from "../../paths.js";
import type { EvolverConfig } from "../../types.js";
import { resolveStandaloneNode, standaloneNodeEnvironment } from "../../utils/standalone-node.mjs";
import { DEFAULT_EXEC_TIMEOUT_MS, DOW_NAMES, isValidIanaTimeZone } from "./shared.js";
import type { SchedulerOptions, SchedulerTaskKind } from "./types.js";

const DAY_MINUTES = 24 * 60;
const mod = (n: number, divisor: number) => ((n % divisor) + divisor) % divisor;

export function schedulerHostOffsetMinutes(hostname: string): number {
  const digest = createHash("sha256").update(hostname.trim().toLowerCase(), "utf8").digest();
  return digest.readUInt32BE(0) % 46;
}

export function expectedTaskEnabled(config: EvolverConfig, kind: SchedulerTaskKind): boolean {
  return (kind === "sync" ? config.syncModel?.pull.enabled : config.syncModel?.evolve.enabled) ?? true;
}

export function selectedTask(config: EvolverConfig, kind: SchedulerTaskKind, exists: boolean, opts?: SchedulerOptions): boolean {
  if (opts?.taskKinds && !opts.taskKinds.includes(kind)) return false;
  if (!opts?.refreshExisting) return expectedTaskEnabled(config, kind);
  return exists || Boolean(opts.createEnabledTasks && opts.taskChanges?.[kind] === true);
}

export function scheduleExpression(config: EvolverConfig, kind: SchedulerTaskKind): string {
  return config.schedule[kind === "sync" ? "syncCron" : kind === "daily" ? "dailyEvolveCron" : "weeklyEvolveCron"].trim().replace(/\s+/g, " ");
}

export function scheduleTimezone(config: EvolverConfig): string {
  const zone = config.schedule.timezone;
  if (!/^[A-Za-z0-9_+/-]+$/.test(zone) || !isValidIanaTimeZone(zone)) {
    throw new Error(`无效的 schedule.timezone：${zone}`);
  }
  return zone;
}

const detectedHostTimezone = new WeakMap<SchedulerOptions, string>();

export function hostTimezone(opts?: SchedulerOptions): string {
  if (opts?.hostTimezone) return opts.hostTimezone;
  if (process.env.TZ === undefined) return new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cached = opts && detectedHostTimezone.get(opts);
  if (cached) return cached;
  // A launchd job sets TZ for the CLI process, not for launchd's calendar.
  // Read the OS default independently without mutating this process's TZ.
  const env = standaloneNodeEnvironment();
  delete env.TZ;
  delete env.NODE_OPTIONS;
  const zone = execFileSync(resolveStandaloneNode(opts?.nodeResolutionHome ?? resolvePaths().evolverHome), ["-p", "Intl.DateTimeFormat().resolvedOptions().timeZone"], {
    env, windowsHide: true, encoding: "utf8", timeout: DEFAULT_EXEC_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!isValidIanaTimeZone(zone)) throw new Error("无法独立确定宿主操作系统时区");
  if (opts) detectedHostTimezone.set(opts, zone);
  return zone;
}

function zoneOffset(zone: string, now: Date): number {
  const local = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
  const offset = local.formatToParts(now).find(({ type }) => type === "timeZoneName")?.value;
  if (offset === "GMT") return 0;
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(offset ?? "");
  if (!match) throw new Error(`无法确定时区 ${zone} 的 UTC 偏移`);
  return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

export type CalendarPlan = { minute: number; hours: number[]; weekdays: number[] | null };

function parseCalendar(expression: string): CalendarPlan {
  const parts = expression.split(" ");
  const [min, hour, dom, mon, dow] = parts;
  const unsupported = () => new Error(`排程 ${expression} 无法无损转换为本后端的重复触发时间`);
  if (parts.length !== 5 || !/^\d{1,2}$/.test(min!) || Number(min) > 59 || dom !== "*" || mon !== "*") {
    throw unsupported();
  }
  const step = /^\*\/(\d+)$/.exec(hour!);
  let hours: number[];
  if (hour === "*") hours = Array.from({ length: 24 }, (_, i) => i);
  else if (step && Number(step[1]) >= 1 && Number(step[1]) <= 23) {
    hours = Array.from({ length: Math.ceil(24 / Number(step[1])) }, (_, i) => i * Number(step[1]));
  } else if (/^\d{1,2}(?:,\d{1,2})*$/.test(hour!)) {
    hours = [...new Set(hour!.split(",").map(Number))].sort((a, b) => a - b);
    if (hours.some((v) => v > 23)) throw unsupported();
  } else throw unsupported();
  const weekdays = dow === "*" ? null : [...new Set(dow!.split(",").map((value) => {
    if (/^[0-7]$/.test(value)) return Number(value) % 7;
    const day = DOW_NAMES.findIndex((name) => name.toLowerCase() === value.toLowerCase());
    if (day >= 0) return day;
    throw unsupported();
  }))].sort((a, b) => a - b);
  return { minute: Number(min), hours, weekdays };
}

function shiftCalendar({ minute, hours, weekdays }: CalendarPlan, deltaMinutes: number): CalendarPlan[] {
  const groups = new Map<number, number[]>();
  for (const hour of hours) {
    const total = hour * 60 + minute + deltaMinutes;
    const day = weekdays ? Math.floor(total / DAY_MINUTES) : 0;
    const values = groups.get(day) ?? [];
    values.push(Math.floor(mod(total, DAY_MINUTES) / 60));
    groups.set(day, values);
  }
  return [...groups.entries()].map(([day, values]) => ({
    minute: mod(minute + deltaMinutes, 60), hours: values.sort((a, b) => a - b),
    weekdays: weekdays?.map((v) => mod(v + day, 7)).sort((a, b) => a - b) ?? null,
  }));
}

function stagger(config: EvolverConfig, kind: SchedulerTaskKind, opts?: SchedulerOptions): number {
  return kind !== "sync" && config.syncModel?.push.enabled ? schedulerHostOffsetMinutes(opts?.hostname ?? os.hostname()) : 0;
}

export function nativeScheduleExpressions(config: EvolverConfig, kind: SchedulerTaskKind, opts?: SchedulerOptions): string[] {
  const expression = scheduleExpression(config, kind);
  const offset = stagger(config, kind, opts);
  if (!offset) return [expression];
  return shiftCalendar(parseCalendar(expression), offset).map(({ minute, hours, weekdays }) =>
    `${minute} ${hours.join(",")} * * ${weekdays?.join(",") ?? "*"}`);
}

export function hostSchedulePlans(config: EvolverConfig, kind: SchedulerTaskKind, opts?: SchedulerOptions): CalendarPlan[] {
  const now = opts?.now ?? new Date();
  const delta = zoneOffset(hostTimezone(opts), now) - zoneOffset(scheduleTimezone(config), now);
  return shiftCalendar(parseCalendar(scheduleExpression(config, kind)), stagger(config, kind, opts) + delta);
}

export function hostDate(opts?: SchedulerOptions): string {
  const field = (type: string) => parts.find((part) => part.type === type)!.value;
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: hostTimezone(opts), year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(opts?.now ?? new Date());
  return `${field("year")}-${field("month")}-${field("day")}`;
}

export function calendarSlotKeys(plans: CalendarPlan[]): string[] {
  return plans.flatMap(({ minute, hours, weekdays }) => hours.flatMap((hour) =>
    (weekdays ?? ["*"]).map((day) => `${day}:${hour}:${minute}`))).sort();
}
