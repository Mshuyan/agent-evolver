import assert from "node:assert/strict";
import test from "node:test";
import { attributeVersion } from "../dist/collect/attribution.js";
import { stitchTaskArcs } from "../dist/collect/stitcher.js";
import type { DeploymentRecord, NormalizedSession } from "../dist/types.js";

test("attributeVersion maps sessions to the version active at sessionStartedAt across upgrades", () => {
  const deployments: DeploymentRecord[] = [
    { host: "h1", version: "1.0.0", deployedAt: "2026-12-01T00:00:00Z", targets: ["claude"] },
    { host: "h1", version: "1.1.0", deployedAt: "2026-12-01T08:00:00Z", targets: ["claude"] },
  ];

  // Long-lived session started before 1.1.0 deploy must stay attributed to 1.0.0
  assert.equal(attributeVersion("2026-12-01T07:30:00Z", deployments), "1.0.0");
  // Session started after 1.1.0 deploy gets 1.1.0
  assert.equal(attributeVersion("2026-12-01T08:05:00Z", deployments), "1.1.0");
  // Session prior to first deploy is unattributed
  assert.equal(attributeVersion("2026-11-30T23:00:00Z", deployments), null);
});

test("stitchTaskArcs stitches Claude and Antigravity sessions via Tier 1 and Tier 2 links", () => {
  const s1: NormalizedSession = {
    source: "antigravity",
    sessionId: "agy-conv-1",
    cwd: "/work/repo-a",
    paseoWorkspaceId: "wks_123",
    startedAt: "2026-12-01T01:00:00Z",
    endedAt: "2026-12-01T01:20:00Z",
    effectiveVersion: "1.0.0",
    turns: [],
    frictionSignals: [],
    touchedFiles: ["/work/repo-a/src/api.ts"],
    referencedSessionIds: [],
  };
  const s2: NormalizedSession = {
    source: "claude",
    sessionId: "claude-sess-2",
    cwd: "/work/repo-a",
    paseoWorkspaceId: "wks_123",
    startedAt: "2026-12-01T01:25:00Z",
    endedAt: "2026-12-01T01:40:00Z",
    effectiveVersion: "1.0.0",
    turns: [],
    frictionSignals: [],
    touchedFiles: [],
    referencedSessionIds: [],
  };

  // Tier 2 heuristic: same cwd, <= 30 min gap, cross-provider + file overlap
  const s3: NormalizedSession = {
    source: "antigravity",
    sessionId: "agy-conv-3",
    cwd: "/work/repo-b",
    paseoWorkspaceId: null,
    startedAt: "2026-12-01T03:00:00Z",
    endedAt: "2026-12-01T03:15:00Z",
    effectiveVersion: "1.0.0",
    turns: [],
    frictionSignals: [],
    touchedFiles: ["/work/repo-b/README.md"],
    referencedSessionIds: [],
  };
  const s4: NormalizedSession = {
    source: "claude",
    sessionId: "claude-sess-4",
    cwd: "/work/repo-b",
    paseoWorkspaceId: null,
    startedAt: "2026-12-01T03:30:00Z",
    endedAt: "2026-12-01T03:45:00Z",
    effectiveVersion: "1.0.0",
    turns: [],
    frictionSignals: [],
    touchedFiles: ["/work/repo-b/README.md"],
    referencedSessionIds: ["agy-conv-3"],
  };

  // Unrelated session far later
  const s5: NormalizedSession = {
    source: "dsh",
    sessionId: "dsh-sess-5",
    cwd: "/work/repo-c",
    startedAt: "2026-12-01T10:00:00Z",
    endedAt: "2026-12-01T10:10:00Z",
    effectiveVersion: "1.0.0",
    turns: [],
    frictionSignals: [],
    touchedFiles: [],
    referencedSessionIds: [],
  };

  const arcs = stitchTaskArcs([s1, s2, s3, s4, s5], 30);
  assert.equal(arcs.length, 3);
  assert.deepEqual(arcs[0]!.sources, ["antigravity", "claude"]);
  assert.equal(arcs[0]!.linkReason, "paseo-workspace");
  assert.equal(arcs[1]!.linkReason, "handoff-ref");
  assert.equal(arcs[2]!.linkReason, "single");
});
