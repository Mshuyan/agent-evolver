import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** One remote Paseo host entry in a sync push report. */
export const evolverHostEntrySchema = z.object({
  label: z.string(),
  serverId: z.string().nullable(),
  /** Raw host status from the Paseo host directory (online/offline/error/connecting/disabled). */
  status: z.string(),
  online: z.boolean(),
  /** Whether a sync dispatch was actually attempted on this host. */
  dispatched: z.boolean(),
  /** Dispatch outcome; null when nothing was dispatched. */
  ok: z.boolean().nullable(),
  detail: z.string().nullable(),
});

/** Aggregate report of the optional online-host push step. */
export const evolverHostReportSchema = z.object({
  /** False when the Paseo SDK exposes no host directory API. */
  supported: z.boolean(),
  enabled: z.boolean(),
  onlineCount: z.number(),
  offlineCount: z.number(),
  hosts: z.array(evolverHostEntrySchema),
  note: z.string().nullable(),
});

/** Compact overview of the latest daily version scorecard. */
export const evolverScorecardOverviewSchema = z.object({
  date: z.string(),
  activeVersion: z.string().nullable(),
  totalIncidents: z.number(),
  rollbackDecision: z.object({
    shouldRollback: z.boolean(),
    tier: z.string(),
    reason: z.string(),
  }),
});

export const evolverProjectOverviewSchema = z.object({
  id: z.string(),
  name: z.string(),
  rootPath: z.string(),
  enabled: z.boolean(),
  publishMode: z.enum(["auto", "review"]),
  packVersion: z.string().nullable(),
  principleCount: z.number(),
  pendingReviewsCount: z.number(),
});

export const evolverStatusRpc = defineRpc({
  name: "evolver.status",
  input: z.object({}).default({}),
  output: z.object({
    ok: z.boolean(),
    installed: z.boolean(),
    cliPath: z.string().nullable(),
    evolverHome: z.string(),
    packVersion: z.string().nullable(),
    lastSyncedAt: z.string().nullable(),
    lastCheckedAt: z.string().nullable(),
    deployedTargets: z.array(z.string()),
    principleCount: z.number(),
    skillCount: z.number(),
    latestScorecard: evolverScorecardOverviewSchema.nullable(),
    recentRetros: z.array(z.object({ date: z.string(), summary: z.string() })),
    hardenSuggestionsCount: z.number(),
    defaultScope: z.string(),
    projectsCount: z.number(),
    projects: z.array(evolverProjectOverviewSchema),
    error: z.string().nullable(),
  }),
});

export const evolverSyncRpc = defineRpc({
  name: "evolver.sync",
  input: z
    .object({
      force: z.boolean().optional(),
      pushHosts: z.boolean().optional(),
    })
    .default({}),
  output: z.object({
    ok: z.boolean(),
    skipped: z.boolean(),
    reason: z.string().nullable(),
    version: z.string().nullable(),
    syncedTargets: z.array(z.string()),
    warnings: z.array(z.string()),
    hostReport: evolverHostReportSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const evolverRecordMistakeInputSchema = z.object({
  summary: z.string().min(1),
  severity: z.enum(["normal", "high"]).default("normal"),
  source: z.string().default("paseo"),
  principle: z.string().optional(),
  sessionId: z.string().optional(),
  context: z.string().optional(),
  scope: z.enum(["global", "project"]).optional(),
  projectDir: z.string().optional(),
});

export const evolverRecordMistakeRpc = defineRpc({
  name: "evolver.record-mistake",
  input: evolverRecordMistakeInputSchema,
  output: z.object({
    ok: z.boolean(),
    incidentId: z.string().nullable(),
    date: z.string().nullable(),
    message: z.string(),
    error: z.string().nullable(),
  }),
});

/** Preview only: runs `collect --dry-run` (zero LLM calls, zero writes). */
export const evolverEvolveDryRunRpc = defineRpc({
  name: "evolver.evolve-dry-run",
  input: z.object({}).default({}),
  output: z.object({
    ok: z.boolean(),
    sessionsCollected: z.number(),
    arcsStitched: z.number(),
    incidentsCreated: z.number(),
    bySource: z.record(z.string(), z.number()),
    error: z.string().nullable(),
  }),
});

/** One structured methodology lookup hit (principle card or skill document). */
export const evolverLookupMatchSchema = z.object({
  kind: z.enum(["principle", "skill"]),
  /** Principle ID (P-XXX-NN or PP-XXX-NN) or skill name (methodology-* or project-*). */
  id: z.string(),
  title: z.string(),
  excerpt: z.string(),
  /** Source pointer relative to the global pack or project root. */
  path: z.string(),
  scope: z.enum(["global", "project"]).optional(),
});

export const evolverLookupResultSchema = z.object({
  ok: z.boolean(),
  query: z.string(),
  matches: z.array(evolverLookupMatchSchema),
  error: z.string().nullable(),
});

export type EvolverHostEntry = z.infer<typeof evolverHostEntrySchema>;
export type EvolverHostReport = z.infer<typeof evolverHostReportSchema>;
export type EvolverProjectOverview = z.infer<typeof evolverProjectOverviewSchema>;
export type EvolverStatusResult = z.infer<typeof evolverStatusRpc.output>;
export type EvolverSyncResult = z.infer<typeof evolverSyncRpc.output>;
export type EvolverRecordMistakeInput = z.infer<typeof evolverRecordMistakeInputSchema>;
export type EvolverRecordMistakeResult = z.infer<typeof evolverRecordMistakeRpc.output>;
export type EvolverDryRunResult = z.infer<typeof evolverEvolveDryRunRpc.output>;
export type EvolverLookupMatch = z.infer<typeof evolverLookupMatchSchema>;
export type EvolverLookupResult = z.infer<typeof evolverLookupResultSchema>;
