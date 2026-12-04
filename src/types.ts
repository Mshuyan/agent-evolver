export type SourceName = "claude" | "antigravity" | "dsh" | "opencode" | "codex";

export interface FailedSource {
  source: SourceName;
  error: string;
}

export type TargetName =
  | "claude"
  | "antigravity"
  | "dsh"
  | "opencode"
  | "codex"
  | "shared-agents";

/**
 * OS scheduler backends. `sync/scheduler.ts` currently implements the
 * "systemd" | "cron" subset inline; this canonical union also covers the
 * Phase 2 platforms and the explicit "none" opt-out.
 */
export type SchedulerBackend = "systemd" | "cron" | "launchd" | "windows-task" | "none";

export type RunnerAdapterName =
  | "claude-cli"
  | "antigravity-cli"
  | "opencode-cli"
  | "dsh-cli"
  | "codex-cli"
  | "openai-compatible"
  | "mock";

export interface RunnerSpec {
  adapter: RunnerAdapterName;
  model: string;
  timeoutSeconds: number;
  effort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | (string & {});
  baseUrl?: string;
  apiKeyEnv?: string;
  mockResponsePath?: string;
}

export type EvolutionScope = "global" | "project" | "all";

export type RunTrigger = "cli" | "scheduler" | "paseo" | "hook";
export type RunLogStatus = "ok" | "warn" | "error" | "skipped";
export type RunLogCommand = "sync" | "collect" | "eval" | "evolve" | "rollback" | "subscribe" | "scheduler" | "project" | "review";
export type ScheduledEntryStage = "arguments" | "module_load" | "configuration";
export type ScheduledEntryError = "invalid_arguments" | "module_load_failed" | "invalid_configuration";

export interface RuntimeMetadata {
  schemaVersion: 1;
  cliEntryPath: string;
  nodeExecPath: string;
  platform: NodeJS.Platform;
  packageVersion: string;
  updatedAt: string;
}

export interface RunnerFailure {
  runner: RunnerAdapterName;
  exitCode: number | null;
  code?: string;
  signal?: string;
  stderrTail: string;
}

export interface RunLogEntry {
  id: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  command: RunLogCommand | "unknown";
  action?: string;
  scope?: EvolutionScope;
  trigger: RunTrigger;
  status: RunLogStatus;
  versionBefore?: string | null;
  versionAfter?: string | null;
  summary: string;
  error?: string | null;
  runnerFailure?: RunnerFailure;
  details?: Record<string, unknown>;
  coreVersion?: string;
  stage?: ScheduledEntryStage;
  errorCategory?: ScheduledEntryError;
}

export type ProjectPublishMode = "auto" | "review";

/** The staged content and the live base the reviewer approved. */
export interface ReviewContentBinding {
  contentSha256: string;
  baseVersion: string;
  baseFingerprint: string;
}

export interface ProjectBudget {
  maxChineseChars: number;
  maxPrinciples: number;
  maxBytes: number;
}

export interface ProjectEvolutionEntry {
  id: string;
  name: string;
  rootPath: string;
  enabled: boolean;
  publishMode: ProjectPublishMode;
  syncClaudeProjectRules: boolean;
  syncSkills: boolean;
  createdAt: string;
}

export interface ProjectsConfig {
  defaultScope: EvolutionScope;
  registered: ProjectEvolutionEntry[];
  crossProjectPromoteMinProjects: number;
}

export interface EvolverConfig {
  schemaVersion: number;
  syncModel?: SyncModelConfig;
  pack: {
    localRepo: string;
    remoteUrl: string | null;
    branch: string;
    syncTtlHours: number;
    credentials?: PackCredentialsConfig;
  };
  sources: {
    enabled: SourceName[];
    autoDetect: boolean;
    arcStitching: {
      enabled: boolean;
      maxGapMinutes: number;
    };
  };
  targets: {
    enabled: TargetName[];
    claudeMode: "rules" | "claude-md";
    syncHooks: boolean;
  };
  runner: {
    primary: RunnerSpec;
    fallback: RunnerSpec | null;
    reviewer: RunnerSpec | null;
    /**
     * Proxy URL (http, https, socks5 or socks5h) for command-line runner processes,
     * applied to every trigger. Loopback stays direct. In-process openai-compatible
     * requests do not use it.
     */
    proxy?: string | null;
  };
  schedule: {
    timezone: string;
    syncCron: string;
    dailyEvolveCron: string;
    weeklyEvolveCron: string;
  };
  publish: {
    mode: "auto" | "review";
    autoGitCommitTag: boolean;
    autoGitPush: boolean;
  };
  rollback: {
    immediateMinSessions: number;
    windowMinDays: number;
    windowMinSessions: number;
  };
  redaction: {
    denylistPatterns: string[];
    globalDenylistPatterns?: string[];
  };
  paseo: {
    enabled: "auto" | "always" | "off";
    hostUrl: string;
    pushOnlineHosts: boolean;
  };
  /** Dual-scope configuration for project-level self-evolution (Phase 4). */
  projects?: ProjectsConfig;
}

export interface SyncModelConfig {
  evolve: { enabled: boolean };
  pull: { enabled: boolean; checkOnOpen: boolean };
  push: { enabled: boolean };
}

export type PackCredentialMode = "system" | "managed";

export interface PackCredentialsConfig {
  https: { mode: PackCredentialMode };
  ssh: { mode: PackCredentialMode };
}

/** Host-only sync model. Never use this schema version for a shared manifest. */
export interface EvolverConfigV2 extends Omit<EvolverConfig, "schemaVersion" | "pack" | "targets" | "publish"> {
  schemaVersion: 2;
  pack: EvolverConfig["pack"] & { credentials: PackCredentialsConfig };
  syncModel: SyncModelConfig;
  targets: Omit<EvolverConfig["targets"], "syncHooks">;
  publish: Omit<EvolverConfig["publish"], "autoGitPush">;
}

export type PrincipleStatus = "active" | "probation" | "deprecated";

export interface CoreBudget {
  maxChineseChars: number;
  maxPrinciples: number;
  maxBytes: number;
}

export interface PrincipleMeta {
  id: string;
  title: string;
  domain: string;
  status: PrincipleStatus;
  introducedIn: string;
  lastTouchedIn: string;
  targetMistakeClass: string;
  playbook: string;
}

export interface SkillMeta {
  name: string;
  path: string;
  description: string;
}

export interface RevertedVersionRange {
  after: string;
  before: string;
}

export interface PackManifest {
  schemaVersion: number;
  packVersion: string;
  updatedAt: string;
  coreBudget: CoreBudget;
  principles: PrincipleMeta[];
  skills: SkillMeta[];
  changelogSummary: string;
  revertedVersionRanges?: RevertedVersionRange[];
}

export interface LintIssue {
  severity: "error" | "warning";
  code: string;
  file: string;
  message: string;
}

export interface LintResult {
  ok: boolean;
  issues: LintIssue[];
  stats: {
    chineseChars: number;
    coreBytes: number;
    principleCount: number;
    skillCount: number;
  };
}

export interface ToolEvent {
  callId?: string;
  name: string;
  command?: string;
  filePaths?: string[];
  isError: boolean;
  outputPreview?: string;
  timestamp?: string;
}

export type TurnOrigin = "human" | "subagent" | "skill" | "system";
export type ToolKind = "code_edit" | "doc_edit" | "bookkeeping" | "verify" | "exec" | "other";

export interface NormalizedTurn {
  origin?: TurnOrigin;
  index: number;
  role: "user" | "assistant" | "system";
  timestamp: string;
  text: string;
  toolCalls: ToolEvent[];
  apiError?: string;
}

export type FrictionSignalType =
  | "USER_CORRECTION"
  | "REPEAT_COMMAND_FAILURE"
  | "UNVERIFIED_COMPLETION"
  | "EDIT_REVERT_THRASHING"
  | "TOOL_OR_PERMISSION_LOOP"
  | "SESSION_REVIEW_SAMPLE"
  | "MANUAL_RECORD";

export interface FrictionSignal {
  type: FrictionSignalType;
  severity: "normal" | "high";
  turnIndex: number;
  summary: string;
  evidenceExcerpt: string;
  suspectedOverridePrincipleId?: string;
  filePaths?: string[];
}

export interface NormalizedSession {
  source: SourceName;
  sessionId: string;
  cwd: string | null;
  paseoWorkspaceId?: string | null;
  startedAt: string;
  endedAt: string;
  effectiveVersion: string | null;
  model?: string | null;
  turns: NormalizedTurn[];
  frictionSignals: FrictionSignal[];
  touchedFiles: string[];
  referencedSessionIds: string[];
  /** Methodology skill files read during the session (reach evidence). */
  skillReads?: string[];
  /** Git branch reported by the source agent, when available. */
  gitBranch?: string | null;
  /** Aggregated token usage reported by the source, when available. */
  tokenUsage?: { input: number; output: number };
}

export interface NormalizedArc {
  arcId: string;
  sources: SourceName[];
  sessionIds: string[];
  linkReason: "single" | "paseo-workspace" | "handoff-ref" | "heuristic-cwd-time";
  cwd: string | null;
  startedAt: string;
  endedAt: string;
  effectiveVersion: string | null;
  sessions: NormalizedSession[];
  frictionSignals: FrictionSignal[];
  /** Union of skill reads across the arc's sessions, when available. */
  skillReads?: string[];
  /** Git branch shared by the arc's sessions, when available. */
  gitBranch?: string | null;
  /** Aggregated token usage across the arc's sessions, when available. */
  tokenUsage?: { input: number; output: number };
}

export interface ProjectPrincipleMeta extends PrincipleMeta {}

export interface ProjectPackManifest {
  schemaVersion: 1;
  projectId: string;
  projectName: string;
  packVersion: string;
  updatedAt: string;
  budget: ProjectBudget;
  principles: ProjectPrincipleMeta[];
  skills: SkillMeta[];
  changelogSummary: string;
  revertedVersionRanges?: RevertedVersionRange[];
}

export interface CrossProjectSignal {
  targetMistakeClass: string;
  domain: string;
  projectIds?: string[];
  projectNames?: string[];
  explicitElevation?: boolean;
  sessionIds?: string[];
  severity?: "normal" | "high";
  principleTitles: string[];
  summary: string;
}

export interface RedactedIncident {
  id: string;
  date: string;
  arcId: string;
  sources: SourceName[];
  sessionIds: string[];
  effectiveVersion: string | null;
  signalType: FrictionSignalType;
  severity: "normal" | "high";
  summary: string;
  contextExcerpt: string;
  /** Explicitly violated principle, not a user override. */
  violatedPrincipleId?: string;
  suspectedOverridePrincipleId?: string;
  createdAt: string;
  /** Real session/Arc occurrence time, as opposed to the collection write time `createdAt`. */
  occurredAt?: string;
  /** Mistake class inferred by deterministic detectors or the runner, when available. */
  inferredMistakeClass?: string;
  /** Scope of the incident ("global" or "project"). */
  scope?: "global" | "project";
  /** Registered project identifier when attributed to a project. */
  projectId?: string | null;
  /** Canonical root path of the attributed project, when applicable. */
  projectRoot?: string | null;
}

/**
 * Canonical incident contract name. `RedactedIncident` is the historical name
 * used across collectors/eval; both refer to the same shape.
 */
export type IncidentRecord = RedactedIncident;

/**
 * A deterministic-mechanism hardening suggestion: turn a recurring mistake
 * class into a hook / lint rule / script / CI check instead of prose rules.
 */
export interface HardenSuggestion {
  id: string;
  title: string;
  targetMistakeClass: string;
  mechanism: "hook" | "lint" | "script" | "ci";
  description: string;
  relatedPrincipleId?: string;
  createdAt?: string;
}

export interface DeploymentRecord {
  host: string;
  version: string;
  deployedAt: string;
  targets: TargetName[];
}

export interface SyncState {
  lastCheckedAt: string;
  lastSyncedAt: string | null;
  currentVersion: string | null;
  remoteHash: string | null;
  lastRemoteTag: string | null;
}

export interface WatermarkEntry {
  mtimeMs: number;
  size: number;
  lastTimestamp?: string;
  lastLine?: number;
}

export interface WatermarkStore {
  schemaVersion: number;
  entries: Record<string, WatermarkEntry>;
}

export interface CandidateItem {
  mistakeClass: string;
  severity: "normal" | "high";
  occurrences: number;
  sessionIds: string[];
  firstSeen: string;
  lastSeen: string;
  status: "observing" | "ready" | "promoted" | "rejected";
  proposedDomain: string;
  summary: string;
  l3RootCause?: string;
  /** Evidence at or before this rollback time cannot contribute to promotion. */
  evidenceAfter?: string;
}

export interface PrincipleVerdict {
  principleId: string;
  status: PrincipleStatus;
  introducedIn: string;
  daysObserved: number;
  relevantSessions: number;
  overrideSignals: number;
  positiveEvidenceCount: number;
  verdict: "keep" | "tune" | "demote" | "harden" | "rollback" | "promote";
  rationale: string;
}

export interface RollbackDecision {
  shouldRollback: boolean;
  tier: "none" | "immediate" | "windowed";
  targetVersion: string | null;
  /** Exact publication responsible for the evaluated regression, when unambiguous. */
  revertVersion?: string;
  offendingPrincipleIds: string[];
  reason: string;
}

export interface VersionScorecard {
  date: string;
  /** Exclusive start and inclusive end of the day-scoped counts (incident recording time). */
  observedFrom?: string;
  observedTo?: string;
  activeVersion: string | null;
  totalSessionsScanned: number;
  totalArcsScanned: number;
  totalIncidents: number;
  reach: {
    deployedTargets: TargetName[];
    sessionsAttributedToLatest: number;
    sessionsAttributedToOlder: number;
    sessionsUnattributed: number;
    /** Per-skill read counts observed in scanned sessions, when available. */
    skillReadCounts?: Record<string, number>;
  };
  positiveEfficacy: {
    mistakeClassCounts: Record<string, number>;
    highSeverityCount: number;
  };
  negativeSideEffects: {
    userCorrectionCount: number;
    overrideFrictionByPrinciple: Record<string, number>;
    /** Sessions showing over-conservative behavior (needless clarifying questions etc.). */
    overConservativeCount?: number;
    /** Average turns per scanned session (turn-inflation indicator). */
    avgTurnsPerSession?: number;
    /** Total input tokens across scanned sessions, when reported. */
    totalInputTokens?: number;
    /** Total output tokens across scanned sessions, when reported. */
    totalOutputTokens?: number;
  };
  /** Per-principle optimization verdicts (canonical name: principleVerdicts). */
  verdicts: PrincipleVerdict[];
  rollbackDecision: RollbackDecision;
  /** Deterministic hardening suggestions produced alongside the scorecard. */
  hardenSuggestions?: HardenSuggestion[];
}

export interface ProposedPrincipleChange {
  action: "add" | "update" | "merge" | "demote" | "deprecate" | "promote";
  id: string;
  title: string;
  domain: string;
  targetMistakeClass: string;
  playbook: string;
  trigger: string;
  actionText: string;
  antiPattern: string;
  selfCheck: string;
  replacesIds?: string[];
  /** For `demote`: the skill the principle's operational detail sinks into. */
  demoteToSkill?: string;
  /** For `demote`: the guidance text to preserve inside the target skill. */
  demotedGuidance?: string;
}

export interface SkillUpdate {
  name: string;
  description?: string;
  appendSectionMarkdown?: string;
  sectionMarkdown?: string;
  replaceSectionHeading?: string;
  replaceBodyMarkdown?: string;
}

export type ProposedSkillUpdate = SkillUpdate;

export interface EvolutionProposal {
  analysisSummary: string;
  l0ToL3Findings: Array<{
    mistakeClass: string;
    l0Symptom: string;
    l1ActionError: string;
    l2ProcessGap: string;
    l3CognitiveRootCause: string;
    severity: "normal" | "high";
    recommendedAction: "incubate" | "promote_principle" | "update_skill" | "tune_existing" | "no_change";
    /** Optional marker emitted by project-level evolution when a lesson looks universal. */
    elevateToGlobal?: boolean;
    evidenceIncidentIds?: string[];
  }>;
  selfCritiquePass: {
    overfittingRisk: "low" | "medium" | "high";
    sideEffectRisk: "low" | "medium" | "high";
    leakageCheckPassed: boolean;
    notes: string;
    /** True when the runner omitted the self-critique pass entirely. */
    missing?: boolean;
  };
  bumpLevel: "none" | "patch" | "minor";
  changelogBullets: string[];
  /** Optional human-facing summary, separate from the changelog. */
  reportHighlights?: string[];
  principleChanges: ProposedPrincipleChange[];
  skillUpdates: ProposedSkillUpdate[];
  /** Proposed deterministic hardening mechanisms (hooks/lint/scripts/CI). */
  hardenSuggestions?: Array<{
    title: string;
    targetMistakeClass: string;
    mechanism: "hook" | "lint" | "script" | "ci";
    description: string;
    relatedPrincipleId?: string;
  }>;
}

/** Outcome of the optional independent reviewer (second-model red team). */
export interface ReviewerFeedback {
  approved: boolean;
  blockingIssues: string[];
  warnings: string[];
  notes: string;
}

/**
 * Canonical extended evolve-result contract. `evolve/evolver.ts` currently
 * declares a structurally compatible local subset (Wave 0 does not modify
 * other modules); all fields added here are optional for backward
 * compatibility with existing object literals.
 */
export interface EvolvePushResult {
  pushed: boolean;
  status: string;
  reason?: string;
  version?: string;
  aiMergedFiles: string[];
  warnings: string[];
}

export interface EvolveResult {
  action:
    | "rolled_back"
    | "published"
    | "review_pending"
    | "lint_rejected"
    | "no_change"
    | "no_incidents";
  date: string;
  scorecard: VersionScorecard;
  newIncidents?: number;
  newVersion?: string;
  push?: EvolvePushResult;
  warnings?: string[];
  rolledBackFromTag?: string;
  /** Whether deployment of the restored global pack was confirmed. */
  rollbackRedeployed?: boolean;
  lint?: LintResult;
  retroPath: string;
  proposal?: EvolutionProposal;
  /** True when runner.fallback was used instead of the primary runner. */
  usedFallback?: boolean;
  /** Identifier of the runner that actually produced the proposal. */
  runnerUsed?: string;
  /** Independent reviewer outcome, when runner.reviewer is configured. */
  reviewerOutcome?: ReviewerFeedback | null;
  /** Path to the persisted review artifact, when review mode produced one. */
  reviewArtifactPath?: string | null;
  /** Review branch name, when changes were staged on a dedicated branch. */
  reviewBranch?: string | null;
  failedSources?: FailedSource[];
  gatedDowngrades?: Array<{ id: string; action: string; targetMistakeClass: string; reason: string }>;
}
