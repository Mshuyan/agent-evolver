import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Persisted plugin settings (host scope). All path fields are optional:
 * an empty string means "resolve through the built-in candidates".
 */
export const evolverSettingsSchema = z.object({
  /** Optional explicit agent-evolver CLI path; empty resolves bundled dist/cli.js or PATH. */
  cliPath: z.string().default(""),
  /** Optional override of ~/.agent-evolver; empty uses the default (or AGENT_EVOLVER_HOME). */
  evolverHome: z.string().default(""),
  /** Inject the evolver_* agent tools into top-level interactive sessions. */
  injectTools: z.boolean().default(true),
  /** After a sync, detect online remote Paseo hosts and push sync to them. */
  pushOnlineHosts: z.boolean().default(false),
});

export type EvolverSettingsValues = z.infer<typeof evolverSettingsSchema>;

export const DEFAULT_EVOLVER_SETTINGS: EvolverSettingsValues = evolverSettingsSchema.parse({});

export const evolverSettings = defineSettings({
  id: "config",
  scope: "host",
  version: 1,
  schema: evolverSettingsSchema,
});
