import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { EvolutionProposal, PackManifest, RedactedIncident } from "../src/types.js";

function built<T>(relative: string): Promise<T> {
  return import(new URL("../dist/" + relative, import.meta.url).href) as Promise<T>;
}

const [
  { createDefaultConfig, saveConfig },
  { lastSuccessfulDailyFinishFromRunLog, loadEvolveState, resolveDailyReviewWindow },
  { runEvolve },
  { resolvePaths },
  { appendJsonl, ensureDir, writeJsonAtomic },
  { formatDateInTimezone },
] = await Promise.all([
  built<typeof import("../src/config.js")>("config.js"),
  built<typeof import("../src/evolve/evolve-state.js")>("evolve/evolve-state.js"),
  built<typeof import("../src/evolve/evolver.js")>("evolve/evolver.js"),
  built<typeof import("../src/paths.js")>("paths.js"),
  built<typeof import("../src/utils/fs.js")>("utils/fs.js"),
  built<typeof import("../src/utils/time.js")>("utils/time.js"),
]);

const TZ = "Asia/Shanghai";
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function setupEnv(t: { after(fn: () => void): void }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ae-wm-boot-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const homeDir = path.join(tmp, "home");
  const paths = resolvePaths({ homeDir, evolverHome: path.join(homeDir, ".agent-evolver") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.schedule.timezone = TZ;
  config.paseo.enabled = "off";
  config.sources.enabled = [];
  config.sources.autoDetect = false;
  config.targets.enabled = ["shared-agents"];
  config.publish.mode = "auto";
  config.publish.autoGitCommitTag = false;
  config.publish.autoGitPush = false;
  config.runner.primary = { adapter: "mock", model: "fixture", timeoutSeconds: 10 };
  config.runner.reviewer = null;
  const manifest: PackManifest = {
    schemaVersion: 1,
    packVersion: "1.0.0",
    updatedAt: "2026-12-01T00:00:00.000Z",
    coreBudget: { maxChineseChars: 2200, maxPrinciples: 14, maxBytes: 12000 },
    principles: [],
    skills: [],
    changelogSummary: "Initial",
  };
  ensureDir(paths.defaultPackRepo);
  writeJsonAtomic(path.join(paths.defaultPackRepo, "manifest.json"), manifest);
  fs.writeFileSync(path.join(paths.defaultPackRepo, "CORE.md"), "# 通用方法论\n\n## 核心认知原则\n");
  saveConfig(paths, config);
  return { paths, config };
}

function incident(id: string, createdAtIso: string, fileDate?: string): RedactedIncident {
  return {
    id,
    date: fileDate ?? formatDateInTimezone(new Date(createdAtIso), TZ),
    arcId: `arc-${id}`,
    sources: ["claude"],
    sessionIds: [`sess-${id}`],
    effectiveVersion: "1.0.0",
    signalType: "USER_CORRECTION",
    severity: "high",
    summary: `Incident ${id}`,
    contextExcerpt: `Evidence ${id}`,
    createdAt: createdAtIso,
    occurredAt: createdAtIso,
    scope: "global",
  };
}

function noChange(): EvolutionProposal {
  return {
    bumpLevel: "none",
    analysisSummary: "仅记录候选",
    principleChanges: [],
    skillUpdates: [],
    selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "" },
  } as unknown as EvolutionProposal;
}

function writeRunLog(file: string, entries: Array<Record<string, unknown>>) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

test("first daily run after upgrade bootstraps from the last successful run in runs.jsonl", async (t) => {
  const { paths, config } = setupEnv(t);
  const now = Date.now();
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const lastOkStart = iso(3 * DAY);
  const lastOkFinish = iso(3 * DAY - 2 * 60 * 1000);

  // Legacy single-scope success 3 days ago, then two failed scoped nights, plus a
  // more recent explicit --date replay that must not count as a daily success.
  writeRunLog(paths.runsLogFile, [
    { command: "evolve", action: "daily", scope: "global", status: "ok", trigger: "scheduler",
      startedAt: lastOkStart, finishedAt: lastOkFinish, summary: "Evolution: no_change" },
    { command: "evolve", action: "daily", scope: "all", status: "error", trigger: "scheduler",
      startedAt: iso(2 * DAY), finishedAt: iso(2 * DAY), summary: "evolve daily failed" },
    { command: "evolve", action: "daily", scope: "all", status: "error", trigger: "scheduler",
      startedAt: iso(DAY), finishedAt: iso(DAY), summary: "evolve daily failed",
      details: { units: [{ unit: "project", projectId: "p1", status: "completed", action: "no_incidents" }] } },
    { command: "evolve", action: "daily", scope: "global", status: "ok", trigger: "cli",
      startedAt: iso(12 * HOUR), finishedAt: iso(12 * HOUR), summary: "Evolution: no_change",
      details: { explicitDate: true } },
  ]);

  // Collected and reviewed by the last success itself (between its start and finish)
  // vs. missed during the failed nights.
  const reviewed = incident("already-reviewed", iso(3 * DAY - 60 * 1000));
  const missedOld = incident("missed-2d-plus", iso(2 * DAY + 6 * HOUR));
  const missedRecent = incident("missed-1h", iso(HOUR));
  for (const inc of [reviewed, missedOld, missedRecent]) appendJsonl(path.join(paths.incidentsDir, inc.date + ".jsonl"), inc);

  assert.equal(lastSuccessfulDailyFinishFromRunLog(paths.runsLogFile, { unit: "global" }), Date.parse(lastOkFinish));
  assert.equal(lastSuccessfulDailyFinishFromRunLog(paths.runsLogFile, { unit: "project", projectId: "p1" }), now - DAY);
  assert.equal(lastSuccessfulDailyFinishFromRunLog(paths.runsLogFile, { unit: "project", projectId: "other" }), undefined);

  let prompt = "";
  const result = await runEvolve(config, paths, {
    mode: "daily", skipCollect: true,
    mockHandler: (p) => { prompt = p; return JSON.stringify(noChange()); },
  });
  assert.equal(result.action, "no_change");
  assert.match(prompt, /missed-2d-plus/);
  assert.match(prompt, /missed-1h/);
  assert.doesNotMatch(prompt, /already-reviewed/);
  assert.equal(result.reviewWindow?.from, lastOkFinish);
  assert.ok(loadEvolveState(paths.evolveStateFile).lastSuccessfulDailyAt);
});

test("without any history the 2-day fallback selects by recorded time, not file date", (t) => {
  const { paths } = setupEnv(t);
  const now = Date.now();
  const window = resolveDailyReviewWindow({
    stateFile: paths.evolveStateFile, nowMs: now, timezone: TZ,
    bootstrapFromMs: () => lastSuccessfulDailyFinishFromRunLog(paths.runsLogFile, { unit: "global" }),
  });
  assert.equal(window.source, "fallback_2d");
  assert.equal(window.toMs - window.fromMs, 2 * DAY);

  const watermarked = resolveDailyReviewWindow({
    stateFile: paths.evolveStateFile, nowMs: now, timezone: TZ,
    bootstrapFromMs: () => now - 5 * DAY,
  });
  assert.equal(watermarked.source, "run_log");
  assert.equal(watermarked.fromMs, now - 5 * DAY);

  writeJsonAtomic(paths.evolveStateFile, { schemaVersion: 1, lastSuccessfulDailyAt: new Date(now - DAY).toISOString() });
  let consulted = false;
  const persisted = resolveDailyReviewWindow({
    stateFile: paths.evolveStateFile, nowMs: now, timezone: TZ,
    bootstrapFromMs: () => { consulted = true; return now - 5 * DAY; },
  });
  assert.equal(persisted.source, "watermark");
  assert.equal(consulted, false);
});

test("2-day fallback keeps an incident whose file date is older but which was recorded recently", async (t) => {
  const { paths, config } = setupEnv(t);
  const now = Date.now();
  const oldFileDate = formatDateInTimezone(new Date(now - 3 * DAY), TZ);
  const lateRecorded = incident("late-recorded", new Date(now - 20 * HOUR).toISOString(), oldFileDate);
  appendJsonl(path.join(paths.incidentsDir, oldFileDate + ".jsonl"), lateRecorded);
  let prompt = "";
  await runEvolve(config, paths, {
    mode: "daily", skipCollect: true,
    mockHandler: (p) => { prompt = p; return JSON.stringify(noChange()); },
  });
  assert.match(prompt, /late-recorded/);
});
