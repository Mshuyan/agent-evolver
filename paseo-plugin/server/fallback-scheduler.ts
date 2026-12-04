import type { z } from "zod";
import type { FallbackPlan, FallbackSchedulerStatus, FallbackTask, scheduleSchema } from "../shared/contracts.ts";
import { createCronSchedule } from "./cron-next.ts";

type Schedule = z.infer<typeof scheduleSchema>;
type LastRun = NonNullable<FallbackSchedulerStatus["jobs"][number]["last"]>;
export type FallbackConfig = {
  enabled: boolean;
  available?: boolean;
  installed?: boolean;
  schedule?: Schedule;
  tasks?: readonly FallbackTask[];
  plans?: FallbackPlan;
  reason?: string;
  identity?: string;
  run?(task: FallbackTask, signal: AbortSignal): Promise<Omit<LastRun, "at">>;
};
type Clock = { now(): number; after(fn: () => void, delay: number): () => void };
const realClock: Clock = {
  now: Date.now,
  after(fn, delay) {
    const timer = setTimeout(fn, delay);
    timer.unref();
    return () => clearTimeout(timer);
  },
};
const maxDelay = 2_147_483_647;
const interval = 60_000;
const tasks = ["sync", "daily", "weekly"] as const;
const labels = { sync: "检查更新", daily: "每日进化", weekly: "每周进化" };
const scheduleKey = { sync: "syncCron", daily: "dailyEvolveCron", weekly: "weeklyEvolveCron" } as const;
const sourceKey = (config: FallbackConfig) => JSON.stringify([config.identity, config.schedule?.timezone,
  ...tasks.map((task) => !config.tasks || config.tasks.includes(task)
    ? config.plans ? config.plans[task] ?? null : config.schedule?.[scheduleKey[task]] : null)]);

export function createFallbackScheduler(read: (signal: AbortSignal) => Promise<FallbackConfig>, clock: Clock = realClock) {
  const abort = new AbortController();
  const jobs = new Map<FallbackTask, (after: number) => number | null>();
  const next = new Map<FallbackTask, number>();
  const last = new Map<FallbackTask, LastRun>();
  const running = new Set<FallbackTask>();
  let state: Omit<FallbackSchedulerStatus, "jobs"> = { enabled: false, active: false, reason: null };
  let stop: (() => void) | undefined;
  let revision = 0;
  let identity: string | undefined;

  function clearTimer() { stop?.(); stop = undefined; }
  function isCurrent(token: number) { return !abort.signal.aborted && revision === token; }
  function arm(config: FallbackConfig, token: number) {
    clearTimer();
    if (!next.size || !isCurrent(token)) return;
    const due = Math.min(...next.values());
    stop = clock.after(() => { if (isCurrent(token)) void wake(config, token, due); },
      Math.min(maxDelay, Math.max(0, due - clock.now())));
  }
  function configure(config: FallbackConfig, token: number, notBefore = clock.now()) {
    clearTimer();
    jobs.clear();
    next.clear();
    if (config.identity !== identity) {
      last.clear();
      identity = config.identity;
    }
    state = { enabled: config.enabled, active: false, reason: null };
    if (!config.enabled) return;
    if (config.available !== false || !config.schedule || !config.run) {
      state.reason = config.available === true
        ? (config.installed ? "检测到系统定时任务，Paseo 兜底已停用" : "系统定时后端可用，Paseo 兜底已停用")
        : config.reason ?? "无法确认系统定时后端，Paseo 兜底未启动";
      return;
    }
    const schedule = config.schedule;
    const errors: string[] = [];
    for (const task of tasks) {
      if (config.tasks && !config.tasks.includes(task)) continue;
      try {
        const expressions = config.plans ? config.plans[task] : [schedule[scheduleKey[task]]];
        if (!expressions?.length) throw new Error("核心没有确认该任务的有效计划");
        const planners = expressions.map((expression) => createCronSchedule(expression, schedule.timezone));
        const job = (after: number) => {
          const times = planners.map((planner) => planner(after)).filter((time): time is number => time !== null);
          return times.length ? Math.min(...times) : null;
        };
        const time = job(notBefore);
        if (time === null) throw new Error("找不到下次运行时间");
        jobs.set(task, job);
        next.set(task, time);
      } catch (error) {
        errors.push(labels[task] + "：" + (error instanceof Error ? error.message : String(error)));
      }
    }
    state.active = next.size > 0;
    state.reason = errors.length ? errors.join("；") : config.tasks?.length === 0 ? "当前同步角色没有启用定时任务" : null;
    arm(config, token);
  }
  async function refresh() {
    if (abort.signal.aborted) return;
    const token = ++revision;
    clearTimer();
    try {
      const config = await read(abort.signal);
      if (isCurrent(token)) configure(config, token);
    } catch {
      if (isCurrent(token)) configure({ enabled: state.enabled, reason: "无法读取定时设置，Paseo 兜底未启动", identity }, token);
    }
  }
  async function wake(previous: FallbackConfig, token: number, due: number) {
    if (!isCurrent(token)) return;
    if (clock.now() < due) { arm(previous, token); return; }
    let config: FallbackConfig;
    try { config = await read(abort.signal); }
    catch { config = { enabled: state.enabled, reason: "无法确认系统定时后端，Paseo 兜底已停用", identity }; }
    if (!isCurrent(token)) return;
    const now = clock.now();
    if (!config.enabled || config.available !== false || !config.schedule || !config.run || sourceKey(previous) !== sourceKey(config)) {
      configure(config, token, now);
      return;
    }
    const dueJobs = tasks.filter((task) => {
      const target = next.get(task);
      return target !== undefined && target <= now && now < target + interval;
    });
    for (const [task, target] of next) {
      if (target > now) continue;
      const planned = jobs.get(task)!(now);
      if (planned === null) next.delete(task);
      else next.set(task, planned);
    }
    state.active = next.size > 0;
    arm(config, token);
    for (const [index, task] of dueJobs.entries()) {
      if (!isCurrent(token) || running.has(task)) continue;
      // Several jobs may share a minute. The preceding job can take a long time.
      if (index > 0) {
        let current: FallbackConfig;
        try { current = await read(abort.signal); }
        catch { current = { enabled: config.enabled, reason: "无法确认系统定时后端，Paseo 兜底已停用", identity }; }
        if (!isCurrent(token)) return;
        if (!current.enabled || current.available !== false || !current.run || sourceKey(current) !== sourceKey(config)) {
          configure(current, token);
          return;
        }
        config = current;
      }
      running.add(task);
      try {
        const result = await config.run!(task, abort.signal);
        if (!abort.signal.aborted && config.identity === identity) last.set(task, { at: new Date(now).toISOString(), ...result });
      } catch {
        if (!abort.signal.aborted && config.identity === identity) last.set(task, { at: new Date(now).toISOString(), ok: false, message: "兜底任务未完成" });
      } finally { running.delete(task); }
    }
  }
  return {
    refresh,
    status(): FallbackSchedulerStatus {
      return { ...state, jobs: tasks.map((task) => ({
        task, nextAt: next.has(task) ? new Date(next.get(task)!).toISOString() : null, last: last.get(task) ?? null,
      })) };
    },
    dispose() { abort.abort(); clearTimer(); next.clear(); },
  };
}
