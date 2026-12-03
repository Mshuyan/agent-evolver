export function parseRetroName(name: string): { date: string; mode?: "daily" | "weekly" } | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})(?:-(daily|weekly))?\.md$/.exec(name);
  if (!match) return;
  const date = match[1]!;
  const time = new Date(date + "T00:00:00.000Z");
  if (!Number.isFinite(time.getTime()) || time.toISOString().slice(0, 10) !== date) return;
  const mode = match[2] as "daily" | "weekly" | undefined;
  return { date, ...(mode ? { mode } : {}) };
}
