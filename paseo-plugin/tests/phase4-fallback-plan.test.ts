import assert from "node:assert/strict";
import test from "node:test";
import { createFallbackScheduler } from "../server/fallback-scheduler.ts";

test("Paseo fallback uses the core's shifted alternatives, with no base-Cron fallback for missing tasks", async () => {
  const now = Date.parse("2026-01-03T23:40:00.000Z");
  const fallback = createFallbackScheduler(async () => ({
    enabled: true, available: false, tasks: ["daily", "weekly"],
    schedule: { timezone: "UTC", syncCron: "0 */6 * * *", dailyEvolveCron: "45 23 * * *", weeklyEvolveCron: "55 23 * * 6" },
    plans: { daily: ["10 0 * * *", "45 23 * * *"], weekly: ["20 0 * * 0"] },
    run: async () => ({ ok: true, message: "fixture" }),
  }), { now: () => now, after: () => () => {} });
  await fallback.refresh();
  assert.deepEqual(fallback.status().jobs.map(({ nextAt }) => nextAt),
    [null, "2026-01-03T23:45:00.000Z", "2026-01-04T00:20:00.000Z"]);
  fallback.dispose();
  const missing = createFallbackScheduler(async () => ({
    enabled: true, available: false, tasks: ["weekly"], plans: {},
    schedule: { timezone: "UTC", syncCron: "0 */6 * * *", dailyEvolveCron: "45 23 * * *", weeklyEvolveCron: "55 23 * * 6" },
    run: async () => ({ ok: true, message: "fixture" }),
  }), { now: () => now, after: () => () => {} });
  await missing.refresh();
  assert.equal(missing.status().active, false);
  assert.match(missing.status().reason ?? "", /没有确认/);
  missing.dispose();
});
