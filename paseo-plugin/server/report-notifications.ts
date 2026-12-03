import type { PluginServerContext } from "@getpaseo/plugin/server";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareReportIds, reportHostSchema, reportOutcomeSchema, type ReportMetadata, type ReportOutcome, type ReportState } from "../shared/reports.ts";
import type { EvolverSettingsValues } from "../shared/settings.ts";
import { cleanDetail } from "./core-lifecycle.ts";
import { newestReportFileId, newestReportId } from "./reports.ts";

export type ReportNotificationDeps = {
  policy: EvolverSettingsValues["reportNotify"];
  hostname?: string;
  list(): Promise<ReportMetadata[]>;
  readState(): ReportState | null;
  advance(patch: Partial<ReportState>, initialNotified: string | null): void;
  send: PluginServerContext["notifications"]["send"];
};

const summary: Record<ReportOutcome, string> = {
  published: "发布新版本", review_pending: "待审批", no_change: "无变化", failed: "失败", rolled_back: "回滚",
};

function notificationSummary(item: ReportMetadata): string {
  return [item.headline, item.autoHandling, item.needsAction].filter((part): part is string => !!part)
    .map((part) => /[。！？.!?]$/.test(part) ? part : part + "。").join("");
}

export async function pollReportNotifications(deps: ReportNotificationDeps, active: () => boolean = () => true): Promise<void | "rate_limited"> {
  if (!active()) return;
  const reports = await deps.list();
  if (!active()) return;
  const newest = newestReportId(reports);
  const state = deps.readState();
  if (!state) {
    deps.advance({}, newest);
    return;
  }
  const unread = reports.filter(({ id }) => state.lastNotifiedReportId === null || compareReportIds(id, state.lastNotifiedReportId) > 0);
  if (!unread.length) return;
  const selected = deps.policy === "off" ? [] : deps.policy === "all" ? unread : unread.filter((item) => item.important);
  if (selected.length) {
    const reportId = newestReportId(selected)!;
    const item = selected.find(({ id }) => id === reportId)!;
    const parts = reportOutcomeSchema.options.flatMap((outcome) => {
      const count = selected.filter((report) => report.outcome === outcome).length;
      return count ? [count + " 次" + summary[outcome]] : [];
    });
    const body = (selected.length === 1 ? notificationSummary(item)
      : ["过去 " + selected.length + " 次进化：" + parts.join("、") + "。",
        ...selected.sort((a, b) => compareReportIds(b.id, a.id)).map(notificationSummary)].join("\n")).slice(0, 300);
    // At most 128 UTF-16 units for the hostname plus a validated report ID fits well under the 1024-byte data limit.
    const host = reportHostSchema.safeParse((deps.hostname ?? os.hostname()).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 128)).data ?? "未知主机";
    const result = await deps.send({ title: "【" + host + "】新的进化报告", body, key: reportId, data: { reportId, host } });
    if (!active()) return;
    if (result.status === "rate_limited") return "rate_limited";
  }
  // Skip ineligible entries permanently, including entries received while notifications are off.
  deps.advance({ lastNotifiedReportId: newestReportId(unread) }, null);
}

type Stop = () => void;
type WatchContext = { directory: string; notifications?: ReportNotificationDeps };
type WatchIo = {
  watch(dir: string, event: (filename: string | null) => void, failure: (error: Error) => void): Stop;
  after(callback: () => void, ms: number): Stop;
  error(message: string): void;
};
const platformIo: WatchIo = {
  watch(dir, event, failure) {
    const watcher = fs.watch(dir, { persistent: false }, (_kind, filename) => event(filename));
    watcher.on("error", failure);
    return () => watcher.close();
  },
  after(callback, ms) {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
  error(message) { console.error("[agent-evolver] 报告通知：" + message); },
};
const rebuildDelays = [1_000, 2_000, 4_000, 8_000, 16_000];
const retryDelays = [5_000, 15_000, 45_000];

function watchableParent(target: string): string {
  for (let dir = target; ; dir = path.dirname(dir)) {
    try {
      if (fs.lstatSync(dir).isDirectory()) return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (dir === path.dirname(dir)) throw new Error("找不到可监听的报告目录");
  }
}

export function startReportWatching(read: (signal: AbortSignal) => Promise<WatchContext>, io: WatchIo = platformIo) {
  const abort = new AbortController();
  let watched: { dir: string; close: Stop } | undefined;
  let target: string | undefined;
  let debounce: Stop | undefined;
  let rebuild: Stop | undefined;
  let retry: Stop | undefined;
  let rebuildCount = 0;
  let retryCount = 0;
  let running = false;
  let pending = false;
  let refresh = false;
  const logged = new Set<string>();
  const active = () => !abort.signal.aborted;

  function log(error: unknown) {
    const message = cleanDetail(error instanceof Error ? error.message : String(error));
    if (!logged.has(message)) { logged.add(message); io.error(message); }
  }
  function closeWatch() {
    const old = watched;
    watched = undefined;
    old?.close();
  }
  function restart(error: unknown) {
    if (!active()) return;
    closeWatch();
    log(error);
    if (!rebuild && rebuildCount < rebuildDelays.length) {
      rebuild = io.after(() => { rebuild = undefined; check(); }, rebuildDelays[rebuildCount++]!);
    }
  }
  function reschedule() {
    if (!active() || retry || retryCount >= retryDelays.length) return;
    retry = io.after(() => { retry = undefined; check(); }, retryDelays[retryCount++]!);
  }
  function clearRetry() {
    retry?.();
    retry = undefined;
    retryCount = 0;
  }
  function bind(directory: string) {
    const next = path.resolve(directory);
    if (target !== next) {
      closeWatch();
      rebuild?.(); rebuild = undefined;
      debounce?.(); debounce = undefined;
      rebuildCount = 0;
      clearRetry();
      target = next;
    }
    if (rebuild || (!watched && rebuildCount >= rebuildDelays.length)) return;
    try {
      const dir = watchableParent(next);
      if (watched?.dir === dir) return;
      closeWatch();
      const current = { dir, close: (() => {}) as Stop };
      watched = current;
      current.close = io.watch(dir, (filename) => {
        if (!active() || watched !== current) return;
        if (dir !== next && filename !== null && filename !== path.relative(dir, next).split(path.sep)[0]) return;
        rebuildCount = 0;
        debounce?.();
        debounce = io.after(() => { debounce = undefined; check(); }, 2_000);
      }, (error) => { if (watched === current) restart(error); });
    } catch (error) { restart(error); }
  }

  async function drain() {
    if (!active() || running) return;
    running = true;
    try {
      while (active() && (pending || refresh)) {
        const scan = pending;
        pending = refresh = false;
        try {
          const { directory, notifications } = await read(abort.signal);
          if (!active()) return;
          bind(directory);
          if (!scan || !notifications) continue;
          const newest = newestReportFileId(directory);
          const state = notifications.readState();
          if (!newest || (state?.lastNotifiedReportId && compareReportIds(newest, state.lastNotifiedReportId) <= 0)) {
            if (!newest && !state) notifications.advance({}, null);
            clearRetry();
            continue;
          }
          try {
            if (await pollReportNotifications(notifications, active) === "rate_limited") reschedule();
            else clearRetry();
          } catch (error) {
            if (!active()) return;
            log(error);
            // Invalid metadata or an invalid schema is not a transient delivery failure.
            if (!(error instanceof SyntaxError) && !(error instanceof Error && error.name === "ZodError")) reschedule();
          }
        } catch (error) {
          if (active()) {
            log(error);
            if (["EBUSY", "EMFILE", "ENFILE", "EAGAIN", "EINTR"].includes((error as NodeJS.ErrnoException).code ?? "")) reschedule();
          }
        }
      }
    } finally { running = false; }
  }
  function check() { if (active()) { pending = true; void drain(); } }
  check();
  return {
    check,
    rebind() { if (active()) { refresh = true; void drain(); } },
    dispose() {
      abort.abort();
      closeWatch();
      debounce?.();
      rebuild?.();
      retry?.();
    },
  };
}
