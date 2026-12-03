import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { evolverEvolveRpc } from "../shared/contracts.ts";
import { runEvolverEvolve } from "./control-plane.ts";
import { resolveDataHome } from "./cli-process.ts";
import type { EvolverBridgeOptions } from "./types.ts";

type Request = z.infer<typeof evolverEvolveRpc.input> | { mode: "daily" | "weekly"; background?: never };
type Response = z.infer<typeof evolverEvolveRpc.output>;

const idle: Response = { ok: true, pending: false, summary: "", raw: null, error: null };

/** Retain only the latest run in this plugin instance. No background polling on the server. */
export function createEvolutionSession(run = runEvolverEvolve, onComplete: () => void = () => {}) {
  let active: AbortController | undefined;
  let latest: { home: string; response: Response } | undefined;
  let disposed = false;

  return {
    async invoke(input: Request, opts: EvolverBridgeOptions): Promise<Response> {
      const home = resolveDataHome(opts.evolverHome);
      if ("operation" in input) return latest?.home === home ? latest.response : idle;
      if (disposed) return { ...idle, ok: false, error: "插件已停止" };
      if (active) return { ...idle, ok: false, error: "已有进化在运行，请等待完成后再试" };

      const controller = new AbortController();
      active = controller;
      const runId = randomUUID();
      const response: Response = { ...idle, pending: true, runId, summary: "核心正在运行进化" };
      latest = { home, response };

      const complete = (result: Response) => {
        const finished = { ...result, pending: false, runId };
        if (!disposed) latest = { home, response: finished };
        active = undefined;
        if (!disposed) onComplete();
        return finished;
      };
      const execution = run(input, { ...opts, signal: controller.signal }).then(
        complete,
        (error: unknown) => complete({
          ok: false, summary: "进化执行未完成", raw: null,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return input.background ? response : await execution;
    },
    dispose() {
      disposed = true;
      active?.abort();
      latest = undefined;
    },
  };
}
