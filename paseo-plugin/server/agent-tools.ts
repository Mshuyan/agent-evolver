import path from "node:path";
import { defineAgentTool, type AgentToolContext, type AgentToolDefinition, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { EvolverLookupResult } from "../shared/contracts.ts";
import {
  lookupMethodology,
  recordMistake,
  syncMethodology,
  type EvolverBridgeOptions,
} from "./evolver-bridge.ts";

/**
 * Three-line tool guidance appended to top-level interactive sessions.
 * CORE.md itself is NEVER injected here: each agent's native global rules
 * file stays the single write source of the charter; the plugin only offers
 * on-demand lookup.
 */
export const EVOLVER_TOOLS_HINT = [
  "发现自身失误、返工或用户纠偏时，调用 evolver_record_mistake（summary 必填，严重失误传 severity: \"high\"，项目失误可传 scope: \"project\"）。",
  "需要核对方法论时，调用 evolver_methodology_lookup 按 ID、技能名或关键词检索全局 P-*/methodology-* 与项目 PP-*/project-*。",
  "用户明确要求同步方法论时，调用 evolver_sync_methodology 触发确定性同步（force: true 强制；pushHosts: true 广播在线主机）。",
].join("\n");

export interface EvolverToolInjectionRequest {
  background: boolean;
  purpose: string;
  labels?: Readonly<Record<string, unknown>> | null;
}

/** Only top-level interactive sessions receive the tools: no background helpers, no history opens, no subagents. */
export function shouldInjectEvolverTools(request: EvolverToolInjectionRequest): boolean {
  if (request.background || request.purpose !== "interactive") return false;
  const parentLabel = request.labels?.["paseo.parent-agent-id"];
  return !(typeof parentLabel === "string" && parentLabel.trim().length > 0);
}

export interface EvolverToolsOptions extends EvolverBridgeOptions {
  readSettings?: () => Promise<Pick<EvolverToolsOptions, "cliPath" | "evolverHome" | "pushOnlineHosts"> & { injectTools: boolean }>;
  /** Settings default for the sync tool's pushHosts argument. */
  pushOnlineHosts?: boolean;
  /** Internal polling seam for tests; production callers omit it. */
  pollIntervalMs?: number;
}

function toResult(payload: { ok: boolean }): AgentToolResult {
  const result: AgentToolResult = { text: JSON.stringify(payload), structuredContent: payload };
  if (!payload.ok) result.isError = true;
  return result;
}

function errorResult(error: unknown): AgentToolResult {
  const message = error instanceof Error ? error.message : String(error);
  const payload = { ok: false, error: message };
  return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
}

export function createEvolverTools(opts: EvolverToolsOptions = {}): AgentToolDefinition[] {
  const invocation = async (signal: AbortSignal) => {
    if (signal.aborted) throw new Error("执行已取消");
    const live = await opts.readSettings?.();
    if (live?.injectTools === false) throw new Error("插件设置已关闭智能体工具");
    if (signal.aborted) throw new Error("执行已取消");
    return { ...opts, ...live, signal };
  };
  const projectDir = (context: AgentToolContext & { cwd?: string | null }, input?: string) => {
    // Current Paseo exposes cwd on the agent; prefer invocation cwd if supplied.
    const cwd = context.cwd ?? context.agent.cwd;
    if (input === undefined) return cwd ?? undefined;
    if (path.isAbsolute(input)) return path.normalize(input);
    if (!cwd) throw new Error("相对项目路径需要智能体工作目录");
    return path.resolve(cwd, input);
  };

  const recordTool = defineAgentTool({
    name: "evolver_record_mistake",
    title: "登记自我进化失误",
    description:
      "发现自身失误、返工或用户纠偏时，把失误登记进当日全局或项目进化证据池，供进化分析使用。",
    input: z.object({
      summary: z.string().min(1).describe("失误的一句话摘要（必填，避免包含凭据与隐私）"),
      severity: z.enum(["normal", "high"]).default("normal").describe("严重程度，重大失误传 high"),
      principle: z.string().optional().describe("疑似违反的原则 ID，如 P-VERF-01 或 PP-VERF-01"),
      sessionId: z.string().optional().describe("关联会话 ID，缺省为当前 Paseo 会话"),
      context: z.string().optional().describe("补充上下文摘录"),
      scope: z.enum(["global", "project"]).optional().describe("指定全局或项目进化域，缺省沿用 CLI 行为"),
      projectDir: z.string().optional().describe("项目路径，项目域下缺省为当前 Agent 工作目录"),
    }),
    async execute(input, context) {
      try {
        const bridgeOpts = await invocation(context.signal);
        const result = await recordMistake(
          {
            summary: input.summary,
            severity: input.severity,
            source: "paseo",
            principle: input.principle,
            sessionId: input.sessionId ?? context.agent.id,
            context: input.context,
            scope: input.scope,
            projectDir: input.projectDir !== undefined || input.scope === "project"
              ? projectDir(context, input.projectDir) : undefined,
          },
          bridgeOpts,
        );
        return toResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  });

  const lookupTool = defineAgentTool({
    name: "evolver_methodology_lookup",
    title: "检索方法论包",
    description:
      "按原则 ID、技能名或关键词检索全局 P-*/methodology-* 和项目 PP-*/project-*，返回带范围标记的精简摘录。",
    input: z.object({
      query: z.string().min(1).describe("原则 ID、技能名或关键词"),
      scope: z.enum(["global", "project", "all"]).optional().describe("检索范围，默认同时查全局和当前项目"),
      projectDir: z.string().optional().describe("项目路径，缺省为当前 Agent 工作目录"),
    }),
    async execute(input, context) {
      try {
        const bridgeOpts = await invocation(context.signal);
        const result: EvolverLookupResult = await lookupMethodology(input.query, {
          ...bridgeOpts,
          scope: input.scope,
          projectDir: projectDir(context, input.projectDir),
        });
        return toResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  });

  const syncTool = defineAgentTool({
    name: "evolver_sync_methodology",
    title: "同步方法论包",
    description:
      "手动触发 agent-evolver sync，把最新 CORE.md 与技能部署到各启用目标；可选向在线远端 Paseo 主机广播同步。仅在用户明确要求同步时调用。",
    input: z.object({
      force: z.boolean().optional().describe("true 时绕过幂等跳过强制同步"),
      pushHosts: z.boolean().optional().describe("true 时检测并向在线远端主机推送同步，缺省跟随插件设置"),
    }),
    async execute(input, context) {
      try {
        const bridgeOpts = await invocation(context.signal);
        const result = await syncMethodology(
          {
            ...bridgeOpts,
            force: input.force,
            pushHosts: input.pushHosts ?? bridgeOpts.pushOnlineHosts ?? false,
            pollIntervalMs: opts.pollIntervalMs,
          },
          context.paseo,
        );
        return toResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  });

  return [recordTool, lookupTool, syncTool];
}
