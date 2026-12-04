import { defineRpc } from "@getpaseo/plugin";
import { configPreviewSchema, confirmationSchema, credentialModesSchema, rollbackPreviewSchema, syncModelSchema } from "./sync-model.ts";
import { z } from "zod";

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


export const evolutionScopeSchema = z.enum(["global", "project", "all"]);
export const publishModeSchema = z.enum(["auto", "review"]);
export const runnerAdapterSchema = z.enum(["claude-cli", "antigravity-cli", "opencode-cli", "dsh-cli", "codex-cli", "openai-compatible", "mock"]);
export const sourceNames = ["claude", "antigravity", "dsh", "opencode", "codex"] as const;
export const targetNames = [...sourceNames, "shared-agents"] as const;
export const emptyInput = z.object({}).default({});
const record = z.record(z.string(), z.unknown());
const error = z.string().nullable();
const text = z.string().trim().min(1);
const schedulerBackendSchema = z.enum(["systemd", "cron", "launchd", "windows-task", "none"]);
export const scheduleSchema = z.object({
  timezone: z.string(),
  syncCron: z.string(),
  dailyEvolveCron: z.string(),
  weeklyEvolveCron: z.string(),
});
export const fallbackPlanSchema = z.object({
  sync: z.array(text).nonempty().optional(), daily: z.array(text).nonempty().optional(), weekly: z.array(text).nonempty().optional(),
});
export type FallbackPlan = z.infer<typeof fallbackPlanSchema>;
export const schedulerHealthSchema = z.object({
  ok: z.boolean(),
  backend: schedulerBackendSchema,
  details: z.array(z.string()),
  schedule: scheduleSchema,
  available: z.boolean().optional(),
  unavailableReason: z.string().optional(),
  platform: z.string().optional(),
});
const fallbackTaskSchema = z.enum(["sync", "daily", "weekly"]);
export const fallbackSchedulerSchema = z.object({
  enabled: z.boolean(), active: z.boolean(), reason: z.string().nullable(),
  jobs: z.array(z.object({
    task: fallbackTaskSchema, nextAt: z.iso.datetime().nullable(),
    last: z.object({ at: z.iso.datetime(), ok: z.boolean(), message: z.string() }).nullable(),
  })),
});
export type FallbackSchedulerStatus = z.infer<typeof fallbackSchedulerSchema>;
export type FallbackTask = z.infer<typeof fallbackTaskSchema>;

export const runnerSchema = z.looseObject({
  adapter: runnerAdapterSchema,
  model: z.string(),
  timeoutSeconds: z.number().positive(),
  effort: z.string().optional(),
});
const providerModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.array(z.object({ id: z.string(), label: z.string() })),
  defaultThinkingOptionId: z.string().nullable().optional(),
});
export const providerCatalogSchema = z.partialRecord(runnerAdapterSchema, z.object({
  available: z.boolean(),
  providerId: z.string().optional(),
  models: z.array(providerModelSchema),
}));
export type ProviderCatalog = z.infer<typeof providerCatalogSchema>;
const primaryDefault = { adapter: "claude-cli", model: "default", timeoutSeconds: 600 } as const;
const scheduleDefaults = { timezone: "Asia/Shanghai", syncCron: "0 */6 * * *", dailyEvolveCron: "0 3 * * *", weeklyEvolveCron: "0 4 * * 0" };
export const projectEntrySchema = z.looseObject({
  id: text,
  name: text,
  rootPath: text,
  enabled: z.boolean(),
  publishMode: publishModeSchema,
  syncClaudeProjectRules: z.boolean(),
  syncSkills: z.boolean(),
});

export const evolverConfigSchema = z.looseObject({
  schemaVersion: z.number().optional(),
  syncModel: syncModelSchema.optional(),
  pack: z.looseObject({ remoteUrl: z.string().nullable().default(null), branch: text.default("main"),
    credentials: credentialModesSchema.optional(), syncTtlHours: z.number().positive().default(4) }).prefault({}),
  runner: z.looseObject({
    primary: runnerSchema.default(primaryDefault),
    fallback: runnerSchema.nullable().default(null),
    reviewer: runnerSchema.nullable().default(null),
  }).prefault({}),
  schedule: scheduleSchema.partial().transform((value) => ({ ...scheduleDefaults, ...value })).prefault({}),
  sources: z.looseObject({ enabled: z.array(z.enum(sourceNames)).default([]) }).prefault({}),
  targets: z.looseObject({
    enabled: z.array(z.enum(targetNames)).default([]),
    claudeMode: z.enum(["rules", "claude-md"]).default("rules"),
    syncHooks: z.boolean().default(true),
  }).prefault({}),
  publish: z.looseObject({
    mode: publishModeSchema.default("auto"),
    autoGitCommitTag: z.boolean().default(true),
    autoGitPush: z.boolean().default(false),
  }).prefault({}),
  projects: z.looseObject({
    defaultScope: evolutionScopeSchema.default("global"),
    crossProjectPromoteMinProjects: z.number().int().min(1).default(2),
    registered: z.array(projectEntrySchema).default([]),
  }).prefault({}),
  redaction: z.looseObject({
    denylistPatterns: z.array(z.string()).default([]),
    globalDenylistPatterns: z.array(z.string()).default([]),
  }).prefault({}),
});

export const workspaceSchema = z.object({ workspaceId: text, title: z.string(), cwd: text });
export const subscribeResultSchema = z.looseObject({
  skipped: z.boolean(), reason: z.string().optional(), pulled: z.boolean(), version: z.string().nullable(),
  syncedTargets: z.array(z.string()), scheduler: z.union([z.string(), record]), warnings: z.array(z.string()).optional(),
});
export const doctorCheckSchema = z.object({ name: z.string(), status: z.enum(["ok", "warn", "fail", "info"]), detail: z.string() });
export const runCommands = ["sync", "collect", "eval", "evolve", "rollback", "subscribe", "scheduler", "project", "review"] as const;
export const runStatuses = ["ok", "warn", "error", "skipped"] as const;
export const runTriggers = ["scheduler", "paseo", "cli", "hook"] as const;
export const runLogEntrySchema = z.object({
  id: z.string(), startedAt: z.string(), finishedAt: z.string(), durationMs: z.number(),
  command: z.enum(runCommands), action: z.string().optional(), scope: evolutionScopeSchema.optional(),
  trigger: z.enum(runTriggers), status: z.enum(runStatuses),
  versionBefore: z.string().nullable().optional(), versionAfter: z.string().nullable().optional(),
  summary: z.string(), error: z.string().nullable().optional(), details: record.optional(),
  runnerFailure: z.object({
    runner: runnerAdapterSchema, exitCode: z.number().int().nullable(),
    code: z.string().optional(), signal: z.string().optional(), stderrTail: z.string(),
  }).optional(),
});
export const projectListEntrySchema = projectEntrySchema.extend({
  packVersion: z.string().nullable(),
  principleCount: z.number(),
  pendingReviewsCount: z.number(),
  snapshotCount: z.number(),
});
const reviewDigest = z.string().regex(/^[a-f0-9]{64}$/);
const reviewBinding = { contentSha256: reviewDigest.optional(), baseVersion: z.string().optional() };
const reviewPrinciple = z.object({ id: z.string(), action: z.string(), title: z.string().optional() });
const reviewEvidence = { failedSources: z.array(z.object({ source: z.string(), error: z.string() })).optional() };

function readableEntries<T extends z.ZodType>(schema: T) {
  return z.array(z.unknown()).transform((items) => items.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  }));
}

export const projectDetailsSchema = z.looseObject({
  project: projectEntrySchema,
  manifest: record.nullable(),
  packVersion: z.string().nullable(),
  snapshots: z.array(z.string()),
  pendingReviews: readableEntries(z.union([text, z.object({
    reviewArtifactPath: text, version: z.string(), createdAt: z.string().default(""), ...reviewBinding, ...reviewEvidence,
    summary: z.string().optional(), principles: readableEntries(reviewPrinciple).optional(),
  })])),
  pendingReviewsCount: z.number(),
  latestScorecard: record.nullable(),
  charter: z.string().nullable().optional(),
  reviewSummaries: z.array(z.object({
    path: z.string(), summary: z.string().nullable(), version: z.string().nullable(),
    principles: z.array(reviewPrinciple), ...reviewBinding, ...reviewEvidence,
  })).optional(),
});

export const evolverConfigGetRpc = defineRpc({
  name: "evolver.config-get", input: emptyInput,
  output: z.object({
    ok: z.boolean(), config: evolverConfigSchema.nullable(), workspaces: z.array(workspaceSchema),
    providerCatalog: providerCatalogSchema.default({}), capabilities: z.object({ checkPush: z.boolean().optional(),
      verifyPush: z.boolean().optional(), syncModel: z.literal(1).optional() }).optional(), error,
  }),
});
export const configPatchInputSchema = z.strictObject({ patch: record, reloadScheduler: z.boolean().optional(), verifyPush: z.boolean().optional(),
  rolePreview: z.literal(true).optional(), roleChoice: z.enum(["keep", "overwrite"]).optional(), confirmation: confirmationSchema.optional() });
export const evolverConfigSaveRpc = defineRpc({
  name: "evolver.config-save",
  input: z.union([configPatchInputSchema, z.strictObject({ source: z.strictObject({ remoteUrl: text.max(2048).nullable(), branch: text.max(255) }),
    confirmation: confirmationSchema.optional() })]),
  output: z.object({ ok: z.boolean(), config: evolverConfigSchema.nullable(), preview: configPreviewSchema.optional(),
    sourceStatus: z.enum(["connected", "waiting-for-initialization", "pending-conflict"]).optional(), recoveryId: text.optional(), error }),
});
export const pushCheckSchema = z.object({
  ok: z.boolean(),
  code: z.enum([
    "ok", "ok_behind", "no_remote", "no_repo", "no_commits", "auth_required",
    "permission_denied", "host_key", "network", "timeout", "error",
  ]),
  protocol: z.enum(["https", "ssh", "local", "other"]),
  remoteDisplay: z.string().nullable(),
  branch: z.string(),
  detail: z.string(),
  guidance: z.string().nullable(),
});
export const evolverPushCheckRpc = defineRpc({
  name: "evolver.push-check", input: emptyInput,
  output: z.object({ ok: z.boolean(), result: pushCheckSchema.nullable(), error }),
});
const principleSchema = z.object({
  id: z.string(), title: z.string(), domain: z.string(),
  status: z.enum(["active", "probation", "deprecated"]),
  introducedIn: z.string(), lastTouchedIn: z.string(), targetMistakeClass: z.string(), playbook: z.string(),
});
const skillSchema = z.object({ name: z.string(), path: z.string(), description: z.string() });
const manifestSchema = z.object({
  schemaVersion: z.number(), packVersion: z.string(), updatedAt: z.string(),
  coreBudget: z.object({ maxChineseChars: z.number(), maxPrinciples: z.number(), maxBytes: z.number() }),
  principles: z.array(principleSchema), skills: z.array(skillSchema), changelogSummary: z.string(),
  revertedVersionRanges: z.array(z.object({ after: z.string(), before: z.string() })).optional(),
});
const principleChangeSchema = z.object({
  action: z.enum(["add", "update", "merge", "demote", "deprecate", "promote"]),
  id: z.string(), title: z.string().optional(), domain: z.string().optional(),
  targetMistakeClass: z.string().optional(), playbook: z.string().optional(),
  trigger: z.string().optional(), actionText: z.string().optional(), antiPattern: z.string().optional(), selfCheck: z.string().optional(),
  replacesIds: z.array(z.string()).optional(), demoteToSkill: z.string().optional(), demotedGuidance: z.string().optional(),
});
const hardenMechanismSchema = z.object({
  title: z.string(), targetMistakeClass: z.string(), mechanism: z.enum(["hook", "lint", "script", "ci"]),
  description: z.string(), relatedPrincipleId: z.string().optional(),
});
const pendingGlobalReviewSchema = z.object({
  schemaVersion: z.literal(1), date: z.string(), createdAt: z.string(), version: z.string(),
  summary: z.string().default(""), repoDir: z.string(), reviewBranch: z.string().nullable().default(null), reviewArtifactPath: text,
  proposal: z.looseObject({
    principleChanges: readableEntries(principleChangeSchema).default([]), changelogBullets: z.array(z.string()).default([]),
    reportHighlights: z.array(z.string()).max(5).optional(),
  }),
  scorecard: record.nullable().default(null),
  ...reviewBinding, ...reviewEvidence, baseFingerprint: z.string().optional(), reviewCommit: z.string().optional(),
  publishedFingerprint: z.string().optional(), appliedAt: z.string().optional(), appliedVersion: z.string().optional(),
});
const candidateSchema = z.object({
  mistakeClass: z.string(), severity: z.enum(["normal", "high"]), occurrences: z.number(),
  sessionIds: z.array(z.string()), firstSeen: z.string(), lastSeen: z.string(),
  status: z.enum(["observing", "ready", "promoted", "rejected"]),
  proposedDomain: z.string(), summary: z.string(), l3RootCause: z.string().optional(),
});
export const inspectCliResultSchema = z.object({
  ok: z.literal(true), version: z.string().nullable(), remoteUrl: z.string().nullable(), branch: z.string(),
  packDir: z.string(), coreMarkdown: z.string().nullable(), manifest: manifestSchema.nullable(),
  skills: z.array(skillSchema.extend({ content: z.string().nullable() })),
  changelogMarkdown: z.string().nullable(), pendingReviews: readableEntries(pendingGlobalReviewSchema),
  hardenSuggestions: z.array(hardenMechanismSchema.extend({ id: z.string(), createdAt: z.string().optional() })),
  candidates: z.array(candidateSchema),
  recentRetros: z.array(z.object({ date: z.string(), mode: z.enum(["daily", "weekly"]).optional(), summary: z.string() })),
  rollbackTags: z.array(z.string()),
});
export const evolverInspectRpc = defineRpc({
  name: "evolver.inspect", input: emptyInput,
  output: inspectCliResultSchema.extend({
    ok: z.boolean(), branch: z.string().nullable(), packDir: z.string().nullable(), error,
    recentRetros: z.array(inspectCliResultSchema.shape.recentRetros.element.extend({ markdown: z.string().nullable() })),
  }),
});
export const reviewApplyCliResultSchema = z.object({
  ok: z.literal(true), appliedVersion: text, reviewArtifactPath: text,
  reviewBranch: z.string().nullable(), synced: z.literal(true),
});
export const evolverReviewApplyRpc = defineRpc({
  name: "evolver.review-apply", input: z.object({ reviewPath: z.string().optional(), expectedDigest: reviewDigest.optional() }).default({}),
  output: z.object({ ok: z.boolean(), appliedVersion: z.string().optional(), reviewArtifactPath: z.string().optional(), summary: z.string(), error }),
});
export type EvolverInspectResult = z.infer<typeof evolverInspectRpc.output>;
export type PendingGlobalReview = z.infer<typeof pendingGlobalReviewSchema>;
export const evolverEvolveInputSchema = z.object({
  mode: z.enum(["daily", "weekly"]), scope: evolutionScopeSchema,
  projectDir: text.optional(), dryRun: z.boolean().optional(), force: z.boolean().optional(),
});
export const evolverEvolveRpc = defineRpc({
  name: "evolver.evolve",
  input: z.union([
    evolverEvolveInputSchema.extend({ background: z.boolean().optional() }),
    z.object({ operation: z.literal("status") }),
  ]),
  output: z.object({
    ok: z.boolean(), action: z.string().optional(), version: z.string().optional(), summary: z.string(),
    raw: record.nullable(), error, runId: z.string().optional(), pending: z.boolean().optional(),
  }),
});
export const evolverRollbackRpc = defineRpc({
  name: "evolver.rollback", input: z.union([
    z.strictObject({ operation: z.literal("revert"), revertTag: text, reason: text, projectId: text.optional() }),
    z.strictObject({ operation: z.literal("preview"), toTag: text, projectId: text.optional() }),
    z.strictObject({ operation: z.literal("restore"), toTag: text, reason: text,
      expectedHead: text.optional(), projectId: text.optional(), confirmation: confirmationSchema }),
  ]),
  output: z.object({ ok: z.boolean(), rolledBackTo: z.string().optional(), summary: z.string(), warnings: z.array(z.string()).optional(),
    preview: rollbackPreviewSchema.optional(), error }),
});
const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
const credentialStatus = z.object({ configured: z.boolean(), username: z.string().optional(), publicKey: z.string().optional(),
  fingerprint: fingerprint.optional() });
export const evolverCredentialsRpc = defineRpc({
  name: "evolver.credentials",
  input: z.union([
    z.strictObject({ action: z.enum(["ssh-status", "ssh-generate"]) }),
    z.strictObject({ action: z.enum(["https-status", "https-clear", "ssh-inspect-host", "test"]), source: text.max(2048) }),
    z.strictObject({ action: z.literal("ssh-select"), publicKeyPath: text.max(2048) }),
    z.strictObject({ action: z.literal("ssh-trust-host"), source: text.max(2048), fingerprint: fingerprint.optional() }),
  ]),
  output: z.object({ ok: z.boolean(), status: credentialStatus.optional(),
    host: z.object({ host: text, port: z.number().int(), fingerprints: z.array(fingerprint) }).optional(),
    pushCheck: pushCheckSchema.optional(), testStatus: z.string().optional(), error }),
});
export const evolverHttpsCredentialWriteRpc = defineRpc({
  name: "evolver.https-credential-write",
  input: z.strictObject({ source: text.max(2048), username: text.max(1024), token: z.string().min(1).max(8192) }),
  output: z.object({ ok: z.boolean(), error }),
});
export const evolverCoreInstallRpc = defineRpc({
  name: "evolver.core-install",
  input: z.object({
    source: z.string().optional(), packUrl: z.string().optional(),
    installScheduler: z.boolean().optional(), force: z.boolean().optional(),
    allowDowngrade: z.boolean().optional(),
    retryAutoUpgrade: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(), installedVersion: error, cliPath: error, evolverHome: z.string(),
    coreDir: error, shimPath: error, packVersion: error, syncedTargets: z.array(z.string()),
    scheduler: error, doctor: z.object({ ok: z.boolean(), checks: z.array(doctorCheckSchema) }).nullable(),
    warnings: z.array(z.string()), error,
  }),
});
export const evolverCoreUninstallRpc = defineRpc({
  name: "evolver.core-uninstall",
  input: z.object({ deleteConfig: z.boolean().optional(), deleteData: z.boolean().optional(), keepCore: z.boolean().optional() }),
  output: z.object({
    ok: z.boolean(), configRemoved: z.boolean(), dataRemoved: z.boolean(), coreRemoved: z.boolean(),
    removedDataPaths: z.array(z.string()), removedShims: z.array(z.string()), preservedPaths: z.array(z.string()),
    warnings: z.array(z.string()), error,
  }),
});

export type EvolverCoreInstallInput = z.input<typeof evolverCoreInstallRpc.input>;
export type EvolverCoreInstallResult = z.output<typeof evolverCoreInstallRpc.output>;
export type EvolverCoreUninstallInput = z.input<typeof evolverCoreUninstallRpc.input>;
export type EvolverCoreUninstallResult = z.output<typeof evolverCoreUninstallRpc.output>;

export const evolverDoctorRpc = defineRpc({
  name: "evolver.doctor", input: emptyInput,
  output: z.object({ ok: z.boolean(), reportOk: z.boolean(), checks: z.array(doctorCheckSchema), error }),
});
export const evolverSchedulerRpc = defineRpc({
  name: "evolver.scheduler", input: z.object({
    action: z.enum(["status", "install", "uninstall"]), schedule: scheduleSchema.partial().optional(),
    backend: z.enum(["auto", "systemd", "cron", "launchd", "windows-task"]).optional(),
  }),
  output: z.object({
    ok: z.boolean(), schedulerOk: z.boolean(), backend: schedulerBackendSchema, details: z.array(z.string()),
    schedule: scheduleSchema.nullable(), warnings: z.array(z.string()), error,
    available: z.boolean().optional(), unavailableReason: z.string().optional(), platform: z.string().optional(),
    fallbackScheduler: fallbackSchedulerSchema.optional(),
    fallbackPlan: fallbackPlanSchema.optional(),
  }),
});
export const evolverLogsRpc = defineRpc({
  name: "evolver.logs", input: z.object({
    limit: z.number().int().optional(), command: z.enum(runCommands).optional(),
    commands: z.array(z.enum(runCommands)).optional(),
    status: z.enum(runStatuses).optional(), trigger: z.enum(runTriggers).optional(),
  }).default({}),
  output: z.object({ ok: z.boolean(), logFile: z.string().nullable(), total: z.number().int(), entries: z.array(runLogEntrySchema), skippedMalformed: z.number().int().nonnegative().optional(), error }),
});
export const evolverProjectRpc = defineRpc({
  name: "evolver.project", input: z.object({
    action: z.enum(["list", "status", "enable", "disable", "apply", "rollback", "uninstall"]),
    dir: text.optional(), dirOrId: text.optional(), name: text.optional(), publishMode: publishModeSchema.optional(),
    syncClaudeProjectRules: z.boolean().optional(), syncSkills: z.boolean().optional(),
    reviewPath: text.optional(), expectedDigest: reviewDigest.optional(), keepDefaultScope: z.boolean().optional(), toVersion: text.optional(), reason: text.optional(),
    keepConfig: z.boolean().optional(), removePrivate: z.boolean().optional(),
  }),
  output: z.object({ ok: z.boolean(), data: z.union([record, z.array(record)]).nullable(), message: z.string(), error }),
});

export type EvolverConfig = z.infer<typeof evolverConfigSchema>;
export type Schedule = z.infer<typeof scheduleSchema>;
export type WorkspaceChoice = z.infer<typeof workspaceSchema>;
export type ProjectDetails = z.infer<typeof projectDetailsSchema>;
export type RunLogEntry = z.infer<typeof runLogEntrySchema>;

export const coreAutoUpgradeSchema = z.object({
  state: z.enum(["running", "succeeded", "failed", "skipped"]),
  from: z.string().nullable(), to: z.string(), at: z.iso.datetime(),
  reason: z.string().optional(), error: z.string().optional(),
});
export type CoreAutoUpgrade = z.infer<typeof coreAutoUpgradeSchema>;

export const evolverStatusRpc = defineRpc({
  name: "evolver.status",
  input: z.object({ includeScheduler: z.boolean().optional() }).default({}),
  output: z.object({
    ok: z.boolean(),
    installed: z.boolean(),
    cliPath: z.string().nullable(),
    coreVersion: z.string().nullable().optional(),
    managedCorePath: z.string().nullable().optional(),
    coreAutoUpgrade: coreAutoUpgradeSchema.optional(),
    evolverHome: z.string(),
    packVersion: z.string().nullable(),
    lastSyncedAt: z.string().nullable(),
    lastCheckedAt: z.string().nullable(),
    lastPulledAt: z.string().nullable().optional(),
    syncModel: syncModelSchema.optional(),
    lastRemoteHead: z.string().nullable().optional(),
    lastDeploymentAt: z.string().nullable().optional(),
    publicationState: z.enum(["pending", "tag-pending", "deployment-pending"]).optional(),
    deployedTargets: z.array(z.string()),
    principleCount: z.number(),
    skillCount: z.number(),
    latestScorecard: evolverScorecardOverviewSchema.nullable(),
    recentRetros: z.array(inspectCliResultSchema.shape.recentRetros.element),
    hardenSuggestionsCount: z.number(),
    defaultScope: z.string(),
    projectsCount: z.number(),
    projects: z.array(evolverProjectOverviewSchema),
    remoteUrl: z.string().nullable().default(null),
    scheduler: schedulerHealthSchema.nullable().default(null),
    fallbackScheduler: fallbackSchedulerSchema.optional(),
    hostname: z.string().optional(),
    schedule: scheduleSchema.nullable().default(null),
    rollbackTags: z.array(z.string()).default([]),
    recentRunCount: z.number().int().default(0),
    error: z.string().nullable(),
  }),
});

export const evolverSyncRpc = defineRpc({
  name: "evolver.sync",
  input: z
    .object({
      force: z.boolean().optional(),
    })
    .default({}),
  output: z.object({
    ok: z.boolean(),
    skipped: z.boolean(),
    reason: z.string().nullable(),
    version: z.string().nullable(),
    syncedTargets: z.array(z.string()),
    warnings: z.array(z.string()),
    error: z.string().nullable(),
    pulled: z.boolean().optional(),
    publication: z.enum(["published", "pending", "tag-pending"]).optional(),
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

export type EvolverProjectOverview = z.infer<typeof evolverProjectOverviewSchema>;
export type EvolverStatusResult = z.infer<typeof evolverStatusRpc.output>;
export type EvolverSyncResult = z.infer<typeof evolverSyncRpc.output>;
export type EvolverRecordMistakeInput = z.infer<typeof evolverRecordMistakeInputSchema>;
export type EvolverRecordMistakeResult = z.infer<typeof evolverRecordMistakeRpc.output>;
export type EvolverDryRunResult = z.infer<typeof evolverEvolveDryRunRpc.output>;
export type EvolverLookupMatch = z.infer<typeof evolverLookupMatchSchema>;
export type EvolverLookupResult = z.infer<typeof evolverLookupResultSchema>;
