import { reportHostSchema, reportIdSchema } from "../shared/reports.ts";

export type ReportOpenRequest = { id: string; host?: string };
let pending: ReportOpenRequest | null = null;
const listeners = new Set<() => void>();

export const pendingReport = () => pending;
export function subscribeReportOpen(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function requestReportOpen(id: unknown, host?: unknown): void {
  const report = reportIdSchema.safeParse(id);
  if (!report.success) return;
  const source = reportHostSchema.safeParse(host);
  pending = { id: report.data, ...(source.success ? { host: source.data } : {}) };
  for (const listener of listeners) listener();
}

export function reportHostHint(error: string, origin?: string, current?: string): string | undefined {
  if (!origin || !current || origin.toLowerCase() === current.toLowerCase() || !/未找到该报告|报告已过期/.test(error)) return;
  return "这份报告来自 " + origin + "，请在页面顶部切换到该主机后再打开";
}
export function consumeReportOpen(request: NonNullable<
  typeof pending
>): boolean {
  if (pending !== request) return false;
  pending = null;
  for (const listener of listeners) listener();
  return true;
}
