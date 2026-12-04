import { z } from "zod";

const flag = z.object({ enabled: z.boolean() });
export const syncModelSchema = z.object({ evolve: flag, pull: flag.extend({ checkOnOpen: z.boolean() }), push: flag })
  .refine(({ evolve, pull, push }) => !push.enabled || (evolve.enabled && pull.enabled));
export type SyncModel = z.infer<typeof syncModelSchema>;
export type SyncSwitch = "evolve" | "pull" | "push";

export function linkedSyncModel(model: SyncModel, key: SyncSwitch, enabled: boolean): SyncModel {
  const { evolve, pull, push } = model;
  if (key === "evolve") return { evolve: { enabled }, pull, push: { enabled: enabled && push.enabled } };
  if (key === "pull") return { evolve, pull: { ...pull, enabled }, push: { enabled: enabled && push.enabled } };
  if (enabled && !evolve.enabled) return model;
  return { evolve, pull: { ...pull, enabled: enabled || pull.enabled }, push: { enabled } };
}

const mode = z.enum(["system", "managed"]);
export const credentialModesSchema = z.object({ https: z.object({ mode }), ssh: z.object({ mode }) });
export const confirmationSchema = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().min(1).max(128);
export const rollbackPreviewSchema = z.object({ head: revision.optional(), current: revision.optional(), target: revision,
  releases: z.array(revision), confirmation: confirmationSchema });
export const sourcePreviewSchema = z.object({ status: z.literal("preview"), local: revision.nullable(), incoming: revision.nullable(),
  confirmRequired: z.boolean(), confirmation: confirmationSchema });
export const rolePreviewSchema = z.object({ status: z.literal("role-preview"), local: revision.nullable(), incoming: revision.nullable(),
  confirmRequired: z.literal(true), confirmation: confirmationSchema, choices: z.array(z.enum(["keep", "overwrite"])), remoteStatus: z.string(),
  localGeneration: z.object({ commits: z.number().int().nonnegative(), pendingPublication: z.boolean(),
    reviews: z.number().int().nonnegative(), worktree: z.boolean() }) });
export const configPreviewSchema = z.discriminatedUnion("status", [sourcePreviewSchema, rolePreviewSchema]);

/** Reject credential-bearing repository URLs before sending them to another process. */
export function privateRuleUrl(value: string): boolean {
  if (!value.includes("://")) return false;
  if (/[?#]/.test(value)) return true;
  const authority = /^([a-z][\w+.-]*):\/\/([^/\\]*)/i.exec(value);
  if (!authority || !authority[2].includes("@")) return false;
  return authority[1].toLowerCase() !== "ssh" || authority[2].slice(0, authority[2].lastIndexOf("@")).includes(":");
}
