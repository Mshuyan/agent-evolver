import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// Accept the documented second-resolution form as well as core's millisecond IDs.
const idPattern = /^(\d{4}-\d{2}-\d{2})-([01]\d|2[0-3])([0-5]\d)([0-5]\d)(?:-(\d{3}))?-(daily|weekly)$/;
function idTime(id: string): number {
  const match = idPattern.exec(id);
  if (!match) return NaN;
  const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5] ?? "000"}Z`;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso ? date.getTime() : NaN;
}
export const reportIdSchema = z.string().refine((id) => Number.isFinite(idTime(id)), "无效的报告编号");
export const reportHostSchema = z.string().trim().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/);
export const compareReportIds = (a: string, b: string) => idTime(a) - idTime(b) || a.localeCompare(b);

export const reportOutcomeSchema = z.enum(["published", "review_pending", "no_change", "failed", "rolled_back"]);
export type ReportOutcome = z.infer<typeof reportOutcomeSchema>;
export const reportMetadataSchema = z.object({
  id: reportIdSchema, createdAt: z.iso.datetime({ offset: true }), mode: z.enum(["daily", "weekly"]),
  scope: z.enum(["global", "project", "all"]), trigger: z.enum(["scheduler", "paseo", "cli", "hook"]),
  outcome: reportOutcomeSchema, headline: z.string().min(1), needsAction: z.string().nullable(),
  autoHandling: z.string().min(1),
  version: z.string().nullable(), important: z.boolean(),
}).refine((item) => item.id.endsWith("-" + item.mode) && item.important === (item.outcome !== "no_change"));
export type ReportMetadata = z.infer<typeof reportMetadataSchema>;
export const reportStateSchema = z.object({
  lastSeenReportId: reportIdSchema.nullable(),
  lastNotifiedReportId: reportIdSchema.nullable(),
});
export type ReportState = z.infer<typeof reportStateSchema>;
export const reportDocumentSchema = z.object({ report: reportMetadataSchema, markdown: z.string() });

export const evolverReportsRpc = defineRpc({
  name: "evolver.reports",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("list"), limit: z.number().int().positive().optional() }).strict(),
    z.object({ action: z.literal("read"), id: reportIdSchema }).strict(),
  ]),
  output: z.union([
    z.object({ ok: z.literal(true), action: z.literal("list"), reports: z.array(reportMetadataSchema),
      lastSeenReportId: reportIdSchema.nullable() }),
    z.object({ ok: z.literal(true), action: z.literal("read"), report: reportMetadataSchema, markdown: z.string() }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]),
});
