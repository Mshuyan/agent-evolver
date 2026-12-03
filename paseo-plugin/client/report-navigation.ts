let pending: { id: string } | null = null;
const listeners = new Set<() => void>();

export const pendingReport = () => pending;
export function subscribeReportOpen(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function requestReportOpen(id: string): void {
  pending = { id };
  for (const listener of listeners) listener();
}
export function consumeReportOpen(request: NonNullable<
  typeof pending
>): boolean {
  if (pending !== request) return false;
  pending = null;
  for (const listener of listeners) listener();
  return true;
}
