import fs from "node:fs";
import { quoteHookCommandArg } from "../utils/platform.js";
import path from "node:path";
import { resolveStandaloneNode } from "../utils/standalone-node.mjs";
import { readJsonStrict, writeFileAtomic, writeJsonAtomic } from "../utils/fs.js";

const ANTIGRAVITY_HOOK_MARKER = "agent-evolver-sync";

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

if (process.env.AGENT_EVOLVER_RULE_DECISION === "1") { ${opts.printJsonAck ? 'process.stdout.write("{}\\n"); ' : ""}process.exit(0); }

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

  const { groups } = pruneAntigravityHooks(existing, opts.finalPluginDir ?? opts.pluginDir);
  const key = ANTIGRAVITY_HOOK_MARKER;
  const group = asRecord(groups[key]) ?? {};
  groups[key] = {
    ...group,
    SessionStart: [...(Array.isArray(group.SessionStart) ? group.SessionStart : []),
      { type: "command", command: hookCommand(commandScriptPath, opts.evolverHome), timeout: 5 }],
  };
  writeFileAtomic(hookScriptPath, hookScript);
  writeJsonAtomic(hooksJsonPath, groups);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function hookCommand(script: string, evolverHome: string): string {
  return quoteHookCommandArg(resolveStandaloneNode(evolverHome)) + " " + quoteHookCommandArg(script);
}

// Parse the complete Node/script invocation, including older double-quoted entries.
function invokedNodeScript(command: unknown): string | null {
  if (typeof command !== "string") return null;
  const words = command.trim().match(/^(?:"([^"]+)"|('(?:[^']|'\\'')*')|([^\s'"]+))\s+(?:"([^"]+)"|('(?:[^']|'\\'')*')|([^\s'"]+))$/);
  if (!words) return null;
  const decode = (i: number) =>
    words[i] ?? words[i + 1]?.slice(1, -1).replaceAll("'\\''", "'") ?? words[i + 2] ?? "";
  return /^node(?:\.exe)?$/i.test(decode(1).split(/[/\\]/).at(-1) ?? "") ? decode(4) : null;
}

function pruneAntigravityHooks(existing: Record<string, unknown>, pluginDir: string) {
  const expected = path.resolve(pluginDir, "session-start-sync.mjs");
  const groups = { ...existing };
  let removed = false;
  for (const [name, value] of Object.entries(groups)) {
    const group = asRecord(value);
    if (!group) continue;
    const next = { ...group };
    let changed = false;
    for (const [event, hooks] of Object.entries(group)) {
      if (!Array.isArray(hooks)) continue;
      const retained = hooks.filter((hook: unknown) => {
        const item = asRecord(hook);
        return item?.marker !== ANTIGRAVITY_HOOK_MARKER && item?.id !== ANTIGRAVITY_HOOK_MARKER &&
          item?.name !== ANTIGRAVITY_HOOK_MARKER && !isHookCommandFor(item?.command, expected);
      });
      if (retained.length === hooks.length) continue;
      changed = true;
      if (retained.length) next[event] = retained;
      else delete next[event];
    }
    if (!changed) continue;
    removed = true;
    if (Object.keys(next).length) groups[name] = next;
    else delete groups[name];
  }
  return { groups, removed };
}

/** Remove only Evolver-owned hooks, preserving other groups and entries. */
export function removeAntigravityHooks(pluginDir: string): boolean {
  const dir = fs.lstatSync(pluginDir, { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) throw new Error("Not a real Antigravity plugin directory: " + pluginDir);
  const hooksFile = path.join(pluginDir, "hooks.json");
  const script = path.join(pluginDir, "session-start-sync.mjs");
  const result = readJsonStrict<unknown>(hooksFile);
  if (!result.ok && !result.missing) {
    throw new Error("Refusing to modify Antigravity hooks.json: " + result.error);
  }
  let removed = false;
  if (result.ok) {
    const existing = asRecord(result.value);
    if (!existing) throw new Error("Antigravity hooks.json must contain a JSON object: " + hooksFile);
    const pruned = pruneAntigravityHooks(existing, pluginDir);
    if (pruned.removed && Object.keys(pruned.groups).length === 0) {
      fs.unlinkSync(hooksFile);
      removed = true;
    } else if (pruned.removed) {
      writeJsonAtomic(hooksFile, pruned.groups);
      removed = true;
    }
  }
  if (fs.existsSync(script)) {
    fs.unlinkSync(script);
    removed = true;
  }
  return removed;
}

export function antigravityHookPresent(pluginDir: string): boolean {
  const script = path.join(pluginDir, "session-start-sync.mjs");
  if (!fs.lstatSync(script, { throwIfNoEntry: false })?.isFile()) return false;
  const result = readJsonStrict<Record<string, unknown>>(path.join(pluginDir, "hooks.json"));
  if (!result.ok) return false;
  const entries = asRecord(result.value?.[ANTIGRAVITY_HOOK_MARKER])?.SessionStart;
  return Array.isArray(entries) && entries.some((entry) => isHookCommandFor(asRecord(entry)?.command, script));
}

export function isManagedAntigravityHooksOnly(pluginDir: string, parsed: Record<string, unknown>): boolean {
  const scriptPath = path.join(pluginDir, "session-start-sync.mjs");
  const resolvedScript = path.resolve(scriptPath);
  const scriptStat = fs.lstatSync(scriptPath, { throwIfNoEntry: false });
  const hasSafeScript = Boolean(scriptStat && scriptStat.isFile() && !scriptStat.isSymbolicLink());
  for (const [name, value] of Object.entries(parsed)) {
    const group = asRecord(value);
    if (!group) return false;
    if (group.enabled === false) continue;
    if (name !== ANTIGRAVITY_HOOK_MARKER) return false;
    if (Object.keys(group).some((key) => key !== "enabled" && key !== "SessionStart")) return false;
    if (!Array.isArray(group.SessionStart)) return false;
    for (const item of group.SessionStart) {
      const entry = asRecord(item);
      if (!entry || (entry.type !== undefined && entry.type !== "command")) return false;
      if (!hasSafeScript || !isHookCommandFor(entry.command, resolvedScript)) return false;
    }
  }
  return true;
}

function isHookCommandFor(command: unknown, expected: string): boolean {
  const script = invokedNodeScript(command);
  if (!script) return false;
  const resolved = path.resolve(path.dirname(expected), script);
  return path.relative(path.resolve(expected), resolved) === "";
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

function isManagedClaudeHook(hook: unknown): boolean {
  return invokedNodeScript(asRecord(hook)?.command)?.split(/[/\\]/).at(-1) === CLAUDE_HOOK_TAG + ".mjs";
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
    const remaining = block.hooks.filter((h) => !isManagedClaudeHook(h));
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
        command: hookCommand(scriptPath, opts.evolverHome),
      },
    ],
  });

  hooksObj.SessionStart = kept;
  settings.hooks = hooksObj;
  writeJsonAtomic(settingsFile, settings);
}

export function claudeHookPresent(settingsFile: string, evolverHome: string): boolean {
  const script = path.join(evolverHome, "hooks", CLAUDE_HOOK_TAG + ".mjs");
  if (!fs.lstatSync(script, { throwIfNoEntry: false })?.isFile()) return false;
  const entries = asRecord(readSettingsStrict(settingsFile)?.hooks)?.SessionStart;
  return Array.isArray(entries) && entries.some((entry) => {
    const hooks = asRecord(entry)?.hooks;
    return Array.isArray(hooks) && hooks.some((hook) => isHookCommandFor(asRecord(hook)?.command, script));
  });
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

/** Retire a generated Claude script, including older versions without a marker. */
export function removeClaudeHookScript(evolverHome: string, syncStateFile: string): string | null {
  const hooksDir = path.join(evolverHome, "hooks");
  const dir = fs.lstatSync(hooksDir, { throwIfNoEntry: false });
  if (!dir?.isDirectory() || dir.dev !== fs.statSync(evolverHome).dev ||
      path.relative(fs.realpathSync(evolverHome), fs.realpathSync(hooksDir)) !== "hooks") return null;
  const script = path.join(hooksDir, CLAUDE_HOOK_TAG + ".mjs");
  if (!fs.lstatSync(script, { throwIfNoEntry: false })?.isFile()) return null;

  const original = fs.readFileSync(script, "utf8").replace(/\r\n/g, "\n");
  const field = (name: string): unknown => JSON.parse(original.match(new RegExp("^const " + name + " = (.*);$", "m"))?.[1] ?? "null");
  let expected: string;
  try {
    const cliEntryPath = field("CLI_ENTRY");
    const recordedHome = field("EVOLVER_HOME");
    const recordedState = field("SYNC_STATE_FILE");
    const homeDir = field("HOME_DIR");
    const ttlMs = field("TTL_MS");
    if (typeof cliEntryPath !== "string" || typeof recordedHome !== "string" ||
        typeof recordedState !== "string" || (homeDir !== null && typeof homeDir !== "string") ||
        typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs < 3_600_000 ||
        path.relative(evolverHome, recordedHome) !== "" || path.relative(syncStateFile, recordedState) !== "") return null;
    expected = buildSessionSyncScript({
      cliEntryPath, syncStateFile: recordedState, evolverHome: recordedHome,
      homeDir: homeDir ?? undefined, ttlHours: 1, printJsonAck: false,
    }).replace("const TTL_MS = 3600000;", "const TTL_MS = " + ttlMs + ";");
  } catch { return null; }
  if (original !== expected) return null;

  fs.unlinkSync(script);
  if (fs.readdirSync(hooksDir).length === 0) fs.rmdirSync(hooksDir);
  return script;
}
