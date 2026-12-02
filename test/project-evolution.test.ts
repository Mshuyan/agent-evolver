import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
  EvolutionProposal, NormalizedArc, PackManifest, ProjectEvolutionEntry,
  ProposedPrincipleChange, RedactedIncident,
} from "../src/types.js";

// Exercise emitted ESM, like the existing suite. Resolve types against source
// so --noEmit can run before the new modules have been built into dist.
function built<T>(relative: string): Promise<T> {
  return import(new URL("../dist/" + relative, import.meta.url).href) as Promise<T>;
}
const [
  { collectSessionsAndIncidents, matchEnabledProject, redactProjectText },
  { applyProjectReview, disableProject, enableProject, findRegisteredProject, getProjectStatus, listProjects, uninstallProject },
  { runDoctor },
  { recordMistake },
  { createDefaultConfig, loadConfig, saveConfig },
  { loadCandidates },
  { runScopedEvolve },
  { collectCrossProjectSignals, evaluateProjectEfficacy, runProjectEvolve },
  { applyProjectChangesToStaging, lintProjectPack, listProjectSnapshots, readProjectManifest, stageCurrentProjectPack, syncProjectArtifacts },
  { resolvePaths, resolveProjectPrivatePaths, resolveProjectRepoPaths },
  { appendJsonl, readJsonl },
  { formatDateInTimezone },
] = await Promise.all([
  built<typeof import("../src/collect/collector.js")>("collect/collector.js"),
  built<typeof import("../src/commands/project.js")>("commands/project.js"),
  built<typeof import("../src/commands/doctor.js")>("commands/doctor.js"),
  built<typeof import("../src/commands/record-mistake.js")>("commands/record-mistake.js"),
  built<typeof import("../src/config.js")>("config.js"),
  built<typeof import("../src/evolve/candidates.js")>("evolve/candidates.js"),
  built<typeof import("../src/evolve/evolver.js")>("evolve/evolver.js"),
  built<typeof import("../src/evolve/project-evolver.js")>("evolve/project-evolver.js"),
  built<typeof import("../src/pack/project-pack.js")>("pack/project-pack.js"),
  built<typeof import("../src/paths.js")>("paths.js"),
  built<typeof import("../src/utils/fs.js")>("utils/fs.js"),
  built<typeof import("../src/utils/time.js")>("utils/time.js"),
]);

const API_KEY = "sk-" + "fixturekey123456789abcdef";
const GH_TOKEN = "ghp_" + "fixturetoken123456789abcdef";
const PROJECT_MARKER = "AGENT-METHODOLOGY-PROJECT";
const GLOBAL_BLOCK = "<!-- AGENT-METHODOLOGY:BEGIN -->\nExisting global guidance.\n<!-- AGENT-METHODOLOGY:END -->";
const USER_AGENTS = "# User rules\n\nKeep this prose.\n\n" + GLOBAL_BLOCK + "\n";
const PROJECT_CLASS = "verify-current-result";
const PUZZLE_CLASS = "verify-evidence-before-claim";
const FIXED_TIME = "2026-06-02T12:00:00.000Z";

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function writeJson(file: string, value: unknown): void {
  write(file, JSON.stringify(value, null, 2) + "\n");
}

function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-project-test-"));
  const home = path.join(tmp, "fake-home");
  const paths = resolvePaths({ homeDir: home, evolverHome: path.join(home, ".agent-evolver") });
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.schedule.timezone = "Asia/Shanghai";
  config.paseo.enabled = "off";
  config.sources.enabled = ["claude"];
  config.sources.autoDetect = false;
  config.sources.arcStitching.enabled = false;
  config.runner.primary = { adapter: "mock", model: "fixture", timeoutSeconds: 5 };
  config.publish.autoGitCommitTag = false;
  config.publish.autoGitPush = false;
  const globalManifest: PackManifest = {
    schemaVersion: 1, packVersion: "1.0.0", updatedAt: FIXED_TIME,
    coreBudget: { maxChineseChars: 2000, maxPrinciples: 14, maxBytes: 10000 },
    principles: [{
      id: "P-VERF-01", title: "Verify independently", domain: "verification", status: "active",
      introducedIn: "1.0.0", lastTouchedIn: "1.0.0", targetMistakeClass: "unverified-completion", playbook: "verification",
    }],
    skills: [], changelogSummary: "Fixture global pack",
  };
  writeJson(path.join(paths.defaultPackRepo, "manifest.json"), globalManifest);
  write(path.join(paths.defaultPackRepo, "CORE.md"), "# Global methodology\n");
  saveConfig(paths, config);
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(tmp, "empty-gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  return { tmp, home, paths, config, gitEnv, clean: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

function makeProject(tmp: string, name: string): string {
  const root = path.join(tmp, name);
  write(path.join(root, "AGENTS.md"), USER_AGENTS);
  fs.mkdirSync(path.join(root, "src", "api"), { recursive: true });
  return fs.realpathSync(root);
}

function principle(id = "PP-TEST-01", mistakeClass = PROJECT_CLASS): ProposedPrincipleChange {
  return {
    id, action: "add", title: "核验订单结果", domain: "verification",
    targetMistakeClass: mistakeClass, playbook: "verify",
    trigger: "订单状态变化时", actionText: "先核验 src/orders/checkout.ts 的业务结果",
    antiPattern: "单凭进程存活宣称成功", selfCheck: "是否核验独立结果？",
  };
}

function proposal(changes: Partial<EvolutionProposal> = {}): EvolutionProposal {
  return {
    analysisSummary: "Fixture project retro",
    l0ToL3Findings: [],
    selfCritiquePass: { overfittingRisk: "low", sideEffectRisk: "low", leakageCheckPassed: true, notes: "Verified fixture" },
    bumpLevel: "none", changelogBullets: [], principleChanges: [], skillUpdates: [],
    ...changes,
  };
}

function patch(id = "PP-TEST-01", includeSkill = false): EvolutionProposal {
  const p = principle(id);
  if (includeSkill) p.playbook = "project-verify";
  return proposal({
    bumpLevel: "patch", principleChanges: [p],
    skillUpdates: includeSkill ? [{
      name: "project-verify", description: "Verify the business outcome of project changes",
      appendSectionMarkdown: "## Check the order result\n\nInspect src/orders/checkout.ts before claiming completion.",
    }] : [],
  });
}

function captureTree(root: string): Array<[string, string]> {
  if (!fs.existsSync(root)) return [];
  const result: Array<[string, string]> = [];
  const walk = (dir: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, item.name);
      const key = path.relative(root, file);
      if (item.isDirectory()) {
        result.push([key, "directory"]);
        walk(file);
      } else {
        result.push([key, fs.readFileSync(file).toString("base64")]);
      }
    }
  };
  walk(root);
  return result;
}

function gitFixture(root: string, env: NodeJS.ProcessEnv) {
  const git = (args: string[], input?: string) => execFileSync("git", ["--no-optional-locks", ...args], {
    cwd: root, env, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  git(["init", "--template=", "--object-format=sha1", "-b", "main"]);
  const tree = git(["mktree"], "");
  const identity = "Fixture <fixture@example.invalid> 1700000000 +0000";
  const initial = git(["hash-object", "-t", "commit", "-w", "--stdin"],
    "tree " + tree + "\nauthor " + identity + "\ncommitter " + identity + "\n\nInitial fixture\n");
  git(["update-ref", "refs/heads/main", initial]);
  const before = captureTree(path.join(root, ".git"));
  return {
    assertUnchanged() {
      assert.equal(git(["rev-list", "--count", "HEAD"]), "1");
      assert.equal(git(["rev-parse", "HEAD"]), initial);
      assert.equal(git(["for-each-ref", "--format=%(refname)", "refs/tags"]), "");
      assert.deepEqual(captureTree(path.join(root, ".git")), before);
    },
  };
}

function writeClaude(f: ReturnType<typeof fixture>, id: string, cwd: string, text: string, when = FIXED_TIME) {
  const roles = ["user", "assistant", "user"];
  const texts = ["Inspect authentication", "I changed authentication", text];
  write(path.join(f.paths.claudeProjectsDir, "fixtures", id + ".jsonl"),
    roles.map((role, index) => JSON.stringify({
      type: role, sessionId: id, cwd,
      timestamp: new Date(Date.parse(when) - (2 - index) * 1000).toISOString(),
      message: { role, content: texts[index] },
    })).join("\n") + "\n");
}

function overrideIncident(project: ProjectEvolutionEntry, id: string, occurs: string,
  options: { principleId?: string; mistakeClass?: string; version?: string } = {}): RedactedIncident {
  return {
    id, date: formatDateInTimezone(new Date(occurs), "Asia/Shanghai"),
    arcId: id, sources: ["claude"], sessionIds: [id], effectiveVersion: options.version ?? "1.0.1",
    signalType: "USER_CORRECTION", severity: "normal", summary: "User corrected project behavior",
    contextExcerpt: "Wrong approach", createdAt: new Date().toISOString(), occurredAt: occurs,
    suspectedOverridePrincipleId: options.principleId ?? "PP-TEST-02",
    inferredMistakeClass: options.mistakeClass ?? "user-correction",
    scope: "project", projectId: project.id, projectRoot: project.rootPath,
  };
}

function seedPromotionEvidence(f: ReturnType<typeof fixture>, project: ProjectEvolutionEntry): void {
  const now = new Date().toISOString();
  const date = formatDateInTimezone(new Date(now), f.config.schedule.timezone);
  const privatePaths = resolveProjectPrivatePaths(f.paths, project.id);
  const incident: RedactedIncident = {
    id: "project-promotion-evidence", date, arcId: "project-promotion-arc",
    sources: ["claude"], sessionIds: ["project-promotion-session"], effectiveVersion: "1.0.0",
    signalType: "MANUAL_RECORD", severity: "high", inferredMistakeClass: PROJECT_CLASS,
    summary: "The result was not verified", contextExcerpt: "Check the current result",
    createdAt: now, occurredAt: now, scope: "project", projectId: project.id,
  };
  appendJsonl(path.join(privatePaths.incidentsDir, date + ".jsonl"), incident);
}

test("enable/list/status/disable/uninstall preserves user prose, global block, and unrelated skills", async () => {
  const f = fixture();
  try {
    const root = makeProject(f.tmp, "lifecycle");
    const { config, project, manifest, snapshotDir } = enableProject(f.config, f.paths, { dir: root, publishMode: "auto" });
    const repo = resolveProjectRepoPaths(root);
    assert.equal(readProjectManifest(repo.manifestFile).packVersion, "1.0.0");
    assert.equal(readProjectManifest(path.join(snapshotDir, "manifest.json")).projectId, project.id);
    assert.equal(manifest.packVersion, "1.0.0");
    assert.equal(findRegisteredProject(config, path.join(root, "src", "api"))?.id, project.id);
    assert.equal(getProjectStatus(config, f.paths, root).lint.ok, true);
    assert.deepEqual(listProjects(config, f.paths).map((p) => [p.id, p.packVersion, p.snapshotCount]), [[project.id, "1.0.0", 1]]);

    const unrelated = path.join(repo.projectSkillsDir, "user-owned", "SKILL.md");
    write(unrelated, "User-owned skill\n");
    seedPromotionEvidence(f, project);
    const published = await runProjectEvolve(config, f.paths, project, {
      mode: "daily", skipCollect: true, force: true, mockHandler: () => JSON.stringify(patch("PP-TEST-01", true)),
    });
    assert.equal(published.action, "published", JSON.stringify(published.lint));
    const agents = fs.readFileSync(repo.agentsMdFile, "utf8");
    assert.ok(agents.includes(GLOBAL_BLOCK));
    assert.ok(agents.includes("Keep this prose."));
    assert.match(agents, /<!-- AGENT-METHODOLOGY-PROJECT:BEGIN\b/);
    assert.match(agents, /<!-- AGENT-METHODOLOGY-PROJECT:END -->/);
    assert.equal(getProjectStatus(config, f.paths, project.id).latestScorecard?.date, published.date);
    const disabled = disableProject(config, f.paths, project.id);
    assert.equal(disabled.enabled, false);
    const updated = loadConfig(f.paths);
    assert.equal(listProjects(updated, f.paths)[0]?.enabled, false);
    const removed = uninstallProject(updated, f.paths, { dirOrId: project.id });
    assert.equal(removed.ok, true);
    assert.equal(fs.existsSync(repo.manifestFile), false);
    assert.equal(fs.existsSync(path.join(repo.projectSkillsDir, "project-verify")), false);
    assert.equal(fs.readFileSync(unrelated, "utf8"), "User-owned skill\n");
    assert.equal(fs.readFileSync(repo.agentsMdFile, "utf8").trimEnd(), USER_AGENTS.trimEnd());
    assert.deepEqual(listProjects(loadConfig(f.paths), f.paths), []);
    assert.equal(fs.existsSync(snapshotDir), true);
  } finally {
    f.clean();
  }
});

test("project lint permits business vocabulary and relative paths but rejects leaks, over-budget cards and escaping skills", () => {
  const f = fixture();
  try {
    const project = enableProject(f.config, f.paths, { dir: makeProject(f.tmp, "lint") }).project;
    const staging = path.join(f.tmp, "lint-staging");
    stageCurrentProjectPack(project, staging);
    applyProjectChangesToStaging(staging, [{
      ...principle(), actionText: "For acme-shop Next.js order-checkout, inspect src/orders/checkout.ts.",
    }], [], "1.0.1");
    const coreFile = path.join(staging, "CORE.md");
    const manifestFile = path.join(staging, "manifest.json");
    const goodCore = fs.readFileSync(coreFile, "utf8");
    const goodManifest = readProjectManifest(manifestFile);
    assert.equal(lintProjectPack(staging).ok, true);
    const codes = () => lintProjectPack(staging).issues.map((issue) => issue.code);
    for (const [bad, code] of [
      [API_KEY, "LEAK_API_KEY"], [GH_TOKEN, "LEAK_GH_TOKEN"],
      ["-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----", "LEAK_PRIVATE_KEY"],
      ["/home/alice/secret.txt", "LEAK_PERSONAL_PATH"], ["/Users/bob/secret.txt", "LEAK_PERSONAL_PATH"],
      ["/mnt/host-x/repo/secret.txt", "LEAK_PERSONAL_PATH"], ["C:\\Users\\bob\\secret.txt", "LEAK_PERSONAL_PATH"],
      ["失".repeat(1600), "PROJECT_CHARTER_CHINESE_BUDGET_EXCEEDED"],
      ["失".repeat(145), "PRINCIPLE_CHINESE_BUDGET_EXCEEDED"],
      ["a".repeat(8100), "PROJECT_CHARTER_BYTES_EXCEEDED"],
    ]) {
      write(coreFile, goodCore + "\n" + bad + "\n");
      assert.ok(codes().includes(code!), code);
    }
    write(coreFile, goodCore);
    const many = Array.from({ length: 11 }, (_, i) => principle("PP-TEST-" + String(i + 1).padStart(2, "0")));
    applyProjectChangesToStaging(staging, many, [], "1.0.2");
    assert.ok(codes().includes("PROJECT_PRINCIPLE_COUNT_EXCEEDED"));
    write(coreFile, goodCore);
    writeJson(manifestFile, { ...goodManifest, principles: [{ ...goodManifest.principles[0], id: "P-TEST-01" }] });
    assert.ok(codes().includes("INVALID_PROJECT_PRINCIPLE_ID"));
    writeJson(manifestFile, { ...goodManifest, skills: [{ name: "project-escape", path: "../outside.md", description: "Escape fixture" }] });
    assert.ok(codes().includes("SKILL_PATH_ESCAPE"));
    const outside = path.join(f.tmp, "outside");
    write(path.join(outside, "SKILL.md"), "outside the staging pack\n");
    fs.mkdirSync(path.join(staging, "skills"));
    fs.symlinkSync(outside, path.join(staging, "skills", "project-escape"), process.platform === "win32" ? "junction" : "dir");
    writeJson(manifestFile, { ...goodManifest, skills: [{ name: "project-escape", path: "skills/project-escape/SKILL.md", description: "Escape fixture" }] });
    assert.ok(codes().includes("SKILL_SYMLINK_ESCAPE"));
  } finally {
    f.clean();
  }
});

test("one collection writes deduplicated, differently redacted global and project incidents and attributes PP overrides", async () => {
  const f = fixture();
  try {
    const root = makeProject(f.tmp, "collect");
    const { config, project } = enableProject(f.config, f.paths, { dir: root });
    const repo = resolveProjectRepoPaths(root);
    const projectPaths = resolveProjectPrivatePaths(f.paths, project.id);
    const manifest = readProjectManifest(repo.manifestFile);
    writeJson(repo.manifestFile, { ...manifest, principles: [{
      id: "PP-TEST-01", title: "Verify checkout", domain: "verification", status: "active",
      introducedIn: "1.0.0", lastTouchedIn: "1.0.0", targetMistakeClass: PROJECT_CLASS, playbook: "verify",
    }] });
    appendJsonl(projectPaths.deploymentsFile, { host: os.hostname(), version: "1.1.0", deployedAt: "2026-06-01T00:00:00Z", targets: [] });
    const file = root.replace(/\\/g, "/") + "/src/api/auth.ts";
    writeClaude(f, "dual", path.join(root, "src", "api"),
      "Wrong, PP-TEST-01 must check " + file + " and " + path.join(f.home, "secret.txt") + " " + API_KEY);

    const before = captureTree(f.tmp);
    const preview = await collectSessionsAndIncidents(config, f.paths, { dryRun: true });
    assert.deepEqual(captureTree(f.tmp), before);
    assert.equal(preview.incidentsCreated, 1);
    assert.equal(preview.byProject?.[project.id], 1);
    const result = await collectSessionsAndIncidents(config, f.paths);
    const global = result.incidents[0]!;
    const scoped = result.projectIncidents?.[project.id]?.[0];
    assert.ok(scoped);
    assert.equal(global.scope, "global");
    assert.equal(global.projectId, project.id);
    assert.equal(global.projectRoot, null);
    assert.match(global.contextExcerpt, /<WORKSPACE_[12]>/);
    assert.match(global.contextExcerpt, /<HOME>/);
    assert.equal(scoped.scope, "project");
    assert.equal(scoped.projectId, project.id);
    assert.equal(scoped.projectRoot, root);
    assert.equal(scoped.effectiveVersion, "1.1.0");
    assert.equal(scoped.suspectedOverridePrincipleId, "PP-TEST-01");
    assert.equal(scoped.occurredAt, FIXED_TIME);
    assert.match(scoped.id, /^[0-9a-f]{16}$/);
    assert.match(scoped.contextExcerpt, /src\/api\/auth\.ts/);
    assert.match(scoped.contextExcerpt, /<HOME>/);
    for (const incident of [global, scoped]) {
      assert.match(incident.contextExcerpt, /<REDACTED:SECRET_1>/);
      assert.ok(!incident.contextExcerpt.includes(f.home));
      assert.ok(!incident.contextExcerpt.includes(API_KEY));
      assert.ok(!incident.contextExcerpt.includes(root.replace(/\\/g, "/")));
    }
    assert.deepEqual(readJsonl(path.join(f.paths.incidentsDir, global.date + ".jsonl")), [global].map((i) => JSON.parse(JSON.stringify(i))));
    assert.deepEqual(readJsonl(path.join(projectPaths.incidentsDir, scoped.date + ".jsonl")), [scoped]);
    const repeated = await collectSessionsAndIncidents(config, f.paths, { ignoreWatermarks: true });
    assert.equal(repeated.incidentsCreated, 0);
    assert.equal(repeated.byProject?.[project.id], 0);

    const foreignRoot = { ...project, id: "windows", rootPath: "D:\\work\\repo" };
    const nested = { ...foreignRoot, id: "nested", rootPath: "d:/WORK/Repo/packages/core" };
    assert.equal(matchEnabledProject("d:/WORK/repo/packages/core/src", [foreignRoot, nested])?.id, nested.id);
    assert.equal(matchEnabledProject("d:/WORK/repository", [foreignRoot]), null);
    assert.equal(redactProjectText(
      "D:/Work/Repo/src/a.ts D:\\Work\\Repo\\src\\b.ts D:/Work/Repo D:/Work/Repository", foreignRoot.rootPath, { homeDir: f.home }
    ), "src/a.ts src\\b.ts . D:/Work/Repository");
    const nestedFixture = root.replace(/\\/g, "/") + "/nested";
    const otherFixture = path.join(f.tmp, "other").replace(/\\/g, "/");
    const redacted = redactProjectText(
      [nestedFixture + "/notes.md", otherFixture + "/main.ts", "/mnt/host-x/Users/other/private.txt",
        "someone@example.invalid", "10.12.20.22", "api.corp", "fd00::12", "deny-me"].join(" "),
      root, { homeDir: f.home, workspaceRoots: [root, otherFixture, nestedFixture], denylistPatterns: ["deny-me"] }
    );
    assert.equal(redacted,
      "<WORKSPACE_2>/notes.md <WORKSPACE_1>/main.ts <HOME> <EMAIL> <IP> <INTERNAL_HOST> <INTERNAL_HOST> <REDACTED:CUSTOM>");
  } finally {
    f.clean();
  }
});

test("review mode stages privately and explicit apply changes managed files without changing any Git metadata", async () => {
  const f = fixture();
  try {
    const root = makeProject(f.tmp, "review");
    const git = gitFixture(root, f.gitEnv);
    const { config, project } = enableProject(f.config, f.paths, { dir: path.join(root, "src"), publishMode: "review", syncClaudeProjectRules: true });
    const repo = resolveProjectRepoPaths(root);
    assert.equal(project.rootPath, root);
    seedPromotionEvidence(f, project);
    const before = captureTree(root);
    const review = await runProjectEvolve(config, f.paths, project, {
      mode: "daily", force: true, mockHandler: (prompt) => {
        assert.match(prompt, /全局已覆盖排重索引/);
        assert.match(prompt, /P-VERF-01/);
        assert.match(prompt, /PP-<DOMAIN>-<NN>/);
        return JSON.stringify(patch("PP-TEST-01", true));
      },
    });
    assert.equal(review.action, "review_pending", JSON.stringify(review.lint));
    assert.equal(review.newVersion, "1.0.1");
    assert.ok(review.reviewArtifactPath && fs.existsSync(review.reviewArtifactPath));
    assert.deepEqual(captureTree(root), before);
    assert.equal(listProjects(config, f.paths)[0]?.pendingReviewsCount, 1);
    const applied = applyProjectReview(config, f.paths, { dirOrId: root, reviewPath: review.reviewArtifactPath });
    assert.equal(applied.version, "1.0.1");
    assert.equal(readProjectManifest(repo.manifestFile).principles[0]?.id, "PP-TEST-01");
    assert.ok(fs.readFileSync(repo.agentsMdFile, "utf8").includes(PROJECT_MARKER));
    assert.ok(fs.readFileSync(path.join(repo.projectSkillsDir, "project-verify", "SKILL.md"), "utf8").includes("src/orders/checkout.ts"));
    assert.ok(fs.readFileSync(repo.claudeProjectRulesFile, "utf8").includes("PP-TEST-01"));
    assert.equal(getProjectStatus(config, f.paths, project.id).pendingReviewsCount, 0);
    git.assertUnchanged();
  } finally {
    f.clean();
  }
});

test("auto publishes new versions and rolls back content using private snapshots, without Git mutations", async () => {
  const f = fixture();
  try {
    const root = makeProject(f.tmp, "auto");
    const git = gitFixture(root, f.gitEnv);
    const { config, project } = enableProject(f.config, f.paths, { dir: root, publishMode: "auto" });
    const privatePaths = resolveProjectPrivatePaths(f.paths, project.id);
    const repo = resolveProjectRepoPaths(root);
    // Exercise the publication safety net as well as enable's baseline.
    assert.deepEqual(listProjectSnapshots(privatePaths), ["v1.0.0"]);
    fs.rmSync(path.join(privatePaths.snapshotsDir, "v1.0.0"), { recursive: true });
    seedPromotionEvidence(f, project);
    const published = await runProjectEvolve(config, f.paths, project, {
      mode: "daily", force: true, mockHandler: () => JSON.stringify(patch("PP-TEST-02")),
    });
    assert.equal(published.action, "published", JSON.stringify(published.lint));
    assert.equal(published.newVersion, "1.0.1");
    assert.deepEqual(listProjectSnapshots(privatePaths), ["v1.0.0", "v1.0.1"]);
    assert.deepEqual(readProjectManifest(path.join(privatePaths.snapshotsDir, "v1.0.0", "manifest.json")).principles, []);
    assert.equal(readProjectManifest(repo.manifestFile).principles[0]?.id, "PP-TEST-02");

    const timestamp = new Date().toISOString();
    for (const id of ["override-a", "override-b"]) {
      const incident = overrideIncident(project, id, timestamp);
      appendJsonl(path.join(privatePaths.incidentsDir, incident.date + ".jsonl"), incident);
    }
    const restored = await runProjectEvolve(config, f.paths, project, {
      mode: "daily", mockHandler: () => assert.fail("Rollback must take precedence over the runner"),
    });
    assert.equal(restored.action, "rolled_back");
    assert.equal(restored.scorecard.rollbackDecision.tier, "immediate");
    assert.equal(restored.scorecard.rollbackDecision.targetVersion, "v1.0.0");
    assert.equal(restored.newVersion, "1.0.2");
    assert.equal(restored.rolledBackFromVersion, "1.0.0");
    assert.deepEqual(readProjectManifest(repo.manifestFile).principles, []);
    assert.ok(!fs.readFileSync(repo.agentsMdFile, "utf8").includes("PP-TEST-02"));
    assert.ok(loadCandidates(privatePaths.candidatesFile).some((c) => c.mistakeClass === PROJECT_CLASS && c.status === "observing"));
    assert.equal(fs.existsSync(restored.retroPath), true);
    git.assertUnchanged();
  } finally {
    f.clean();
  }
});

test("record-mistake and doctor use project-private data, and the CLI validates scope and preserves global JSON", async () => {
  const f = fixture();
  try {
    const cwd = makeProject(f.tmp, "manual");
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const env = { ...f.gitEnv, AGENT_EVOLVER_HOME: f.paths.evolverHome, AGENT_EVOLVER_TEST_HOME: f.home };
    const runCli = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
    const cliEnable = runCli(["project", "enable", "--claude-rules", "--no-skills", "--project", cwd]);
    assert.equal(cliEnable.status, 0, cliEnable.stderr);
    const { project } = JSON.parse(cliEnable.stdout) as { project: ProjectEvolutionEntry };
    assert.equal(project.syncClaudeProjectRules, true);
    assert.equal(project.syncSkills, false);
    const config = loadConfig(f.paths);
    const privatePaths = resolveProjectPrivatePaths(f.paths, project.id);
    const args = ["record-mistake", "--scope", "project", "--project", cwd,
      "--summary", "Inspect " + path.join(cwd, "src", "api", "auth.ts").replace(/\\/g, "/"),
      "--context", "Incorrect result " + path.join(f.home, "secret.txt") + " " + API_KEY];
    const recorded = runCli(args);
    assert.equal(recorded.status, 0, recorded.stderr);
    const incident = JSON.parse(recorded.stdout) as RedactedIncident;
    assert.equal(incident.scope, "project");
    assert.equal(incident.projectId, project.id);
    assert.equal(incident.effectiveVersion, "1.0.0");
    assert.match(incident.summary, /src\/api\/auth\.ts/);
    assert.match(incident.contextExcerpt, /<HOME>/);
    assert.match(incident.contextExcerpt, /<REDACTED:SECRET_1>/);
    assert.ok(!incident.contextExcerpt.includes(API_KEY));
    assert.ok(!incident.contextExcerpt.includes(f.home));
    assert.equal(runCli(args).status, 0);
    assert.deepEqual(readJsonl(path.join(privatePaths.incidentsDir, incident.date + ".jsonl")), [incident]);
    assert.equal(loadCandidates(privatePaths.candidatesFile).length, 1);
    assert.equal(fs.existsSync(f.paths.incidentsDir), false);
    assert.throws(() => recordMistake({ config, paths: f.paths, scope: "project", projectDir: f.tmp,
      summary: "Unknown project" }), /project enable <dir>/);
    assert.equal(recordMistake({ config, paths: f.paths, summary: "Global manual record" }).scope, "global");
    assert.equal((await runDoctor(config, f.paths)).checks.find((check) => check.name === "registered-projects")?.status, "ok");
    const missing = structuredClone(config);
    missing.projects!.registered.push({ ...project, id: "missing", name: "Missing project", rootPath: path.join(f.tmp, "missing") });
    const check = (await runDoctor(missing, f.paths)).checks.find((item) => item.name === "registered-projects");
    assert.equal(check?.status, "warn");
    assert.match(check?.detail ?? "", /Missing project.*missing project directory/);
    const invalid = runCli(["evolve", "--scope", "--dry-run"]);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /--scope requires a value/);
    assert.equal(runCli(["record-mistake", "--summary", "invalid", "--scope", "all"]).status, 1);
    const legacy = runCli(["evolve", "--scope", "global", "--dry-run"]);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.equal(JSON.parse(legacy.stdout).action, "no_incidents");
    assert.ok(!("projects" in JSON.parse(legacy.stdout)));
    assert.equal(JSON.parse(runCli(["project", "status", cwd]).stdout).packVersion, "1.0.0");
  } finally {
    f.clean();
  }
});

test("all-scope weekly collects once, runs projects first, then finds newly elevated cross-project evidence", async () => {
  const f = fixture();
  try {
    const firstRoot = makeProject(f.tmp, "first");
    const secondRoot = makeProject(f.tmp, "second");
    const first = enableProject(f.config, f.paths, { dir: firstRoot, name: "First" });
    const second = enableProject(first.config, f.paths, { dir: secondRoot, name: "Second" });
    const { config } = second;
    const privateFirst = resolveProjectPrivatePaths(f.paths, first.project.id);
    const firstStage = path.join(f.tmp, "first-stage");
    stageCurrentProjectPack(first.project, firstStage);
    applyProjectChangesToStaging(firstStage, [principle("PP-TEST-01", PUZZLE_CLASS)], [], "1.0.1");
    syncProjectArtifacts(first.project, privateFirst, firstStage);
    writeJson(path.join(privateFirst.rootDir, "elevate-candidates.json"), [
      { mistakeClass: PUZZLE_CLASS, summary: "Same first project" },
      { mistakeClass: "VERIFY_EVIDENCE_BEFORE_CLAIM", summary: "Same project must not be counted twice" },
    ]);
    const singleProjectElevations = collectCrossProjectSignals(config, f.paths);
    assert.equal(singleProjectElevations.length, 1);
    assert.equal(singleProjectElevations[0]?.explicitElevation, true);
    assert.deepEqual(singleProjectElevations[0]?.projectIds, [first.project.id]);
    const now = new Date().toISOString();
    const date = formatDateInTimezone(new Date(now), config.schedule.timezone);
    writeClaude(f, "first-incident", firstRoot, "Wrong, verify the response first", now);
    writeClaude(f, "second-incident", secondRoot, "Wrong, check actual evidence", now);
    const order: string[] = [];
    const result = await runScopedEvolve(config, f.paths, {
      scope: "all", mode: "weekly", date, mockHandler: (prompt) => {
        const header = prompt.split("\n")[0]!;
        if (header.endsWith("First")) {
          order.push("first");
          assert.match(prompt, /first-incident/);
          assert.doesNotMatch(prompt, /second-incident/);
          assert.equal(fs.existsSync(f.paths.watermarksFile), true);
          writeClaude(f, "late-incident", secondRoot, "Wrong, should appear next run only", now);
          return JSON.stringify(proposal());
        }
        if (header.endsWith("Second")) {
          order.push("second");
          assert.match(prompt, /second-incident/);
          assert.doesNotMatch(prompt, /late-incident/);
          return JSON.stringify(proposal({ l0ToL3Findings: [{
            mistakeClass: "VERIFY_EVIDENCE_BEFORE_CLAIM", l0Symptom: "Unsupported claim",
            l1ActionError: "Claimed success", l2ProcessGap: "No evidence gate", l3CognitiveRootCause: "Inferred outcome from activity",
            severity: "normal", recommendedAction: "incubate", elevateToGlobal: true,
          }] }));
        }
        order.push("global");
        assert.match(prompt, /## 跨项目共性升格候选（Project → Global）/);
        assert.match(prompt, new RegExp(PUZZLE_CLASS));
        assert.match(prompt, /2 个项目/);
        assert.match(prompt, /Unsupported claim/);
        return JSON.stringify(proposal());
      },
    });
    assert.deepEqual(order, ["first", "second", "global"]);
    assert.equal(result.ok, true);
    assert.equal(result.global?.scorecard.totalSessionsScanned, 2);
    assert.deepEqual(result.projects.map(({ result: p }) => p.scorecard.totalSessionsScanned), [1, 1]);
    assert.doesNotMatch(fs.readFileSync(f.paths.watermarksFile, "utf8"), /late-incident/);
    const candidates = collectCrossProjectSignals(config, f.paths);
    assert.deepEqual(candidates.map((c) => c.targetMistakeClass), [PUZZLE_CLASS]);
    assert.deepEqual(candidates[0]?.projectIds, [first.project.id, second.project.id].sort());
  } finally {
    f.clean();
  }
});

test("dry-run with no live manifest and malformed independent review never writes project or private state", async () => {
  const f = fixture();
  try {
    const root = makeProject(f.tmp, "dry");
    const { config, project } = enableProject(f.config, f.paths, { dir: root, publishMode: "auto" });
    fs.rmSync(resolveProjectRepoPaths(root).manifestFile);
    seedPromotionEvidence(f, project);
    const before = captureTree(f.tmp);
    const opts = { mode: "weekly", force: true, dryRun: true, skipCollect: true } as const;
    const preview = await runProjectEvolve(config, f.paths, project, {
      ...opts, mockHandler: () => JSON.stringify(patch()),
    });
    assert.equal(preview.action, "review_pending", JSON.stringify(preview.lint));
    assert.equal(preview.scorecard.totalIncidents, 1);
    assert.equal(preview.reviewArtifactPath, undefined);
    assert.deepEqual(captureTree(f.tmp), before);
    config.runner.reviewer = { adapter: "mock", model: "review-fixture", timeoutSeconds: 5 };
    const blocked = await runProjectEvolve(config, f.paths, project, {
      ...opts, mockHandler: (prompt) => {
        if (!prompt.startsWith("# 项目演进独立红队评审")) return JSON.stringify(patch());
        assert.match(prompt, /demotedGuidance/);
        assert.match(prompt, /selfCritiquePass/);
        return "invalid reviewer response";
      },
    });
    assert.equal(blocked.action, "reviewer_rejected");
    assert.equal(blocked.reviewerOutcome?.approved, false);
    assert.deepEqual(captureTree(f.tmp), before);
  } finally {
    f.clean();
  }
});

test("project evaluation uses occurrence time, host deployment, strict 24h, and only scoped sessions", () => {
  const f = fixture();
  try {
    const root = makeProject(f.tmp, "eval");
    const { config, project } = enableProject(f.config, f.paths, { dir: root });
    const other = enableProject(config, f.paths, { dir: makeProject(f.tmp, "eval-other") });
    const privatePaths = resolveProjectPrivatePaths(f.paths, project.id);
    const stage = path.join(f.tmp, "eval-stage");
    stageCurrentProjectPack(project, stage);
    applyProjectChangesToStaging(stage, [principle("PP-TEST-02")], [], "1.0.1");
    syncProjectArtifacts(project, privatePaths, stage);
    const deployment = { host: os.hostname(), version: "1.0.1", deployedAt: "2026-06-01T09:00:00Z", targets: [] };
    writeJsonLines(privatePaths.deploymentsFile, [deployment, { ...deployment, host: "other-host", version: "9.0.0" }]);
    const validTime = "2026-06-02T10:00:00Z";
    const a = overrideIncident(project, "valid-a", validTime);
    const invalid = [
      overrideIncident(project, "too-old", "2026-06-01T11:00:00Z"),
      overrideIncident(project, "pre-deploy", "2026-06-01T08:00:00Z"),
      overrideIncident(project, "future", "2026-06-02T13:00:00Z"),
      { ...overrideIncident(project, "no-occurrence", validTime), occurredAt: undefined, createdAt: validTime },
    ];
    for (const inc of [a, ...invalid]) appendJsonl(path.join(privatePaths.incidentsDir, inc.date + ".jsonl"), inc);
    const arc = (id: string, cwd: string): NormalizedArc => ({
      arcId: id, sources: ["claude"], sessionIds: [id], linkReason: "single", cwd,
      startedAt: validTime, endedAt: validTime, effectiveVersion: "9.0.0", frictionSignals: [],
      sessions: [{ source: "claude", sessionId: id, cwd, startedAt: validTime, endedAt: validTime,
        effectiveVersion: "9.0.0", frictionSignals: [], touchedFiles: [], referencedSessionIds: [], turns: [] }],
    });
    const evalOpts = { config: other.config, paths: f.paths, project, now: FIXED_TIME, dryRun: true,
      collectedArcs: [arc("valid-a", root), arc("unrelated", other.project.rootPath)] };
    const card = evaluateProjectEfficacy(evalOpts);
    assert.equal(card.activeVersion, "1.0.1");
    assert.equal(card.totalArcsScanned, 1);
    assert.equal(card.totalSessionsScanned, 2);
    assert.equal(card.reach.sessionsAttributedToLatest, 2);
    assert.equal(card.rollbackDecision.shouldRollback, false);
    const validB = overrideIncident(project, "valid-b", "2026-06-02T11:59:00Z");
    appendJsonl(path.join(privatePaths.incidentsDir, validB.date + ".jsonl"), validB);
    const next = evaluateProjectEfficacy(evalOpts);
    assert.equal(next.rollbackDecision.tier, "immediate");
    assert.deepEqual(next.rollbackDecision.offendingPrincipleIds, ["PP-TEST-02"]);
    assert.equal(fs.existsSync(privatePaths.evalsDir), false);
    const historical = evaluateProjectEfficacy({ ...evalOpts, date: "2026-06-02", now: "2026-06-04T10:00:00Z" });
    assert.equal(historical.rollbackDecision.tier, "immediate");
    assert.equal(historical.totalIncidents, 4);
  } finally {
    f.clean();
  }
});

test("project efficacy distinguishes clean promotion, demotion, hardening, and windowed rollback", () => {
  const f = fixture();
  try {
    const root = makeProject(f.tmp, "verdicts");
    const { config, project } = enableProject(f.config, f.paths, { dir: root });
    const privatePaths = resolveProjectPrivatePaths(f.paths, project.id);
    const stage = path.join(f.tmp, "verdict-stage");
    stageCurrentProjectPack(project, stage);
    const classes = ["clean-case", "rigid-case", "repeat-case", "regression-case"];
    const additions = classes.map((name, i) => principle("PP-TEST-0" + (i + 1), name));
    const manifest = applyProjectChangesToStaging(stage, additions, [], "1.0.1");
    manifest.principles[2]!.status = "active";
    writeJson(path.join(stage, "manifest.json"), manifest);
    syncProjectArtifacts(project, privatePaths, stage);
    const occurs = "2026-05-31T12:00:00.000Z";
    writeJsonLines(privatePaths.deploymentsFile, [{
      host: os.hostname(), version: "1.0.1", deployedAt: "2026-05-27T12:00:00.000Z", targets: [],
    }]);
    const incidents = [
      overrideIncident(project, "demote-a", occurs),
      overrideIncident(project, "demote-b", occurs),
      ...["harden-a", "harden-b", "harden-c"].map((id) =>
        overrideIncident(project, id, occurs, { principleId: "PP-TEST-03", mistakeClass: "repeat-case" })),
      overrideIncident(project, "windowed-a", occurs, { principleId: "PP-TEST-04", mistakeClass: "regression-case" }),
    ];
    for (const incident of incidents) appendJsonl(path.join(privatePaths.incidentsDir, incident.date + ".jsonl"), incident);
    const card = evaluateProjectEfficacy({ config, paths: f.paths, project, now: FIXED_TIME });
    assert.deepEqual(card.verdicts.map((v) => v.verdict), ["promote", "demote", "harden", "rollback"]);
    assert.equal(card.hardenSuggestions?.[0]?.relatedPrincipleId, "PP-TEST-03");
    assert.equal(card.rollbackDecision.tier, "windowed");
    assert.deepEqual(card.rollbackDecision.offendingPrincipleIds, ["PP-TEST-04"]);
    assert.equal(card.rollbackDecision.targetVersion, "v1.0.0");
    assert.equal(fs.existsSync(path.join(privatePaths.evalsDir, card.date + ".json")), true);
  } finally {
    f.clean();
  }
});

function writeJsonLines(file: string, entries: unknown[]): void {
  write(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}
