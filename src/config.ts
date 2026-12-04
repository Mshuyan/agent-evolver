import fs from "node:fs";
import path from "node:path";
import type { EvolverPaths } from "./paths.js";
import type {
  EvolutionScope,
  EvolverConfig,
  EvolverConfigV2,
  PackCredentialsConfig,
  ProjectsConfig,
  RunnerAdapterName,
  RunnerSpec,
  SourceName,
  SyncModelConfig,
  TargetName,
} from "./types.js";
import { readJsonStrict, writeJsonAtomic } from "./utils/fs.js";
import { commandExists } from "./utils/proc.js";

export const DEFAULT_PROJECTS_CONFIG: ProjectsConfig = {
  defaultScope: "global",
  registered: [],
  crossProjectPromoteMinProjects: 2,
};
export function detectLocalSources(paths: EvolverPaths): SourceName[] {
  const detected: SourceName[] = [];
  if (fs.existsSync(paths.claudeDir)) detected.push("claude");
  if (fs.existsSync(paths.antigravityBrainDir) || fs.existsSync(paths.antigravityDir)) {
    detected.push("antigravity");
  }
  if (fs.existsSync(paths.dshDir)) detected.push("dsh");
  if (fs.existsSync(paths.opencodeDb) || fs.existsSync(paths.opencodeConfigDir)) {
    detected.push("opencode");
  }
  if (fs.existsSync(paths.codexSessionsDir)) detected.push("codex");
  return detected.length > 0 ? detected : ["claude", "antigravity", "dsh", "opencode"];
}

export function detectLocalTargets(paths: EvolverPaths): TargetName[] {
  const detected: TargetName[] = [];
  if (fs.existsSync(paths.claudeDir)) detected.push("claude");
  if (fs.existsSync(paths.antigravityDir)) detected.push("antigravity");
  if (fs.existsSync(paths.dshDir)) detected.push("dsh");
  if (fs.existsSync(paths.opencodeConfigDir)) detected.push("opencode");
  if (fs.existsSync(paths.codexDir)) detected.push("codex");
  detected.push("shared-agents");
  return detected;
}

export function detectDefaultRunner(): RunnerSpec {
  if (commandExists("claude")) {
    return { adapter: "claude-cli", model: "default", timeoutSeconds: 600 };
  }
  if (commandExists("agy")) {
    return { adapter: "antigravity-cli", model: "default", timeoutSeconds: 600 };
  }
  if (commandExists("opencode")) {
    return { adapter: "opencode-cli", model: "default", timeoutSeconds: 600 };
  }
  if (commandExists("dsh")) {
    return { adapter: "dsh-cli", model: "default", timeoutSeconds: 600 };
  }
  if (commandExists("codex")) {
    return { adapter: "codex-cli", model: "default", timeoutSeconds: 600 };
  }
  return { adapter: "claude-cli", model: "default", timeoutSeconds: 600 };
}

export interface CreateDefaultConfigOptions {
  /**
   * When false, skip PATH-based runner detection and use the static
   * claude-cli default before merging an existing config.
   */
  detectRunner?: boolean;
}

export function createDefaultConfig(
  paths: EvolverPaths,
  opts?: CreateDefaultConfigOptions
): EvolverConfig {
  const primary: RunnerSpec =
    opts?.detectRunner === false
      ? { adapter: "claude-cli", model: "default", timeoutSeconds: 600 }
      : detectDefaultRunner();
  return {
    schemaVersion: 1,
    pack: {
      localRepo: paths.defaultPackRepo,
      remoteUrl: null,
      branch: "main",
      syncTtlHours: 4,
    },
    sources: {
      enabled: detectLocalSources(paths),
      autoDetect: true,
      arcStitching: {
        enabled: true,
        maxGapMinutes: 30,
      },
    },
    targets: {
      enabled: detectLocalTargets(paths),
      claudeMode: "rules",
      syncHooks: true,
    },
    runner: {
      primary,
      fallback: null,
      reviewer: null,
    },
    schedule: {
      timezone: "Asia/Shanghai",
      syncCron: "0 */6 * * *",
      dailyEvolveCron: "0 3 * * *",
      weeklyEvolveCron: "0 4 * * 0",
    },
    publish: {
      mode: "auto",
      autoGitCommitTag: true,
      autoGitPush: false,
    },
    rollback: {
      immediateMinSessions: 2,
      windowMinDays: 2,
      windowMinSessions: 5,
    },
    redaction: {
      denylistPatterns: [],
      globalDenylistPatterns: [],
    },
    paseo: {
      enabled: "auto",
      hostUrl: "http://127.0.0.1:6767",
      pushOnlineHosts: false,
    },
    projects: {
      defaultScope: DEFAULT_PROJECTS_CONFIG.defaultScope,
      registered: [],
      crossProjectPromoteMinProjects: DEFAULT_PROJECTS_CONFIG.crossProjectPromoteMinProjects,
    },
  };
}

export function loadConfig(paths: EvolverPaths): EvolverConfig {
  const loaded = readConfigDocument(paths);
  if (!loaded) {
    // Only probe the environment when we actually need to generate defaults.
    return createDefaultConfig(paths);
  }
  if (loaded.schemaVersion === 2) return runtimeConfigFromView(resolveSyncModelConfig(paths, loaded));
  if (Object.hasOwn(loaded, "schemaVersion") && loaded.schemaVersion !== 1) {
    throw new Error("Unsupported local config schemaVersion: expected 1 or 2");
  }
  try {
    return mergeConfigPatch(loaded, createDefaultConfig(paths, { detectRunner: false }), "", "load") as EvolverConfig;
  } catch (error) {
    throw new Error("Failed to load agent-evolver config: " + (error as Error).message);
  }
}

function readConfigDocument(paths: EvolverPaths): PatchObject | undefined {
  if (!fs.existsSync(paths.configFile)) {
    return undefined;
  }

  const result = readJsonStrict<unknown>(paths.configFile);
  if (!result.ok) {
    if (result.missing) {
      // Vanished between the existence check and the read: regenerate defaults.
      return undefined;
    }
    // Never silently fall back to defaults over a corrupt user config.
    throw new Error(`Failed to load agent-evolver config: ${result.error}`);
  }
  const loaded = result.value;
  if (!isPlainObject(loaded)) {
    throw new Error(
      `Failed to load agent-evolver config: ${paths.configFile} must contain a JSON object`
    );
  }

  return loaded;
}

export function saveConfig(paths: EvolverPaths, config: EvolverConfig): void {
  if (config.schemaVersion === 2) {
    const { targets: { syncHooks, ...targets }, publish: { autoGitPush, ...publish } } = config;
    const view = { syncModel: config.syncModel, pack: { ...config.pack, credentials: config.pack.credentials } };
    validateSyncModel(view);
    if (syncHooks !== (view.syncModel.pull.enabled && view.syncModel.pull.checkOnOpen) ||
        autoGitPush !== view.syncModel.push.enabled) {
      throw new Error("Legacy Git and hook settings cannot change sync model v2");
    }
    saveSyncModelConfig(paths, { ...config, ...view, schemaVersion: 2, targets, publish });
  } else writeJsonAtomic(paths.configFile, config);
}

/** A newly disabled live policy must also stop callers holding a pre-run view. */
export function assertEvolutionEnabled(config: EvolverConfig, paths: EvolverPaths): void {
  if (config.syncModel?.evolve.enabled === false ||
      (fs.existsSync(paths.configFile) && loadConfig(paths).syncModel?.evolve.enabled === false)) {
    throw new Error("Evolution is disabled; session collection and model execution were stopped");
  }
}

export function getGlobalDenylistPatterns(config: EvolverConfig): string[] {
  return [...new Set([...config.redaction.denylistPatterns, ...(config.redaction.globalDenylistPatterns ?? [])])];
}

const VALID_ADAPTERS: ReadonlySet<string> = new Set<RunnerAdapterName>([
  "claude-cli",
  "antigravity-cli",
  "opencode-cli",
  "dsh-cli",
  "codex-cli",
  "openai-compatible",
  "mock",
]);

export function parseRunnerSpec(spec: string, current?: RunnerSpec | null): RunnerSpec {
  const trimmed = spec.trim();
  const slashIdx = trimmed.indexOf("/");
  const adapterRaw = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
  const model = slashIdx === -1 ? "default" : trimmed.slice(slashIdx + 1) || "default";

  if (!VALID_ADAPTERS.has(adapterRaw)) {
    throw new Error(
      `Unsupported runner adapter "${adapterRaw}". Allowed: ${[...VALID_ADAPTERS].join(", ")}`
    );
  }

  return {
    timeoutSeconds: current?.timeoutSeconds ?? 600,
    ...current,
    adapter: adapterRaw as RunnerAdapterName,
    model,
  };
}

const VALID_SCOPES: ReadonlySet<EvolutionScope> = new Set([
  "global",
  "project",
  "all",
]);

export const VALID_SOURCE_NAMES: ReadonlySet<string> = new Set<SourceName>([
  "claude", "antigravity", "dsh", "opencode", "codex",
]);
export const VALID_TARGET_NAMES: ReadonlySet<string> = new Set<TargetName>([
  "claude", "antigravity", "dsh", "opencode", "codex", "shared-agents",
]);

type PatchObject = Record<string, unknown>;
type ConfigAccess = "patch" | "load" | "view";
type PatchField = (value: unknown, current: unknown, key: string, access?: ConfigAccess) => unknown;
type PatchFields = Record<string, PatchField>;

function isPlainObject(value: unknown): value is PatchObject {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function field(expected: string, valid: (value: unknown) => boolean): PatchField {
  return (value, _current, key) => {
    if (!valid(value)) throw new Error("Invalid " + key + ": expected " + expected);
    return value;
  };
}

function object(fields: PatchFields, persisted: PatchFields = {}): PatchField {
  return (value, current, key, access = "patch") => {
    if (!isPlainObject(value)) throw new Error("Invalid " + (key || "config patch") + ": expected a JSON object section");
    const merged: PatchObject = isPlainObject(current) ? { ...current } : {};
    for (const [name, item] of Object.entries(value)) {
      const fullKey = key ? key + "." + name : name;
      const validate = Object.hasOwn(fields, name) ? fields[name] :
        access !== "patch" && Object.hasOwn(persisted, name) ? persisted[name] : undefined;
      if (!validate) {
        if (access === "view") {
          // Retain unknown JSON keys as data, including names like __proto__.
          Object.defineProperty(merged, name, { value: item, enumerable: true, configurable: true, writable: true });
          continue;
        }
        if (access === "load") continue;
        throw new Error("Unknown or disallowed config patch key: " + fullKey);
      }
      merged[name] = validate(item, merged[name], fullKey, access);
    }
    return merged;
  };
}

const stringField = field("a string", (v) => typeof v === "string");
const booleanField = field("a boolean", (v) => typeof v === "boolean");
const atLeastOne = field("a number >= 1", (v) => typeof v === "number" && Number.isFinite(v) && v >= 1);
const nonNegativeInt = field("a non-negative integer", (v) => typeof v === "number" && Number.isInteger(v) && v >= 0);
const oneOf = (values: Iterable<string>) => {
  const allowed = new Set(values);
  return field([...allowed].join("|"), (v) => typeof v === "string" && allowed.has(v));
};
const listOf = (allowed?: ReadonlySet<string>) => field(
  allowed ? "an array containing only " + [...allowed].join(", ") : "an array of strings",
  (v) => Array.isArray(v) && v.every((item) => typeof item === "string" && (!allowed || allowed.has(item))),
);
const nullable = (validate: PatchField): PatchField =>
  (value, current, key, access) => value === null ? null : validate(value, current, key, access);

const runnerFields = {
  adapter: oneOf(VALID_ADAPTERS),
  model: stringField,
  timeoutSeconds: field("a positive number", (v) => typeof v === "number" && Number.isFinite(v) && v > 0),
  effort: nullable(stringField),
  baseUrl: stringField,
  apiKeyEnv: stringField,
  mockResponsePath: stringField,
};
const mergeRunner = object(runnerFields);
const PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
/** Credentials would be stored in plain config and copied into child environments. */
const proxyUrlField = field("an http, https, socks5 or socks5h proxy URL without credentials, path or query", (v) => {
  if (typeof v !== "string") return false;
  try {
    const url = new URL(v);
    return PROXY_PROTOCOLS.has(url.protocol) && Boolean(url.hostname) && !url.username && !url.password &&
      (url.pathname === "" || url.pathname === "/") && !url.search && !url.hash;
  } catch {
    return false;
  }
});
const runnerField: PatchField = (value, current, key, access) => {
  const merged = mergeRunner(value, current, key, access) as PatchObject;
  for (const required of ["adapter", "model", "timeoutSeconds"] as const) {
    runnerFields[required](merged[required], undefined, key + "." + required);
  }
  if (merged.effort === null || (typeof merged.effort === "string" && !merged.effort.trim())) delete merged.effort;
  return merged;
};

const projectEntryFields = {
  id: stringField, name: stringField, rootPath: stringField, enabled: booleanField,
  publishMode: oneOf(["auto", "review"]), syncClaudeProjectRules: booleanField,
  syncSkills: booleanField, createdAt: stringField,
};
const projectEntry = object(projectEntryFields);
const registeredProjects: PatchField = (value, _current, key, access) => {
  if (!Array.isArray(value)) throw new Error("Invalid " + key + ": expected an array");
  return value.map((item, i) => {
    const entry = projectEntry(item, undefined, key + "." + i, access) as PatchObject;
    for (const name of Object.keys(projectEntryFields)) {
      if (!Object.hasOwn(entry, name)) throw new Error("Missing " + key + "." + i + "." + name);
    }
    return entry;
  });
};

const packPatchFields = { localRepo: stringField, remoteUrl: nullable(stringField), branch: stringField, syncTtlHours: atLeastOne };
const legacyPatchFields = {
  pack: object(packPatchFields),
  sources: object({
    enabled: listOf(VALID_SOURCE_NAMES),
    autoDetect: booleanField,
    arcStitching: object({ enabled: booleanField, maxGapMinutes: atLeastOne }),
  }),
  targets: object({ enabled: listOf(VALID_TARGET_NAMES), claudeMode: oneOf(["rules", "claude-md"]), syncHooks: booleanField }),
  runner: object({ primary: runnerField, fallback: nullable(runnerField), reviewer: nullable(runnerField), proxy: nullable(proxyUrlField) }),
  schedule: object({ timezone: stringField, syncCron: stringField, dailyEvolveCron: stringField, weeklyEvolveCron: stringField }),
  publish: object({ mode: oneOf(["auto", "review"]), autoGitCommitTag: booleanField, autoGitPush: booleanField }),
  rollback: object({
    immediateMinSessions: nonNegativeInt,
    windowMinDays: field("a non-negative number", (v) => typeof v === "number" && Number.isFinite(v) && v >= 0),
    windowMinSessions: nonNegativeInt,
  }),
  redaction: object({ denylistPatterns: listOf(), globalDenylistPatterns: listOf() }),
  paseo: object({ enabled: oneOf(["auto", "always", "off"]), hostUrl: stringField, pushOnlineHosts: booleanField }),
  projects: object({
    defaultScope: oneOf(VALID_SCOPES),
    crossProjectPromoteMinProjects: field("an integer >= 1", (v) => typeof v === "number" && Number.isInteger(v) && v >= 1),
  }, { registered: registeredProjects }),
};
const mergeConfigPatch = object(legacyPatchFields, { schemaVersion: atLeastOne });
const credentialsModePatch = object({ mode: oneOf(["system", "managed"]) });
const mergeSyncModelPatch = object({
  ...legacyPatchFields,
  pack: object({ ...packPatchFields, credentials: object({ https: credentialsModePatch, ssh: credentialsModePatch }) }),
  syncModel: object({ evolve: object({ enabled: booleanField }),
    pull: object({ enabled: booleanField, checkOnOpen: booleanField }), push: object({ enabled: booleanField }) }),
  targets: object({ enabled: listOf(VALID_TARGET_NAMES), claudeMode: oneOf(["rules", "claude-md"]) }),
  publish: object({ mode: oneOf(["auto", "review"]) }),
});

function assertSyncModel(value: unknown): asserts value is SyncModelConfig {
  if (!isPlainObject(value)) throw new Error("Invalid syncModel: expected an object");
  for (const key of ["evolve", "pull", "push"] as const) {
    const section = value[key];
    if (!isPlainObject(section) || typeof section.enabled !== "boolean") {
      throw new Error(`Invalid syncModel.${key}.enabled: expected a boolean`);
    }
    if (key === "pull" && typeof section.checkOnOpen !== "boolean") {
      throw new Error("Invalid syncModel.pull.checkOnOpen: expected a boolean");
    }
  }
}

function assertPackCredentials(value: unknown): asserts value is PackCredentialsConfig {
  if (!isPlainObject(value) || Object.keys(value).some((key) => key !== "https" && key !== "ssh")) {
    throw new Error("Invalid pack.credentials: expected only https and ssh mode sections");
  }
  for (const key of ["https", "ssh"] as const) {
    const entry = value[key];
    if (!isPlainObject(entry) || Object.keys(entry).some((field) => field !== "mode") ||
        (entry.mode !== "system" && entry.mode !== "managed")) {
      throw new Error(`Invalid pack.credentials.${key}: expected only mode (system or managed)`);
    }
  }
}

type UnvalidatedSyncModel = {
  syncModel: unknown;
  pack: Omit<EvolverConfig["pack"], "credentials"> & { credentials: unknown };
};

/** Validate the completed local state. Transport readiness is a separate gate. */
export function validateSyncModel(config: UnvalidatedSyncModel): asserts config is Pick<EvolverConfigV2, "syncModel" | "pack"> {
  assertSyncModel(config.syncModel);
  assertPackCredentials(config.pack.credentials);
  const { evolve, pull, push } = config.syncModel;
  if (push.enabled && (!evolve.enabled || !pull.enabled)) {
    throw new Error("syncModel.push.enabled requires both evolve and pull to be enabled");
  }
  if (pull.enabled && !config.pack.remoteUrl?.trim()) {
    throw new Error("syncModel.pull.enabled requires a configured pack.remoteUrl");
  }
}

/**
 * Build the v2 view without changing disk, Git, tasks or runtime behavior.
 * Legacy operation continues to use loadConfig until the runtime is migrated.
 */
export function loadSyncModelConfig(paths: EvolverPaths): EvolverConfigV2 {
  return resolveSyncModelConfig(paths, readConfigDocument(paths));
}

function resolveSyncModelConfig(paths: EvolverPaths, loaded?: PatchObject): EvolverConfigV2 {
  const version = loaded && Object.hasOwn(loaded, "schemaVersion") ? loaded.schemaVersion : 1;
  if (version !== 1 && version !== 2) {
    throw new Error("Unsupported local config schemaVersion: expected 1 or 2");
  }
  const defaults = createDefaultConfig(paths, { detectRunner: false });
  const merged = mergeConfigPatch(loaded ?? {}, defaults, "", "view") as EvolverConfig & { syncModel?: unknown };
  const { targets: { syncHooks, ...targets }, publish: { autoGitPush, ...publish }, pack } = merged;
  const { credentials, ...packSettings } = pack as EvolverConfig["pack"] & { credentials?: unknown };
  const hasRemote = Boolean(pack.remoteUrl?.trim());
  const syncModel = version === 1 ? {
    evolve: { enabled: true },
    pull: { enabled: hasRemote, checkOnOpen: syncHooks },
    push: { enabled: hasRemote && autoGitPush },
  } : merged.syncModel;
  const credentialModes = version === 1 ? { https: { mode: "system" }, ssh: { mode: "system" } } : credentials;
  const view = { syncModel, pack: { ...packSettings, credentials: credentialModes } };
  validateSyncModel(view);
  return { ...merged, schemaVersion: 2, targets, publish, ...view };
}

export function runtimeConfigFromView(view: EvolverConfigV2): EvolverConfig {
  return {
    ...view,
    targets: { ...view.targets, syncHooks: view.syncModel.pull.enabled && view.syncModel.pull.checkOnOpen },
    publish: { ...view.publish, autoGitPush: view.syncModel.push.enabled },
  };
}

export function saveSyncModelConfig(paths: EvolverPaths, view: EvolverConfigV2): void {
  validateSyncModel(view);
  const existing = readConfigDocument(paths);
  if (existing && (existing.schemaVersion === undefined || existing.schemaVersion === 1)) {
    const directory = path.join(paths.privateDir, "migration");
    const backup = path.join(directory, "config-before-v2.json");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(backup)) {
      const original = fs.readFileSync(paths.configFile);
      fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
      if (!fs.readFileSync(backup).equals(original)) throw new Error("Cannot verify pre-migration configuration backup");
    }
  }
  writeJsonAtomic(paths.configFile, view);
}

export function applyConfigPatch(config: EvolverConfig, patchJson: string): EvolverConfig {
  let patch: unknown;
  try {
    patch = JSON.parse(patchJson);
  } catch {
    throw new Error("Invalid --patch: expected valid JSON");
  }
  return applyValidatedPatch(config, patch);
}

function applyValidatedPatch(config: EvolverConfig, patch: unknown): EvolverConfig {
  if (isPlainObject(patch) && isPlainObject(patch.projects) && Object.hasOwn(patch.projects, "registered")) {
    throw new Error("Cannot patch projects.registered; use the project commands instead");
  }
  const current = structuredClone(config);
  if (!current.projects && isPlainObject(patch) && Object.hasOwn(patch, "projects")) {
    current.projects = structuredClone(DEFAULT_PROJECTS_CONFIG);
  }
  if (current.schemaVersion === 2) {
    const next = mergeSyncModelPatch(patch, current, "") as EvolverConfig;
    const delta = isPlainObject(patch) && isPlainObject(patch.syncModel) ? patch.syncModel : {};
    const flags = next.syncModel!;
    const change = (key: "evolve" | "pull" | "push") => isPlainObject(delta[key]) ? delta[key].enabled : undefined;
    if (change("push") === true) {
      if (!flags.evolve.enabled || change("pull") === false) {
        throw new Error("syncModel.push.enabled requires both evolve and pull to be enabled");
      }
      flags.pull.enabled = true;
    } else if (change("pull") === false || change("evolve") === false) {
      flags.push.enabled = false;
    }
    validateSyncModel({ syncModel: next.syncModel, pack: { ...next.pack, credentials: next.pack.credentials } });
    next.publish.autoGitPush = flags.push.enabled;
    next.targets.syncHooks = flags.pull.enabled && flags.pull.checkOnOpen;
    return next;
  }
  return mergeConfigPatch(patch, current, "") as EvolverConfig;
}

/** Config paths whose values are string lists (JSON array or `a,b,c`). */
const LIST_VALUE_PATHS: ReadonlySet<string> = new Set([
  "sources.enabled",
  "targets.enabled",
  "redaction.denylistPatterns",
  "redaction.globalDenylistPatterns",
]);

export function setConfigByDotPath(
  config: EvolverConfig,
  dotPath: string,
  rawValue: string
): EvolverConfig {
  const parts = dotPath.split(".");
  if (parts.some((part) => !part)) throw new Error("Invalid config path: " + dotPath);
  const parsed = LIST_VALUE_PATHS.has(dotPath)
    ? parseListValue(rawValue, dotPath)
    : parseCliValue(rawValue);
  const patch = parts.reduceRight<unknown>((value, part) => ({ [part]: value }), parsed);
  return applyValidatedPatch(config, patch);
}

/** Canonical alias of {@link setConfigByDotPath}. */
export function setConfigValue(
  config: EvolverConfig,
  dotPath: string,
  rawValue: string
): EvolverConfig {
  return setConfigByDotPath(config, dotPath, rawValue);
}

function parseListValue(rawValue: string, fullPath: string): string[] {
  const trimmed = rawValue.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid JSON array for "${fullPath}": ${(err as Error).message}`);
    }
    if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
      throw new Error(`Config key "${fullPath}" expects a JSON array of strings`);
    }
    return parsed as string[];
  }
  if (trimmed === "") return [];
  return trimmed
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseCliValue(rawValue: string): unknown {
  const trimmed = rawValue.trim();
  if (trimmed === "null") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    return JSON.parse(trimmed);
  }
  return trimmed;
}
