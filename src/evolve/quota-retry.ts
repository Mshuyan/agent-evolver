import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";

export const DEFAULT_QUOTA_RETRY_DELAY_MS = 45_000;

interface RuntimeEndpointRecord {
  address: string;
  token: string;
}

function readRuntimeEndpoint(paseoDir: string): RuntimeEndpointRecord | null {
  const endpointFile = path.join(paseoDir, "plugin-data", "antigravity-accounts", "runtime-endpoint.json");
  try {
    const stat = fs.lstatSync(endpointFile, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 64 * 1024) return null;
    const raw = JSON.parse(fs.readFileSync(endpointFile, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (typeof raw.address !== "string" || !raw.address || typeof raw.token !== "string" || !raw.token) {
      return null;
    }
    return { address: raw.address, token: raw.token };
  } catch {
    return null;
  }
}

/**
 * Best-effort one-way signal to antigravity-accounts when a direct CLI run hits
 * quota exhaustion outside Paseo's ACP bridge. Returns true when an acknowledgment
 * frame is received, false whenever Paseo/plugin is absent, unreachable or timed out.
 */
export function pokeAntigravityAccounts(
  paths: Pick<EvolverPaths, "paseoDir">,
  model?: string,
  timeoutMs = 1_500,
): Promise<boolean> {
  const endpoint = readRuntimeEndpoint(paths.paseoDir);
  if (!endpoint) return Promise.resolve(false);

  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const finish = (ok: boolean, socket?: net.Socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket && !socket.destroyed) socket.destroy();
      resolve(ok);
    };

    const socket = net.createConnection(endpoint.address);
    const timer = setTimeout(() => finish(false, socket), timeoutMs);
    timer.unref?.();

    socket.setEncoding("utf8");
    socket.once("error", () => finish(false, socket));
    socket.once("close", () => finish(false, socket));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      try {
        const frame = JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>;
        finish(frame?.type === "poke-ack" && frame?.ok === true, socket);
      } catch {
        finish(false, socket);
      }
    });
    socket.once("connect", () => {
      const normalizedModel = model && model !== "default" ? model.trim() : undefined;
      const payload: Record<string, unknown> = {
        type: "poke-quota-check",
        token: endpoint.token,
        ...(normalizedModel ? { model: normalizedModel } : {}),
      };
      socket.write(`${JSON.stringify(payload)}\n`);
    });
  });
}
