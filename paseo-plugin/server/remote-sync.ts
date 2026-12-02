import { setTimeout as delay } from "node:timers/promises";
import { type EvolverHostEntry, type EvolverHostReport, type EvolverSyncResult } from "../shared/contracts.ts";
import { errorMessage, isRecord, asString, asStringArray, capText } from "./bridge-fs.ts";
import { DEFAULT_TIMEOUT_MS, runCliJson } from "./cli-process.ts";
import type { PaseoApi, SyncMethodologyOptions } from "./types.ts";

/** Find the last balanced sync-result object, ignoring braces inside JSON strings. */
function extractSyncJson(text: string): Record<string, unknown> | null {
  for (let end = text.lastIndexOf("}"); end >= 0; end = text.lastIndexOf("}", end - 1)) {
    let quoted = false;
    let depth = 0;
    for (let start = end; start >= 0; start--) {
      const char = text[start];
      if (char === '"') {
        let first = start;
        while (first > 0 && text[first - 1] === "\\") first--;
        if ((start - first) % 2 === 0) quoted = !quoted;
      }
      if (quoted) continue;
      if (char === "}") depth++;
      if (char !== "{" || --depth !== 0) continue;
      try {
        const parsed: unknown = JSON.parse(text.slice(start, end + 1));
        if (isRecord(parsed) && (Array.isArray(parsed.syncedTargets) || typeof parsed.skipped === "boolean")) return parsed;
      } catch { /* Not a JSON result. */ }
      break;
    }
    if (end === 0) break;
  }
  return null;
}

function extractCliError(text: string): string | null {
  const explicit = /^Error: (.+)$/m.exec(text);
  if (explicit) return capText(explicit[1]!, 200);
  const missing = /command not found|is not recognized|ENOENT/i.exec(text);
  if (missing) {
    const line = text.split("\n").find((candidate) => candidate.includes(missing[0]));
    return capText(line ?? missing[0], 200);
  }
  return null;
}

interface RemoteTerminalLike {
  capture?: (options?: { stripAnsi?: boolean }) => Promise<{ lines?: unknown[] }>;
  kill?: () => Promise<unknown>;
}

interface RemoteDeadline {
  signal: AbortSignal;
  cancellation(): Error;
  run<T>(call: () => Promise<T>): Promise<T>;
}

function closeRemoteTerminal(terminal: RemoteTerminalLike): Promise<unknown> {
  return Promise.resolve().then(() => terminal.kill?.()).catch(() => undefined);
}

/**
 * Dispatch `agent-evolver sync` on one online remote host through the verified
 * SDK chain: hosts.client(serverId) -> workspaces.list() -> terminals.create()
 * -> capture() -> kill(). Every failure is reported, never thrown.
 */
async function dispatchRemoteSync(
  remote: unknown,
  opts: SyncMethodologyOptions,
  deadline: RemoteDeadline,
): Promise<{ dispatched: boolean; ok: boolean | null; detail: string }> {
  const api = remote as {
    workspaces?: { list?: () => Promise<{ entries?: unknown[] }> };
    terminals?: {
      create?: (options: { workspaceId: string; name?: string; command?: string; args?: string[] }) => Promise<unknown>;
    };
  };
  if (typeof api?.workspaces?.list !== "function" || typeof api?.terminals?.create !== "function") {
    return { dispatched: false, ok: null, detail: "远端 SDK 未提供 workspaces.list / terminals.create，无法派发同步" };
  }
  const listing = await deadline.run(() => api.workspaces!.list!());
  const entries = Array.isArray(listing?.entries) ? listing.entries.filter(isRecord) : [];
  const target =
    entries.find((workspace) => !workspace.archivingAt && workspace.background !== true && workspace.internal !== true) ??
    entries[0];
  const workspaceId = asString(target?.id);
  if (!workspaceId) {
    return { dispatched: false, ok: null, detail: "远端主机没有可用工作区，无法创建同步终端" };
  }
  const args = ["sync", ...(opts.force ? ["--force"] : [])];
  let terminal: RemoteTerminalLike | undefined;
  try {
    terminal = await deadline.run(async () => {
      const created = (await api.terminals!.create!({
        workspaceId, name: "agent-evolver-sync", command: "agent-evolver", args,
      }) ?? {}) as RemoteTerminalLike;
      // This SDK cannot cancel a create already sent. Reap a late terminal
      // without extending the fan-out deadline or issuing another command.
      if (deadline.signal.aborted) void closeRemoteTerminal(created);
      return created;
    });
    const capture = terminal.capture?.bind(terminal);
    if (!capture) return { dispatched: true, ok: false, detail: "同步终端不支持读取结果" };
    const interval = opts.pollIntervalMs ?? 500;
    for (;;) {
      await delay(interval, undefined, { signal: deadline.signal });
      const captured = await deadline.run(() => capture({ stripAnsi: true }));
      const lastText = Array.isArray(captured?.lines)
        ? captured.lines.filter((line): line is string => typeof line === "string").join("\n")
        : "";
      const parsed = extractSyncJson(lastText);
      if (parsed) {
        const version = asString(parsed.version) ?? "未知";
        const targets = asStringArray(parsed.syncedTargets).join(", ") || "无";
        const skipped = parsed.skipped === true ? `（跳过：${asString(parsed.reason) ?? "up-to-date"}）` : "";
        return { dispatched: true, ok: true, detail: `远端同步完成${skipped}：版本 ${version}，目标 ${targets}` };
      }
      const failure = extractCliError(lastText);
      if (failure) return { dispatched: true, ok: false, detail: `远端同步失败：${failure}` };
    }
  } catch (error) {
    return { dispatched: Boolean(terminal), ok: false, detail: `远端同步未确认：${errorMessage(deadline.signal.aborted ? deadline.cancellation() : error)}` };
  } finally {
    if (terminal) {
      const closing = closeRemoteTerminal(terminal);
      if (!deadline.signal.aborted) await deadline.run(() => closing).catch(() => undefined);
    }
  }
}

/**
 * Detect remote Paseo hosts through the real SDK host directory and push sync
 * to online hosts only. Offline/unsupported hosts are reported, never fatal.
 */
async function pushSyncToOnlineHosts(paseo: PaseoApi, opts: SyncMethodologyOptions): Promise<EvolverHostReport> {
  const controller = new AbortController();
  const { signal } = controller;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let cancellation = new Error("在线主机同步已取消");
  const cancel = () => controller.abort();
  const timer = setTimeout(() => {
    cancellation = new Error("在线主机同步超过共享时限 " + timeoutMs + "ms");
    cancel();
  }, timeoutMs);
  if (opts.signal?.aborted) cancel();
  else opts.signal?.addEventListener("abort", cancel, { once: true });
  let removeAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(cancellation);
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      removeAbort = () => signal.removeEventListener("abort", onAbort);
    }
  });
  void aborted.catch(() => undefined);
  // SDK 0.18 host/terminal calls have no signal parameter. Race each wait
  // against the same signal and check it before starting any further call.
  const deadline: RemoteDeadline = {
    signal,
    cancellation: () => cancellation,
    async run<T>(call: () => Promise<T>): Promise<T> {
      if (signal.aborted) throw cancellation;
      return await Promise.race([call(), aborted]);
    },
  };
  try {
    return await dispatchOnlineHosts(paseo, opts, deadline);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", cancel);
    removeAbort();
  }
}

async function dispatchOnlineHosts(paseo: PaseoApi, opts: SyncMethodologyOptions, deadline: RemoteDeadline): Promise<EvolverHostReport> {
  const hostsApi = (paseo as { hosts?: { list?: () => Promise<unknown>; client?: (serverId: string) => Promise<unknown> } }).hosts;
  if (!hostsApi || typeof hostsApi.list !== "function") {
    return { supported: false, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: "当前 Paseo SDK 未提供 hosts.list，无法检测远端主机" };
  }
  let directory: unknown;
  try {
    directory = await deadline.run(() => hostsApi.list!());
  } catch (error) {
    return { supported: true, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: `读取主机列表失败：${errorMessage(error)}` };
  }
  const entries = isRecord(directory) && Array.isArray(directory.hosts) ? directory.hosts.filter(isRecord) : [];
  const hosts = await Promise.all(entries.map(async (entry): Promise<EvolverHostEntry> => {
    const serverId = asString(entry.serverId);
    const status = asString(entry.status) ?? "unknown";
    const online = status === "online" && entry.enabled !== false && serverId !== null;
    const base: EvolverHostEntry = {
      label: asString(entry.label) ?? asString(entry.targetDescription) ?? asString(entry.registrationId) ?? "未知主机",
      serverId,
      status,
      online,
      dispatched: false,
      ok: null,
      detail: null,
    };
    if (!online) {
      return { ...base, detail: `主机处于 ${status} 状态，跳过推送` };
    }
    if (typeof hostsApi.client !== "function") {
      return { ...base, detail: "当前 Paseo SDK 未提供 hosts.client，无法派发同步" };
    }
    try {
      const remote = await deadline.run(() => hostsApi.client!(serverId!));
      return { ...base, ...await dispatchRemoteSync(remote, opts, deadline) };
    } catch (error) {
      return { ...base, ok: false, detail: `派发失败：${errorMessage(error)}` };
    }
  }));
  const onlineCount = hosts.filter((host) => host.online).length;
  return { supported: true, enabled: true, onlineCount, offlineCount: hosts.length - onlineCount, hosts, note: null };
}

/**
 * Run `agent-evolver sync` locally, then optionally push sync to online remote
 * Paseo hosts. A host-side problem never fails the local sync result.
 */
export async function syncMethodology(
  opts: SyncMethodologyOptions = {},
  paseo?: PaseoApi | null,
): Promise<EvolverSyncResult> {
  let result: EvolverSyncResult;
  try {
    const args = ["sync", ...(opts.force ? ["--force"] : [])];
    const res = await runCliJson<Record<string, unknown>>(args, opts);
    result = {
      ok: true,
      skipped: res?.skipped === true,
      reason: asString(res?.reason),
      version: asString(res?.version),
      syncedTargets: asStringArray(res?.syncedTargets),
      warnings: asStringArray(res?.warnings),
      hostReport: null,
      error: null,
    };
  } catch (error) {
    result = {
      ok: false,
      skipped: false,
      reason: null,
      version: null,
      syncedTargets: [],
      warnings: [],
      hostReport: null,
      error: errorMessage(error),
    };
  }
  if (opts.pushHosts) {
    if (!result.ok) {
      result.hostReport = { supported: true, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: "本地同步失败，已跳过在线主机推送" };
    } else if (paseo) {
      try {
        result.hostReport = await pushSyncToOnlineHosts(paseo, opts);
      } catch (error) {
        result.hostReport = { supported: false, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: `在线主机推送异常：${errorMessage(error)}` };
      }
    } else {
      result.hostReport = { supported: false, enabled: true, onlineCount: 0, offlineCount: 0, hosts: [], note: "未传入 Paseo SDK，无法检测远端主机" };
    }
  }
  return result;
}
