import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { EvolverPaths } from "./paths.js";
import type {
  EvolutionScope,
  EvolverConfig,
  ProjectsConfig,
  RunnerAdapterName,
  RunnerSpec,
  SourceName,
  TargetName,
} from "./types.js";

export const DEFAULT_PROJECTS_CONFIG: ProjectsConfig = {
  defaultScope: "global",
  registered: [],
  crossProjectPromoteMinProjects: 2,
};
import { readJsonStrict, writeJsonAtomic } from "./utils/fs.js";

function commandExists(cmd: string): boolean {
  try {
    execFileSync("which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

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
   * When false, skip `which`-based runner detection and use the static
   * claude-cli default. Used by loadConfig for existing config files so
   * every load does not spawn probe subprocesses.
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
  if (!fs.existsSync(paths.configFile)) {
    // Only probe the environment when we actually need to generate defaults.
    return createDefaultConfig(paths);
  }

  const result = readJsonStrict<Partial<EvolverConfig>>(paths.configFile);
  if (!result.ok) {
    if (result.missing) {
      // Vanished between the existence check and the read: regenerate defaults.
      return createDefaultConfig(paths);
    }
    // Never silently fall back to defaults over a corrupt user config.
    throw new Error(`Failed to load agent-evolver config: ${result.error}`);
  }
  const loaded = result.value;
  if (loaded === null || typeof loaded !== "object" || Array.isArray(loaded)) {
    throw new Error(
      `Failed to load agent-evolver config: ${paths.configFile} must contain a JSON object`
    );
  }

  // Merge over static defaults without re-running runner detection probes.
  const defaults = createDefaultConfig(paths, { detectRunner: false });
  return {
    ...defaults,
    ...loaded,
    pack: { ...defaults.pack, ...loaded.pack },
    sources: {
      ...defaults.sources,
      ...loaded.sources,
      arcStitching: {
        ...defaults.sources.arcStitching,
        ...loaded.sources?.arcStitching,
      },
    },
    targets: { ...defaults.targets, ...loaded.targets },
    runner: {
      primary: { ...defaults.runner.primary, ...loaded.runner?.primary },
      fallback: loaded.runner?.fallback === undefined ? defaults.runner.fallback : loaded.runner.fallback,
      reviewer: loaded.runner?.reviewer === undefined ? defaults.runner.reviewer : loaded.runner.reviewer,
    },
    schedule: { ...defaults.schedule, ...loaded.schedule },
    publish: { ...defaults.publish, ...loaded.publish },
    rollback: { ...defaults.rollback, ...loaded.rollback },
    redaction: { ...defaults.redaction, ...loaded.redaction },
    paseo: { ...defaults.paseo, ...loaded.paseo },
    projects: {
      defaultScope:
        loaded.projects?.defaultScope ?? DEFAULT_PROJECTS_CONFIG.defaultScope,
      registered: Array.isArray(loaded.projects?.registered)
        ? loaded.projects.registered
        : [],
      crossProjectPromoteMinProjects:
        typeof loaded.projects?.crossProjectPromoteMinProjects === "number" &&
        Number.isFinite(loaded.projects.crossProjectPromoteMinProjects)
          ? loaded.projects.crossProjectPromoteMinProjects
          : DEFAULT_PROJECTS_CONFIG.crossProjectPromoteMinProjects,
    },
  };
}

export function saveConfig(paths: EvolverPaths, config: EvolverConfig): void {
  writeJsonAtomic(paths.configFile, config);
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

const KNOWN_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "pack",
  "sources",
  "targets",
  "runner",
  "schedule",
  "publish",
  "rollback",
  "redaction",
  "paseo",
  "projects",
]);

const VALID_SCOPES: ReadonlySet<EvolutionScope> = new Set([
  "global",
  "project",
  "all",
]);

/** Config paths whose values are string lists (JSON array or `a,b,c`). */
const LIST_VALUE_PATHS: ReadonlySet<string> = new Set([
  "sources.enabled",
  "targets.enabled",
  "redaction.denylistPatterns",
]);

export function setConfigByDotPath(
  config: EvolverConfig,
  dotPath: string,
  rawValue: string
): EvolverConfig {
  const parts = dotPath.split(".").filter(Boolean);
  if (parts.length === 0) throw new Error("Empty config key");
  if (!KNOWN_TOP_LEVEL_KEYS.has(parts[0]!)) {
    throw new Error(
      `Unknown config key "${parts[0]}" in "${dotPath}". ` +
        `Allowed top-level keys: ${[...KNOWN_TOP_LEVEL_KEYS].join(", ")}`
    );
  }

  const clone = structuredClone(config) as unknown as Record<string, unknown>;
  let cursor: Record<string, unknown> = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    const next = cursor[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      throw new Error(`Invalid config path: ${dotPath}`);
    }
    cursor = next as Record<string, unknown>;
  }

  const leaf = parts[parts.length - 1]!;
  const fullPath = parts.join(".");
  const parsed = LIST_VALUE_PATHS.has(fullPath)
    ? parseListValue(rawValue, fullPath)
    : parseCliValue(rawValue);

  if (fullPath === "projects.defaultScope") {
    if (typeof parsed !== "string" || !VALID_SCOPES.has(parsed as EvolutionScope)) {
      throw new Error(
        `Invalid projects.defaultScope "${String(parsed)}". Allowed: global, project, all`
      );
    }
  } else if (fullPath === "projects.crossProjectPromoteMinProjects") {
    if (
      typeof parsed !== "number" ||
      !Number.isInteger(parsed) ||
      parsed < 2
    ) {
      throw new Error(
        `Invalid projects.crossProjectPromoteMinProjects "${String(parsed)}". Must be an integer >= 2`
      );
    }
  }

  const currentValue = cursor[leaf];
  if (
    currentValue !== null &&
    typeof currentValue === "object" &&
    !Array.isArray(currentValue) &&
    (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
  ) {
    throw new Error(
      `Config key "${dotPath}" is an object section; refusing to overwrite it ` +
        `with a scalar or array value. Provide a JSON object instead.`
    );
  }

  cursor[leaf] = parsed;
  return clone as unknown as EvolverConfig;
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
