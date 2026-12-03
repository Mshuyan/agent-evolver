import type { PluginServerContext } from "@getpaseo/plugin/server";
import { compareReportIds, reportOutcomeSchema, type ReportMetadata, type ReportOutcome, type ReportState } from "../shared/reports.ts";
import type { EvolverSettingsValues } from "../shared/settings.ts";
import { newestReportId } from "./reports.ts";

export type ReportNotificationDeps = {
  policy: EvolverSettingsValues["reportNotify"];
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

export async function pollReportNotifications(deps: ReportNotificationDeps, active: () => boolean = () => true): Promise<void> {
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
    const result = await deps.send({ title: "新的进化报告", body, key: reportId, data: { reportId } });
    if (!active() || (result.status !== "sent" && result.status !== "deduplicated")) return;
  }
  // Skip ineligible entries permanently, including entries received while notifications are off.
  deps.advance({ lastNotifiedReportId: newestReportId(unread) }, null);
}

type Clock = (callback: () => void, intervalMs: number) => () => void;
const intervalClock: Clock = (callback, intervalMs) => {
  const timer = setInterval(callback, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
};

export function startReportPolling(
  readDependencies: () => Promise<ReportNotificationDeps>,
  clock: Clock = intervalClock,
): () => void {
  let disposed = false;
  let busy = false;
  const poll = async () => {
    if (disposed || busy) return;
    busy = true;
    try {
      const deps = await readDependencies();
      await pollReportNotifications(deps, () => !disposed);
    } catch {
      // A missing/old core, unreadable settings or transient error must not stop the plugin.
    } finally {
      busy = false;
    }
  };
  const stop = clock(() => { void poll(); }, 60_000);
  void poll();
  return () => { disposed = true; stop(); };
}
