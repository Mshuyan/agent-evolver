import fs from "node:fs";
import os from "node:os";
import type { DeploymentRecord, ProjectPackManifest } from "../types.js";
import { readJsonl } from "../utils/fs.js";

/**
 * Host compatibility filter: records tagged with a different host are
 * excluded; legacy records without a `host` field (or with an empty one)
 * are always kept. An empty `host` argument disables filtering entirely.
 */
function matchesHost(record: DeploymentRecord, host: string): boolean {
  if (!host) return true;
  const recHost = typeof record.host === "string" ? record.host.trim().toLowerCase() : "";
  return recHost === "" || recHost === host;
}

/**
 * Load deployment records, optionally scoped to a host (defaults to the
 * current machine). Records written before host tagging existed omit the
 * `host` field and remain visible on every host for backward compatibility.
 */
export function loadDeployments(
  deploymentsFile: string,
  host: string = os.hostname()
): DeploymentRecord[] {
  if (!fs.existsSync(deploymentsFile)) return [];
  const wanted = host.trim().toLowerCase();
  const records = readJsonl<DeploymentRecord>(deploymentsFile);
  return records
    .filter((r) => Boolean(r.version && r.deployedAt))
    .filter((r) => matchesHost(r, wanted))
    .sort((a, b) => Date.parse(a.deployedAt) - Date.parse(b.deployedAt));
}

/**
 * A live project manifest is evidence only from its own publication time.
 * Use it for freshly enabled/legacy projects without a deployment ledger,
 * never to backfill the version of sessions already underway.
 */
export function projectExposureDeployments(
  deployments: DeploymentRecord[],
  manifest?: Pick<ProjectPackManifest, "packVersion" | "updatedAt"> | null,
): DeploymentRecord[] {
  if (deployments.length || !manifest || !Number.isFinite(Date.parse(manifest.updatedAt))) return deployments;
  return [{ host: "", version: manifest.packVersion, deployedAt: manifest.updatedAt, targets: [] }];
}

/**
 * Attributes a session to the pack version that was active when the session started,
 * preventing mid-session upgrades from misattributing earlier behavior.
 *
 * When `host` is provided, only deployments for that host (plus legacy
 * host-less records) are considered; when omitted, the given records are
 * used as-is (backward compatible).
 */
export function attributeVersion(
  sessionStartedAt: string,
  deployments: DeploymentRecord[],
  host?: string
): string | null {
  const startMs = Date.parse(sessionStartedAt);
  if (!Number.isFinite(startMs) || deployments.length === 0) return null;

  const wanted = host === undefined ? "" : host.trim().toLowerCase();
  const scoped = (wanted ? deployments.filter((d) => matchesHost(d, wanted)) : [...deployments])
    .sort((a, b) => Date.parse(a.deployedAt) - Date.parse(b.deployedAt));

  let matched: string | null = null;
  for (const dep of scoped) {
    const depMs = Date.parse(dep.deployedAt);
    if (!Number.isFinite(depMs)) continue;
    if (depMs <= startMs) {
      matched = dep.version;
    } else {
      break;
    }
  }
  return matched;
}
