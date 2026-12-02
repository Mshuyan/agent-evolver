import fs from "node:fs";
import path from "node:path";
import { readJsonStrict, writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";

export interface InstallAntigravityHooksOptions {
  pluginDir: string;
  /**
   * Final live plugin directory referenced by `hooks.json` when `pluginDir` is a
   * temporary staging folder. Defaults to `pluginDir`.
   */
  finalPluginDir?: string;
  cliEntryPath: string;
  syncStateFile: string;
  ttlHours: number;
  evolverHome: string;
  homeDir: string;
  /**
   * Previously installed hooks.json to merge with (e.g. the live plugin dir
   * while generating into a staging dir). Defaults to the target hooks.json.
   */
  existingHooksJsonPath?: string;
}

/**
 * Build the managed non-blocking session-start sync script. It only does a
 * cheap TTL stat/read synchronously, then spawns a detached background sync
 * (with an async error guard) so agent startup is never blocked or crashed.
 */
function buildSessionSyncScript(opts: {
  cliEntryPath: string;
  syncStateFile: string;
  evolverHome: string;
  homeDir?: string;
  ttlHours: number;
  /** Antigravity expects a JSON ack on stdout; Claude hooks must stay silent. */
  printJsonAck: boolean;
}): string {
  const ttlMs = Math.max(1, opts.ttlHours) * 3600 * 1000;
  const homeDirLine =
    opts.homeDir !== undefined
      ? `const HOME_DIR = ${JSON.stringify(opts.homeDir)};`
      : `const HOME_DIR = null;`;
  return `import fs from "node:fs";
import { spawn } from "node:child_process";

const SYNC_STATE_FILE = ${JSON.stringify(opts.syncStateFile)};
const CLI_ENTRY = ${JSON.stringify(opts.cliEntryPath)};
const EVOLVER_HOME = ${JSON.stringify(opts.evolverHome)};
${homeDirLine}
const TTL_MS = ${ttlMs};

function isStale() {
  try {
    if (!fs.existsSync(SYNC_STATE_FILE)) return true;
    const data = JSON.parse(fs.readFileSync(SYNC_STATE_FILE, "utf8"));
    if (!data || !data.lastCheckedAt) return true;
    const age = Date.now() - Date.parse(data.lastCheckedAt);
    return !Number.isFinite(age) || age >= TTL_MS;
  } catch {
    return true;
  }
}

try {
  if (isStale() && fs.existsSync(CLI_ENTRY)) {
    const env = { ...process.env, AGENT_EVOLVER_HOME: EVOLVER_HOME, AGENT_EVOLVER_TRIGGER: "hook" };
    if (HOME_DIR) env.AGENT_EVOLVER_TEST_HOME = HOME_DIR;
    const child = spawn(process.execPath, [CLI_ENTRY, "sync", "--if-stale", "--quiet"], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env
    });
    // Guard against async spawn errors (ENOENT/EACCES after unref) becoming
    // uncaught exceptions.
    child.on("error", () => {});
    child.unref();
  }
} catch {
  // Never fail or block agent startup
}
${opts.printJsonAck ? `\nprocess.stdout.write("{}\\n");` : ""}
`;
}

/**
 * Generates Antigravity hooks that strictly finish in <10ms by checking the local TTL file
 * and spawning a detached background sync only when stale, avoiding blocking the synchronous hook loop.
 *
 * The hooks.json command uses absolute paths (managed Node binary + script),
 * and an existing hooks.json is merged via strict JSON reading — corrupt user
 * data is never silently overwritten.
 */
export function installAntigravityHooks(opts: InstallAntigravityHooksOptions): void {
  const hookScriptPath = path.join(opts.pluginDir, "session-start-sync.mjs");
  const commandScriptPath = path.join(
    opts.finalPluginDir ?? opts.pluginDir,
    "session-start-sync.mjs"
  );
  const hooksJsonPath = path.join(opts.pluginDir, "hooks.json");

  const hookScript = buildSessionSyncScript({
    cliEntryPath: opts.cliEntryPath,
    syncStateFile: opts.syncStateFile,
    evolverHome: opts.evolverHome,
    homeDir: opts.homeDir,
    ttlHours: opts.ttlHours,
    printJsonAck: true,
  });
  writeFileAtomic(hookScriptPath, hookScript);

  const mergePath = opts.existingHooksJsonPath ?? hooksJsonPath;
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(mergePath)) {
    const result = readJsonStrict<Record<string, unknown>>(mergePath);
    if (!result.ok) {
      throw new Error(`Refusing to overwrite Antigravity hooks.json: ${result.error}`);
    }
    if (result.value === null || typeof result.value !== "object" || Array.isArray(result.value)) {
      throw new Error(
        `Refusing to overwrite Antigravity hooks.json: ${mergePath} must contain a JSON object`
      );
    }
    existing = result.value;
  }

  const prevGroup = existing["agent-evolver-sync"];
  const ourGroup: Record<string, unknown> =
    prevGroup && typeof prevGroup === "object" && !Array.isArray(prevGroup)
      ? { ...(prevGroup as Record<string, unknown>) }
      : {};
  ourGroup.SessionStart = [
    {
      type: "command",
      command: `"${process.execPath}" "${commandScriptPath}"`,
      timeout: 5,
    },
  ];

  const merged = { ...existing, "agent-evolver-sync": ourGroup };
  writeJsonAtomic(hooksJsonPath, merged);
}

/** Remove our managed Antigravity hook artifacts from an installed plugin dir. */
export function removeAntigravityHooks(pluginDir: string): boolean {
  let removed = false;
  for (const name of ["hooks.json", "session-start-sync.mjs"]) {
    const f = path.join(pluginDir, name);
    if (fs.existsSync(f)) {
      fs.rmSync(f, { force: true });
      removed = true;
    }
  }
  return removed;
}

interface ClaudeHookItem {
  type?: string;
  command?: string;
  [key: string]: unknown;
}

interface ClaudeMatcherBlock {
  matcher?: string;
  hooks?: ClaudeHookItem[];
  [key: string]: unknown;
}

const CLAUDE_HOOK_TAG = "agent-evolver-session-sync";

function isOurClaudeHook(hook: unknown): boolean {
  return (
    hook !== null &&
    typeof hook === "object" &&
    typeof (hook as ClaudeHookItem).command === "string" &&
    (hook as ClaudeHookItem).command!.includes(CLAUDE_HOOK_TAG)
  );
}

function readSettingsStrict(settingsFile: string): Record<string, unknown> | null {
  const result = readJsonStrict<Record<string, unknown>>(settingsFile);
  if (result.ok) {
    if (result.value === null || typeof result.value !== "object" || Array.isArray(result.value)) {
      throw new Error(`Claude settings must contain a JSON object: ${settingsFile}`);
    }
    return result.value;
  }
  if (result.missing) return null;
  // Corrupt user settings: never overwrite with {} — surface the problem.
  throw new Error(`Refusing to modify Claude settings: ${result.error}`);
}

/**
 * Filter our hook entries out of SessionStart matcher blocks while keeping
 * every other hook in the same block. A block is dropped only when removing
 * our entry leaves its `hooks` array completely empty.
 */
function filterOurSessionStartBlocks(blocks: unknown[]): {
  kept: unknown[];
  removedAny: boolean;
} {
  const kept: unknown[] = [];
  let removedAny = false;
  for (const entry of blocks) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      kept.push(entry); // unknown shape: preserve untouched
      continue;
    }
    const block = entry as ClaudeMatcherBlock;
    if (!Array.isArray(block.hooks)) {
      kept.push(entry);
      continue;
    }
    const remaining = block.hooks.filter((h) => !isOurClaudeHook(h));
    if (remaining.length !== block.hooks.length) removedAny = true;
    if (remaining.length === 0 && block.hooks.length > 0) {
      continue; // block became empty after removing our hook: drop it
    }
    kept.push({ ...block, hooks: remaining });
  }
  return { kept, removedAny };
}

export interface InstallClaudeHookOptions {
  cliEntryPath: string;
  evolverHome: string;
  syncStateFile?: string;
  ttlHours?: number;
  homeDir?: string;
  /** Override the managed hook script location (tests). */
  hookScriptPath?: string;
}

export function installClaudeHook(
  settingsFile: string,
  opts: InstallClaudeHookOptions
): void {
  const settings = readSettingsStrict(settingsFile) ?? {};
  const hooksObj: Record<string, unknown> =
    settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
      ? { ...(settings.hooks as Record<string, unknown>) }
      : {};

  const existingSessionStart = Array.isArray(hooksObj.SessionStart)
    ? (hooksObj.SessionStart as unknown[])
    : [];
  const { kept } = filterOurSessionStartBlocks(existingSessionStart);

  // Managed non-blocking Node script: works on POSIX and Windows alike (no
  // nohup/sh dependency). The script file name carries CLAUDE_HOOK_TAG so our
  // entries remain identifiable without shell-specific comment syntax.
  const scriptPath =
    opts.hookScriptPath ??
    path.join(opts.evolverHome, "hooks", `${CLAUDE_HOOK_TAG}.mjs`);
  writeFileAtomic(
    scriptPath,
    buildSessionSyncScript({
      cliEntryPath: opts.cliEntryPath,
      syncStateFile: opts.syncStateFile ?? path.join(opts.evolverHome, "private", "sync-state.json"),
      evolverHome: opts.evolverHome,
      homeDir: opts.homeDir,
      ttlHours: opts.ttlHours ?? 4,
      printJsonAck: false,
    })
  );

  kept.push({
    matcher: "",
    hooks: [
      {
        type: "command",
        command: `"${process.execPath}" "${scriptPath}"`,
      },
    ],
  });

  hooksObj.SessionStart = kept;
  settings.hooks = hooksObj;
  writeJsonAtomic(settingsFile, settings);
}

export function removeClaudeHook(settingsFile: string): boolean {
  if (!fs.existsSync(settingsFile)) return false;
  const settings = readSettingsStrict(settingsFile);
  if (!settings) return false;
  if (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
    return false;
  }

  const hooksObj = { ...(settings.hooks as Record<string, unknown>) };
  if (!Array.isArray(hooksObj.SessionStart)) return false;

  const { kept, removedAny } = filterOurSessionStartBlocks(hooksObj.SessionStart as unknown[]);
  if (!removedAny) return false;

  if (kept.length === 0) {
    delete hooksObj.SessionStart;
  } else {
    hooksObj.SessionStart = kept;
  }
  if (Object.keys(hooksObj).length === 0) {
    delete settings.hooks;
  } else {
    settings.hooks = hooksObj;
  }
  writeJsonAtomic(settingsFile, settings);
  return true;
}
