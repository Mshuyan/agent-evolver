import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentToolContext, PluginHandlerContext } from "@getpaseo/plugin/server";
import { evolverLookupResultSchema, evolverStatusRpc } from "../shared/contracts.ts";
import {
  createEvolverTools,
  EVOLVER_TOOLS_HINT,
  shouldInjectEvolverTools,
} from "../server/agent-tools.ts";
import {
  getEvolverStatus,
  lookupMethodology,
  previewCollectDryRun,
  recordMistake,
  resolveCliEntry,
  resolveEvolverHome,
  runCliJson,
  syncMethodology,
} from "../server/evolver-bridge.ts";

type PaseoApi = PluginHandlerContext["paseo"];

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Mock CLI: answers record-mistake / sync / collect with deterministic JSON. */
const MOCK_CLI_SOURCE = [
  "import { writeFileSync } from 'node:fs';",
  "const args = process.argv.slice(2);",
  "const cmd = args[0];",
  "const flag = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };",
  "if (cmd === 'record-mistake') {",
  "  const summary = flag('--summary');",
  "  if (summary === 'FAIL') { process.stderr.write('Error: mock record failure\\n'); process.exit(1); }",
  "  const output = JSON.stringify({",
  "    id: 'inc-mock-0001', date: '2026-12-02', summary,",
  "    severity: flag('--severity') ?? 'normal',",
  "    sources: [flag('--source') ?? 'manual'],",
  "    sessionId: flag('--session-id') ?? null,",
  "    scope: flag('--scope') ?? 'global',",
  "    project: flag('--project') ?? null,",
  "    evolverHomeEnv: process.env.AGENT_EVOLVER_HOME ?? null,",
  "    signalType: 'MANUAL_RECORD',",
  "  });",
  "  writeFileSync(new URL('./last-recorded-mistake.json', import.meta.url), output);",
  "  process.stdout.write(output + '\\n');",
  "} else if (cmd === 'sync') {",
  "  if (args.includes('--fail')) { process.stderr.write('Error: mock sync failure\\n'); process.exit(1); }",
  "  process.stdout.write(JSON.stringify({",
  "    skipped: false, pulled: false, version: '1.2.0',",
  "    syncedTargets: ['dsh', 'claude'], warnings: ['mock warning'],",
  "    force: args.includes('--force'),",
  "  }) + '\\n');",
  "} else if (cmd === 'collect') {",
  "  process.stdout.write(JSON.stringify({",
  "    sessionsCollected: 4, arcsStitched: 3, incidentsCreated: 2,",
  "    bySource: { dsh: 2, claude: 2 }, dryRun: args.includes('--dry-run'),",
  "  }) + '\\n');",
  "} else {",
  "  process.stderr.write('Error: unknown command ' + cmd + '\\n'); process.exit(1);",
  "}",
].join("\n");

interface Sandbox {
  root: string;
  home: string;
  pack: string;
  cli: string;
}

async function makeSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(path.join(os.tmpdir(), "evolver-plugin-test-"));
  const home = path.join(root, "evolver-home");
  const pack = path.join(home, "pack");
  const privateDir = path.join(home, "private");
  await mkdir(path.join(privateDir, "metrics", "version-evals"), { recursive: true });
  await mkdir(path.join(privateDir, "retros"), { recursive: true });
  await mkdir(path.join(pack, "skills", "methodology-verification"), { recursive: true });

  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      pack: { localRepo: pack, remoteUrl: null, branch: "main", syncTtlHours: 4 },
      targets: { enabled: ["dsh", "claude"], claudeMode: "rules", syncHooks: true },
      schedule: { timezone: "Asia/Shanghai" },
    }),
    "utf8",
  );
  await writeFile(
    path.join(privateDir, "sync-state.json"),
    JSON.stringify({
      lastCheckedAt: "2026-12-02T00:00:00.000Z",
      lastSyncedAt: "2026-12-01T18:00:00.000Z",
      currentVersion: "1.1.0",
      remoteHash: "abc",
      lastRemoteTag: "v1.1.0",
      syncedTargets: ["dsh"],
    }),
    "utf8",
  );
  await writeFile(
    path.join(privateDir, "deployments.jsonl"),
    [
      JSON.stringify({ host: "h", version: "1.1.0", deployedAt: "2026-11-30T00:00:00.000Z", targets: ["dsh"] }),
      "{corrupt-line",
      JSON.stringify({ host: "h", version: "1.2.0", deployedAt: "2026-12-01T18:00:00.000Z", targets: ["dsh", "claude", "shared-agents"] }),
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    path.join(privateDir, "metrics", "version-evals", "2026-12-01.json"),
    JSON.stringify({ date: "2026-12-01", activeVersion: "1.1.0", totalIncidents: 5, rollbackDecision: { shouldRollback: false, tier: "none", reason: "older" } }),
    "utf8",
  );
  await writeFile(
    path.join(privateDir, "metrics", "version-evals", "2026-12-02.json"),
    JSON.stringify({ date: "2026-12-02", activeVersion: "1.2.0", totalIncidents: 7, rollbackDecision: { shouldRollback: false, tier: "none", reason: "stable" } }),
    "utf8",
  );
  // A corrupt newest file must be skipped, not crash the status read.
  await writeFile(path.join(privateDir, "metrics", "version-evals", "2026-12-03.json"), "{corrupt", "utf8");
  for (const date of ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01"]) {
    await writeFile(
      path.join(privateDir, "retros", `${date}.md`),
      `# Retro ${date}\n\n## Analysis Summary\n复盘摘要 ${date}：门禁与自愈。\n\n## Details\n- item\n`,
      "utf8",
    );
  }
  await writeFile(
    path.join(privateDir, "metrics", "harden-suggestions.json"),
    JSON.stringify([
      { id: "h1", title: "hook gate", targetMistakeClass: "stale-proof", mechanism: "hook", description: "d1" },
      { id: "h2", title: "lint gate", targetMistakeClass: "stale-proof", mechanism: "lint", description: "d2" },
    ]),
    "utf8",
  );
  await writeFile(
    path.join(pack, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      packVersion: "1.2.0",
      updatedAt: "2026-12-01T00:00:00.000Z",
      coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
      principles: [
        { id: "P-VERF-01", title: "真实门禁绑定当前内容", domain: "verification", status: "active", introducedIn: "1.0.0", lastTouchedIn: "1.2.0", targetMistakeClass: "stale-proof", playbook: "methodology-verification" },
        { id: "P-DIAG-01", title: "先核实事实再动手", domain: "diagnosis", status: "active", introducedIn: "1.0.0", lastTouchedIn: "1.2.0", targetMistakeClass: "premature-patching", playbook: "methodology-diagnosis" },
      ],
      skills: [
        { name: "methodology-verification", path: "skills/methodology-verification/SKILL.md", description: "真实门禁与自愈止损" },
      ],
      changelogSummary: "mock",
    }),
    "utf8",
  );
  await writeFile(
    path.join(pack, "CORE.md"),
    [
      "# 工程智能体通用方法论宪章 (`CORE.md` v1.2.0)",
      "",
      "## 核心认知原则",
      "",
      "### P-VERF-01 真实门禁绑定当前内容",
      "- **触发**：声明完成前。",
      "- **动作**：运行绑定当前内容的真实门禁。关键词：门禁。",
      "",
      "### P-DIAG-01 先核实事实再动手",
      "- **动作**：先读源码与日志。",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(pack, "skills", "methodology-verification", "SKILL.md"),
    [
      "---",
      "name: methodology-verification",
      "description: 真实门禁、集中修复与自愈止损",
      "---",
      "",
      "# 方法论验证手册",
      "",
      "## 门禁流程",
      "最后一次修改后运行真实门禁；关键词：自愈止损。",
      "",
    ].join("\n"),
    "utf8",
  );

  const cli = path.join(root, "mock-cli.mjs");
  await writeFile(cli, MOCK_CLI_SOURCE, "utf8");
  return { root, home, pack, cli };
}

function hostEntry(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    registrationId: "reg",
    serverId: "srv",
    label: "Host",
    source: { id: "s", key: "k" },
    metadata: {},
    enabled: true,
    status: "online",
    targetDescription: "host",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
    ...overrides,
  };
}

interface FakePaseoOptions {
  hosts?: Array<Record<string, unknown>>;
  listError?: Error;
  clientError?: (serverId: string) => Error | null;
  captureLines?: string[];
  noWorkspaces?: boolean;
  created?: Array<Record<string, unknown>>;
  killed?: string[];
}

/** Minimal fake of the verified SDK chain: hosts.list / hosts.client / workspaces.list / terminals.create. */
function makeFakePaseo(opts: FakePaseoOptions = {}): PaseoApi {
  return {
    hosts: {
      list: async () => {
        if (opts.listError) throw opts.listError;
        return { self: { serverId: "self", label: "本机" }, hosts: opts.hosts ?? [] };
      },
      client: async (serverId: string) => {
        const err = opts.clientError?.(serverId);
        if (err) throw err;
        return {
          workspaces: {
            list: async () => ({
              entries: opts.noWorkspaces ? [] : [{ id: "ws-remote", archivingAt: null }],
              requestId: "r",
              pageInfo: { hasMore: false },
            }),
          },
          terminals: {
            create: async (createOpts: Record<string, unknown>) => {
              opts.created?.push(createOpts);
              return {
                id: "term-1",
                capture: async () => ({
                  terminalId: "term-1",
                  lines: opts.captureLines ?? [
                    JSON.stringify({ skipped: false, pulled: false, version: "1.2.0", syncedTargets: ["dsh"] }),
                  ],
                  totalLines: 1,
                  requestId: "r",
                }),
                kill: async () => {
                  opts.killed?.push("term-1");
                },
              };
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;
}

function makeToolContext(paseo: PaseoApi, agentId = "agent-1", cwd = os.tmpdir()): AgentToolContext {
  return {
    agent: {
      id: agentId,
      workspaceId: null,
      parentAgentId: null,
      provider: "dsh",
      cwd,
      title: null,
      background: false,
      metadata: {},
    },
    paseo,
    signal: new AbortController().signal,
  } as unknown as AgentToolContext;
}

test("resolveEvolverHome: override beats env beats default", async () => {
  const previous = process.env.AGENT_EVOLVER_HOME;
  try {
    process.env.AGENT_EVOLVER_HOME = "/tmp/env-home";
    assert.equal(resolveEvolverHome("  /tmp/override  "), "/tmp/override");
    assert.equal(resolveEvolverHome(""), "/tmp/env-home");
    assert.equal(resolveEvolverHome(undefined), "/tmp/env-home");
    delete process.env.AGENT_EVOLVER_HOME;
    assert.equal(resolveEvolverHome(), path.join(os.homedir(), ".agent-evolver"));
  } finally {
    if (previous === undefined) delete process.env.AGENT_EVOLVER_HOME;
    else process.env.AGENT_EVOLVER_HOME = previous;
  }
});

test("resolveCliEntry: explicit override, bundled dist/cli.js, PATH probe, and clear not-found error", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "evolver-cli-test-"));
  const previousPath = process.env.PATH;
  try {
    const mockCli = path.join(root, "mock-cli.mjs");
    await writeFile(mockCli, MOCK_CLI_SOURCE, "utf8");

    // 1. Explicit override wins.
    const explicit = resolveCliEntry(mockCli);
    assert.equal(explicit.ok, true);
    if (explicit.ok) {
      assert.equal(explicit.entry, mockCli);
      assert.equal(explicit.kind, "js");
    }

    // 2. Bundled path: the real repo ships ../dist/cli.js beside the plugin.
    const bundled = resolveCliEntry();
    assert.equal(bundled.ok, true);
    if (bundled.ok) {
      assert.ok(bundled.entry.endsWith(path.join("dist", "cli.js")));
      assert.equal(bundled.kind, "js");
    }

    // 3. PATH probe when no bundled candidate exists (empty module dirs).
    const emptyDirs = path.join(root, "empty-module-dirs");
    const binDir = path.join(root, "bin");
    await mkdir(emptyDirs, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const binEntry = path.join(binDir, "agent-evolver");
    await writeFile(binEntry, "#!/bin/sh\necho '{}'\n", "utf8");
    await chmod(binEntry, 0o755);
    process.env.PATH = binDir;
    const fromPath = resolveCliEntry(undefined, { moduleDirs: [emptyDirs] });
    assert.equal(fromPath.ok, true);
    if (fromPath.ok) {
      assert.equal(fromPath.entry, binEntry);
      assert.equal(fromPath.kind, "bin");
    }

    // 4. Nothing found: clear error, no throw.
    const emptyBin = path.join(root, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    process.env.PATH = emptyBin;
    const missing = resolveCliEntry(undefined, { moduleDirs: [emptyDirs] });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.error, /未找到 agent-evolver CLI/);

    // A non-existent explicit override falls through to the bundled candidate.
    const fallthrough = resolveCliEntry(path.join(root, "does-not-exist.mjs"));
    assert.equal(fallthrough.ok, true);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("getEvolverStatus parses a full sandbox home and tolerates corrupt files", async () => {
  const sandbox = await makeSandbox();
  try {
    const status = await getEvolverStatus({ cliPath: sandbox.cli, evolverHome: sandbox.home });
    assert.equal(status.ok, true);
    assert.equal(status.installed, true);
    assert.equal(status.cliPath, sandbox.cli);
    assert.equal(status.evolverHome, sandbox.home);
    // Manifest version wins over the older sync-state version.
    assert.equal(status.packVersion, "1.2.0");
    assert.equal(status.lastSyncedAt, "2026-12-01T18:00:00.000Z");
    assert.equal(status.lastCheckedAt, "2026-12-02T00:00:00.000Z");
    // Latest valid deployment line (corrupt middle line skipped).
    assert.deepEqual(status.deployedTargets, ["dsh", "claude", "shared-agents"]);
    assert.equal(status.principleCount, 2);
    assert.equal(status.skillCount, 1);
    // Newest valid scorecard; the corrupt 2026-12-03 file is skipped.
    assert.ok(status.latestScorecard);
    assert.equal(status.latestScorecard.date, "2026-12-02");
    assert.equal(status.latestScorecard.activeVersion, "1.2.0");
    assert.equal(status.latestScorecard.totalIncidents, 7);
    assert.equal(status.latestScorecard.rollbackDecision.shouldRollback, false);
    assert.equal(status.latestScorecard.rollbackDecision.tier, "none");
    // Exactly the 3 most recent retros, newest first.
    assert.deepEqual(status.recentRetros.map((retro) => retro.date), ["2026-12-01", "2026-11-30", "2026-11-29"]);
    assert.match(status.recentRetros[0]!.summary, /复盘摘要 2026-12-01/);
    assert.equal(status.hardenSuggestionsCount, 2);
    assert.equal(status.error, null);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

async function setProjectsConfig(sandbox: Sandbox, defaultScope: unknown, registered: unknown[]): Promise<void> {
  const file = path.join(sandbox.home, "config.json");
  const config = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  await writeFile(file, JSON.stringify({ ...config, projects: { defaultScope, registered } }), "utf8");
}

const projectSkill = "project-verification";

async function makeProjectPack(sandbox: Sandbox): Promise<{ root: string; nested: string }> {
  const root = path.join(sandbox.root, "Project With Spaces");
  const nested = path.join(root, "src", "feature");
  const projectSkills = path.join(root, ".agents", "skills");
  await mkdir(nested, { recursive: true });
  await mkdir(path.join(root, ".evolver"), { recursive: true });
  await mkdir(path.join(projectSkills, projectSkill), { recursive: true });
  await writeFile(
    path.join(root, ".evolver", "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      projectId: "project-with-spaces-1234abcd",
      projectName: "项目包",
      packVersion: "0.2.0",
      budget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
      principles: [
        { id: "PP-VERF-01", title: "项目交付门禁", playbook: projectSkill, targetMistakeClass: "project-stale-proof" },
        { id: "PP-VERF-02", title: "复用全局手册", playbook: "methodology-verification" },
      ],
      skills: [{ name: projectSkill, path: ".agents/skills/project-verification/SKILL.md", description: "项目交付核验" }],
    }),
    "utf8",
  );
  await writeFile(
    path.join(root, "AGENTS.md"),
    [
      "### PP-OUT-01 非托管规则",
      "这条门禁不能被检索。",
      "<!-- AGENT-METHODOLOGY:BEGIN version=1.2.0 -->",
      "### PP-OUT-02 其他托管块",
      "这条门禁也不能被检索。",
      "<!-- AGENT-METHODOLOGY:END -->",
      "<!-- AGENT-METHODOLOGY-PROJECT:BEGIN version=0.2.0 -->",
      "## 项目原则",
      "### PP-VERF-01 项目交付门禁",
      "- **动作**：核对项目门禁与当前工作树。",
      "### PP-VERF-02 复用全局手册",
      "- **动作**：沿用通用复核手册。",
      "<!-- AGENT-METHODOLOGY-PROJECT:END -->",
      "### PP-OUT-03 后续非托管规则",
      "不得出现在项目原则摘录中。",
    ].join("\r\n"),
    "utf8",
  );
  await writeFile(path.join(projectSkills, projectSkill, "SKILL.md"), "# 项目验证手册\n检查项目门禁与发布凭据。\n", "utf8");
  return { root, nested };
}

test("getEvolverStatus summarizes registered projects and tolerates missing or corrupt project data", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
  const defaults = await getEvolverStatus(opts);
  assert.deepEqual([defaults.defaultScope, defaults.projectsCount, defaults.projects], ["global", 0, []]);

  const project = await makeProjectPack(sandbox);
  const id = "project-with-spaces-1234abcd";
  const missingRoot = path.join(sandbox.root, "missing");
  const corruptRoot = path.join(sandbox.root, "corrupt");
  await mkdir(path.join(corruptRoot, ".evolver"), { recursive: true });
  await writeFile(path.join(corruptRoot, ".evolver", "manifest.json"), "{corrupt", "utf8");
  const reviews = path.join(sandbox.home, "private", "projects", id, "reviews");
  await mkdir(path.join(reviews, "not-a-file.json"), { recursive: true });
  for (const file of ["pending-1.json", "pending-2.json", "notes.md"]) {
    await writeFile(path.join(reviews, file), "{}", "utf8");
  }
  const registered = [
    { id, name: "已初始化", rootPath: project.root, enabled: true, publishMode: "auto" },
    null,
    { id: "invalid", name: "缺路径" },
    { id: "missing", name: "目录缺失", rootPath: missingRoot, enabled: false, publishMode: "review" },
    { id: "corrupt", name: "清单损坏", rootPath: corruptRoot, publishMode: "invalid" },
  ];
  await setProjectsConfig(sandbox, "project", registered);
  const status = evolverStatusRpc.output.parse(await getEvolverStatus(opts));
  assert.equal(status.ok, true);
  assert.equal(status.packVersion, "1.2.0");
  assert.equal(status.defaultScope, "project");
  assert.equal(status.projectsCount, 3);
  assert.deepEqual(status.projects, [
    { id, name: "已初始化", rootPath: project.root, enabled: true, publishMode: "auto", packVersion: "0.2.0", principleCount: 2, pendingReviewsCount: 2 },
    { id: "missing", name: "目录缺失", rootPath: missingRoot, enabled: false, publishMode: "review", packVersion: null, principleCount: 0, pendingReviewsCount: 0 },
    { id: "corrupt", name: "清单损坏", rootPath: corruptRoot, enabled: true, publishMode: "review", packVersion: null, principleCount: 0, pendingReviewsCount: 0 },
  ]);

  await setProjectsConfig(sandbox, "all", registered);
  assert.equal((await getEvolverStatus(opts)).defaultScope, "all");
  await setProjectsConfig(sandbox, "bogus", registered);
  assert.equal((await getEvolverStatus(opts)).defaultScope, "global");
});

test("recordMistake and the record tool forward scope and project paths, with cwd as the project default", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
  const projectDir = path.join(sandbox.root, "Explicit Project");
  const cwd = path.join(sandbox.root, "Current Workspace");
  await mkdir(projectDir);
  await mkdir(cwd);
  const recordedArgs = async () => {
    const data = JSON.parse(await readFile(path.join(sandbox.root, "last-recorded-mistake.json"), "utf8"));
    return { scope: data.scope, project: data.project, sessionId: data.sessionId };
  };

  const direct = await recordMistake({
    summary: "项目失误", severity: "high", source: "paseo", scope: "project", projectDir: "  " + projectDir + "  ",
  }, opts);
  assert.equal(direct.ok, true);
  assert.match(direct.message, /项目域/);
  assert.deepEqual(await recordedArgs(), { scope: "project", project: projectDir, sessionId: null });

  const [tool] = createEvolverTools(opts);
  const context = makeToolContext(makeFakePaseo(), "project-agent", cwd);
  assert.equal(tool!.input.safeParse({ summary: "s", scope: "all" }).success, false);
  assert.equal((await tool!.execute({ summary: "项目工作目录", scope: "project" }, context)).isError, undefined);
  assert.deepEqual(await recordedArgs(), { scope: "project", project: cwd, sessionId: "project-agent" });
  assert.equal((await tool!.execute({ summary: "显式项目目录", scope: "project", projectDir }, context)).isError, undefined);
  assert.deepEqual(await recordedArgs(), { scope: "project", project: projectDir, sessionId: "project-agent" });
  assert.equal((await tool!.execute({ summary: "全局记录", scope: "global" }, context)).isError, undefined);
  assert.deepEqual(await recordedArgs(), { scope: "global", project: null, sessionId: "project-agent" });
});

test("lookupMethodology resolves the most specific registered root and tags project and global results", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const project = await makeProjectPack(sandbox);
  await setProjectsConfig(sandbox, "global", [
    { id: "parent-1234abcd", name: "上层项目", rootPath: sandbox.root },
    { id: "project-with-spaces-1234abcd", name: "项目包", rootPath: project.root },
  ]);
  const nested = process.platform === "win32"
    ? project.nested.toUpperCase().replaceAll("\\", "/")
    : project.nested.replaceAll("/", "\\");
  const opts = { evolverHome: sandbox.home, projectDir: "  " + nested + "  " };
  const keyword = evolverLookupResultSchema.parse(await lookupMethodology("门禁", opts));
  assert.equal(keyword.ok, true);
  assert.deepEqual(keyword.matches.map(({ id, kind, scope }) => [id, kind, scope]), [
    ["methodology-verification", "skill", "global"],
    ["P-VERF-01", "principle", "global"],
    ["PP-VERF-01", "principle", "project"],
    [projectSkill, "skill", "project"],
  ]);

  const projectId = await lookupMethodology("pp-verf-01", { ...opts, scope: "project" });
  assert.deepEqual(projectId.matches.map(({ id, path, scope }) => [id, path, scope]), [
    ["PP-VERF-01", "AGENTS.md", "project"],
    [projectSkill, ".agents/skills/project-verification/SKILL.md", "project"],
  ]);
  assert.match(projectId.matches[0]!.excerpt, /当前工作树/);
  assert.match(projectId.matches[1]!.excerpt, /项目门禁/);
  const sharedPlaybook = await lookupMethodology("PP-VERF-02", { ...opts, scope: "project" });
  assert.deepEqual(sharedPlaybook.matches.map(({ id, scope }) => [id, scope]), [
    ["PP-VERF-02", "project"],
    ["methodology-verification", "global"],
  ]);
  assert.doesNotMatch(sharedPlaybook.matches[0]!.excerpt, /非托管规则/);
  assert.deepEqual((await lookupMethodology("PP-OUT-01", opts)).matches, []);
  assert.deepEqual((await lookupMethodology("PP-VERF-01", { ...opts, scope: "global" })).matches, []);
  assert.deepEqual((await lookupMethodology("P-VERF-01", { ...opts, scope: "project" })).matches, []);
});

test("lookupMethodology handles missing packs and does not confuse sibling paths with registered descendants", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const project = await makeProjectPack(sandbox);
  await setProjectsConfig(sandbox, "project", [
    { id: "registered-1234abcd", name: "已注册", rootPath: project.root },
  ]);
  const opts = { evolverHome: sandbox.home, scope: "project" as const };
  const sibling = project.root + "-sibling";
  await mkdir(sibling);
  assert.deepEqual(await lookupMethodology("PP-VERF-01", { ...opts, projectDir: sibling }), {
    ok: true, query: "PP-VERF-01", matches: [], error: null,
  });
  assert.match((await lookupMethodology("门禁", opts)).error ?? "", /需要提供项目目录/);

  const noGlobal = { evolverHome: path.join(sandbox.root, "missing-home") };
  const projectOnly = await lookupMethodology(projectSkill, { ...noGlobal, projectDir: project.root });
  assert.equal(projectOnly.ok, true);
  assert.deepEqual(projectOnly.matches.map(({ id, scope }) => [id, scope]), [[projectSkill, "project"]]);
  const missing = await lookupMethodology(" 门禁 ", noGlobal);
  assert.deepEqual(missing, {
    ok: false, query: "门禁", matches: [],
    error: "方法论包目录不存在：" + path.join(noGlobal.evolverHome, "pack") + "（请先执行 agent-evolver subscribe / sync）",
  });
});

test("the lookup tool uses the current agent cwd, honors scope, and accepts an explicit project override", async (t) => {
  const sandbox = await makeSandbox();
  t.after(() => rm(sandbox.root, { recursive: true, force: true }));
  const project = await makeProjectPack(sandbox);
  await setProjectsConfig(sandbox, "global", [
    { id: "registered-1234abcd", name: "已注册", rootPath: project.root },
  ]);
  const lookup = createEvolverTools({ evolverHome: sandbox.home })[1]!;
  const context = makeToolContext(makeFakePaseo(), "lookup-agent", project.nested);
  assert.equal(lookup.input.safeParse({ query: "门禁", scope: "invalid" }).success, false);

  const both = await lookup.execute({ query: "门禁" }, context);
  assert.equal(both.isError, undefined);
  const matches = evolverLookupResultSchema.parse(both.structuredContent).matches;
  assert.ok(matches.some((match) => match.id === "P-VERF-01" && match.scope === "global"));
  assert.ok(matches.some((match) => match.id === "PP-VERF-01" && match.scope === "project"));
  assert.ok(matches.some((match) => match.id === projectSkill && match.scope === "project"));

  const global = await lookup.execute({ query: "门禁", scope: "global" }, context);
  const globalMatches = evolverLookupResultSchema.parse(global.structuredContent).matches;
  assert.ok(globalMatches.length > 0 && globalMatches.every((match) => match.scope === "global"));
  const overrideContext = makeToolContext(makeFakePaseo(), "lookup-agent", sandbox.root);
  const override = await lookup.execute({ query: "PP-VERF-01", scope: "project", projectDir: project.root }, overrideContext);
  assert.deepEqual(
    evolverLookupResultSchema.parse(override.structuredContent).matches.map(({ id, scope }) => [id, scope]),
    [["PP-VERF-01", "project"], [projectSkill, "project"]],
  );
});

test("getEvolverStatus degrades gracefully on missing and corrupt data", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "evolver-empty-test-"));
  try {
    const emptyHome = path.join(root, "missing-home");
    const status = await getEvolverStatus({ cliPath: path.join(root, "no-cli.mjs"), evolverHome: emptyHome });
    assert.equal(status.ok, true);
    assert.equal(status.installed, false);
    assert.equal(status.packVersion, null);
    assert.equal(status.latestScorecard, null);
    assert.deepEqual(status.recentRetros, []);
    assert.deepEqual(status.deployedTargets, []);
    assert.equal(status.principleCount, 0);
    assert.equal(status.hardenSuggestionsCount, 0);

    const corruptHome = path.join(root, "corrupt-home");
    await mkdir(corruptHome, { recursive: true });
    await writeFile(path.join(corruptHome, "config.json"), "{corrupt", "utf8");
    const mockCli = path.join(root, "mock-cli.mjs");
    await writeFile(mockCli, MOCK_CLI_SOURCE, "utf8");
    const corrupt = await getEvolverStatus({ cliPath: mockCli, evolverHome: corruptHome });
    assert.equal(corrupt.ok, true);
    assert.match(corrupt.error ?? "", /损坏/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lookupMethodology: principle ID, keyword, skill name, and no-result boundary", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { evolverHome: sandbox.home };

    const byId = await lookupMethodology("P-VERF-01", opts);
    assert.equal(byId.ok, true);
    const principle = byId.matches.find((match) => match.kind === "principle" && match.id === "P-VERF-01");
    assert.ok(principle);
    assert.match(principle.excerpt, /门禁/);
    assert.equal(principle.path, "CORE.md");
    // The principle's playbook skill rides along.
    assert.ok(byId.matches.some((match) => match.kind === "skill" && match.id === "methodology-verification"));

    const byKeyword = await lookupMethodology("自愈止损", opts);
    assert.equal(byKeyword.ok, true);
    assert.ok(byKeyword.matches.some((match) => match.kind === "skill" && match.id === "methodology-verification"));

    const byCoreKeyword = await lookupMethodology("门禁", opts);
    assert.ok(byCoreKeyword.matches.some((match) => match.kind === "principle" && match.id === "P-VERF-01"));

    const bySkillName = await lookupMethodology("methodology-verification", opts);
    assert.ok(bySkillName.matches.some((match) => match.kind === "skill" && match.id === "methodology-verification"));

    const noResult = await lookupMethodology("不存在的关键词-xyz", opts);
    assert.equal(noResult.ok, true);
    assert.deepEqual(noResult.matches, []);
    assert.equal(noResult.error, null);

    const emptyQuery = await lookupMethodology("   ", opts);
    assert.equal(emptyQuery.ok, false);

    const missingPack = await lookupMethodology("P-VERF-01", { evolverHome: path.join(sandbox.root, "no-home") });
    assert.equal(missingPack.ok, false);
    assert.match(missingPack.error ?? "", /方法论包目录不存在/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("shouldInjectEvolverTools filters background, non-interactive and subagent sessions", () => {
  const top = { background: false, purpose: "interactive", labels: {} };
  assert.equal(shouldInjectEvolverTools(top), true);
  assert.equal(shouldInjectEvolverTools({ ...top, labels: undefined }), true);
  assert.equal(shouldInjectEvolverTools({ ...top, labels: { "paseo.parent-agent-id": "  " } }), true);
  assert.equal(shouldInjectEvolverTools({ ...top, background: true }), false);
  assert.equal(shouldInjectEvolverTools({ ...top, purpose: "history" }), false);
  assert.equal(shouldInjectEvolverTools({ ...top, labels: { "paseo.parent-agent-id": "agent-parent" } }), false);
});

test("EVOLVER_TOOLS_HINT is exactly three guidance lines without CORE.md content", () => {
  const lines = EVOLVER_TOOLS_HINT.split("\n");
  assert.equal(lines.length, 3);
  assert.match(EVOLVER_TOOLS_HINT, /evolver_record_mistake/);
  assert.match(EVOLVER_TOOLS_HINT, /evolver_methodology_lookup/);
  assert.match(EVOLVER_TOOLS_HINT, /evolver_sync_methodology/);
  assert.ok(!EVOLVER_TOOLS_HINT.includes("### P-"));
  assert.ok(EVOLVER_TOOLS_HINT.length < 600);
});

test("runCliJson parses mock CLI JSON, propagates AGENT_EVOLVER_HOME, and rejects on failure", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
    const collected = await runCliJson<{ dryRun: boolean; bySource: Record<string, number> }>(["collect", "--dry-run"], opts);
    assert.equal(collected.dryRun, true);
    assert.deepEqual(collected.bySource, { dsh: 2, claude: 2 });

    const recorded = await runCliJson<{ evolverHomeEnv: string | null; sessionId: string | null }>(
      ["record-mistake", "--summary", "s", "--session-id", "sess-9"],
      opts,
    );
    assert.equal(recorded.evolverHomeEnv, sandbox.home);
    assert.equal(recorded.sessionId, "sess-9");

    await assert.rejects(
      () => runCliJson(["sync", "--fail"], opts),
      /mock sync failure/,
    );
    await assert.rejects(
      () => runCliJson(["unknown-command"], opts),
      /unknown command/,
    );
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("recordMistake wraps the CLI into a structured result", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
    const ok = await recordMistake(
      { summary: "测试失误", severity: "high", source: "paseo", principle: "P-VERF-01", sessionId: "s-1", context: "ctx" },
      opts,
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.incidentId, "inc-mock-0001");
    assert.equal(ok.date, "2026-12-02");
    assert.equal(ok.error, null);
    assert.match(ok.message, /进化证据池/);

    const failed = await recordMistake({ summary: "FAIL", severity: "normal", source: "paseo" }, opts);
    assert.equal(failed.ok, false);
    assert.equal(failed.incidentId, null);
    assert.match(failed.error ?? "", /mock record failure/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("previewCollectDryRun maps collect --dry-run statistics", async () => {
  const sandbox = await makeSandbox();
  try {
    const result = await previewCollectDryRun({ cliPath: sandbox.cli, evolverHome: sandbox.home });
    assert.equal(result.ok, true);
    assert.equal(result.sessionsCollected, 4);
    assert.equal(result.arcsStitched, 3);
    assert.equal(result.incidentsCreated, 2);
    assert.deepEqual(result.bySource, { dsh: 2, claude: 2 });
    assert.equal(result.error, null);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("syncMethodology runs local sync and reports skipped/force semantics", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home };
    const plain = await syncMethodology(opts);
    assert.equal(plain.ok, true);
    assert.equal(plain.skipped, false);
    assert.equal(plain.version, "1.2.0");
    assert.deepEqual(plain.syncedTargets, ["dsh", "claude"]);
    assert.deepEqual(plain.warnings, ["mock warning"]);
    assert.equal(plain.hostReport, null);
    assert.equal(plain.error, null);

    const forced = await runCliJson<{ force: boolean }>(["sync", "--force"], opts);
    assert.equal(forced.force, true);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("syncMethodology pushes only to online hosts and never fails on offline hosts", async () => {
  const sandbox = await makeSandbox();
  const created: Array<Record<string, unknown>> = [];
  const killed: string[] = [];
  try {
    const paseo = makeFakePaseo({
      hosts: [
        hostEntry({ registrationId: "r1", serverId: "srv-online", label: "在线主机", status: "online" }),
        hostEntry({ registrationId: "r2", serverId: null, label: "离线主机", status: "offline" }),
        hostEntry({ registrationId: "r3", serverId: "srv-disabled", label: "禁用主机", status: "disabled", enabled: false }),
      ],
      created,
      killed,
    });
    const result = await syncMethodology(
      { cliPath: sandbox.cli, evolverHome: sandbox.home, force: true, pushHosts: true, pollIntervalMs: 5 },
      paseo,
    );
    assert.equal(result.ok, true);
    assert.ok(result.hostReport);
    assert.equal(result.hostReport.supported, true);
    assert.equal(result.hostReport.onlineCount, 1);
    assert.equal(result.hostReport.offlineCount, 2);
    const online = result.hostReport.hosts.find((host) => host.label === "在线主机");
    const offline = result.hostReport.hosts.find((host) => host.label === "离线主机");
    assert.ok(online);
    assert.ok(offline);
    assert.equal(online.dispatched, true);
    assert.equal(online.ok, true);
    assert.match(online.detail ?? "", /远端同步完成/);
    assert.equal(offline.dispatched, false);
    assert.equal(offline.ok, null);
    assert.match(offline.detail ?? "", /offline/);
    // The remote terminal ran the forced sync and was cleaned up afterwards.
    assert.equal(created.length, 1);
    assert.equal(created[0]!.command, "agent-evolver");
    assert.deepEqual(created[0]!.args, ["sync", "--force"]);
    assert.equal(created[0]!.workspaceId, "ws-remote");
    assert.deepEqual(killed, ["term-1"]);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("syncMethodology reports unsupported SDK, list errors, and isolates per-host failures", async () => {
  const sandbox = await makeSandbox();
  try {
    const opts = { cliPath: sandbox.cli, evolverHome: sandbox.home, pushHosts: true, pollIntervalMs: 5 };

    // SDK without any hosts API: honest unsupported report, local sync stays ok.
    const unsupported = await syncMethodology(opts, {} as unknown as PaseoApi);
    assert.equal(unsupported.ok, true);
    assert.ok(unsupported.hostReport);
    assert.equal(unsupported.hostReport.supported, false);
    assert.match(unsupported.hostReport.note ?? "", /hosts\.list/);

    // hosts.list rejects: reported, not thrown.
    const listBroken = await syncMethodology(opts, makeFakePaseo({ listError: new Error("directory unavailable") }));
    assert.equal(listBroken.ok, true);
    assert.match(listBroken.hostReport?.note ?? "", /directory unavailable/);

    // One online host fails at hosts.client, another succeeds: no interruption.
    const mixed = await syncMethodology(
      opts,
      makeFakePaseo({
        hosts: [
          hostEntry({ registrationId: "bad", serverId: "srv-bad", label: "坏主机", status: "online" }),
          hostEntry({ registrationId: "good", serverId: "srv-good", label: "好主机", status: "online" }),
        ],
        clientError: (serverId) => (serverId === "srv-bad" ? new Error("route closed") : null),
      }),
    );
    assert.equal(mixed.ok, true);
    assert.ok(mixed.hostReport);
    assert.equal(mixed.hostReport.onlineCount, 2);
    const bad = mixed.hostReport.hosts.find((host) => host.label === "坏主机");
    const good = mixed.hostReport.hosts.find((host) => host.label === "好主机");
    assert.equal(bad?.ok, false);
    assert.match(bad?.detail ?? "", /route closed/);
    assert.equal(good?.ok, true);

    // Online host without any workspace: honest no-dispatch report.
    const noWorkspace = await syncMethodology(
      opts,
      makeFakePaseo({ hosts: [hostEntry({ serverId: "srv-empty", label: "空主机" })], noWorkspaces: true }),
    );
    const emptyHost = noWorkspace.hostReport?.hosts[0];
    assert.equal(emptyHost?.dispatched, false);
    assert.match(emptyHost?.detail ?? "", /没有可用工作区/);

    // Remote CLI missing on the host: error text captured from the terminal.
    const remoteMissing = await syncMethodology(
      opts,
      makeFakePaseo({
        hosts: [hostEntry({ serverId: "srv-nocli", label: "无CLI主机" })],
        captureLines: ["sh: agent-evolver: command not found"],
      }),
    );
    const noCliHost = remoteMissing.hostReport?.hosts[0];
    assert.equal(noCliHost?.dispatched, true);
    assert.equal(noCliHost?.ok, false);
    assert.match(noCliHost?.detail ?? "", /command not found/);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test("createEvolverTools executes callbacks and returns structured errors", async () => {
  const sandbox = await makeSandbox();
  try {
    const paseo = makeFakePaseo({ hosts: [hostEntry({ serverId: "srv-1", label: "主机A" })] });
    const tools = createEvolverTools({
      cliPath: sandbox.cli,
      evolverHome: sandbox.home,
      pushOnlineHosts: true,
      pollIntervalMs: 5,
    });
    assert.deepEqual(tools.map((tool) => tool.name), [
      "evolver_record_mistake",
      "evolver_methodology_lookup",
      "evolver_sync_methodology",
    ]);
    const [recordTool, lookupTool, syncTool] = tools;
    const context = makeToolContext(paseo);

    // Input validation.
    assert.equal(recordTool!.input.safeParse({ summary: "" }).success, false);
    assert.equal(recordTool!.input.safeParse({ summary: "ok", severity: "bogus" }).success, false);
    assert.equal(recordTool!.input.safeParse({ summary: "ok" }).success, true);
    assert.equal(lookupTool!.input.safeParse({ query: "" }).success, false);
    assert.equal(syncTool!.input.safeParse({ force: true }).success, true);

    // record: success, sessionId defaults to the current agent.
    const recorded = (await recordTool!.execute({ summary: "工具失误" }, context)) as {
      isError?: boolean;
      structuredContent: { ok: boolean; incidentId: string | null };
    };
    assert.equal(recorded.isError, undefined);
    assert.equal(recorded.structuredContent.ok, true);
    assert.equal(recorded.structuredContent.incidentId, "inc-mock-0001");

    // record: CLI failure surfaces as a structured error result.
    const failed = (await recordTool!.execute({ summary: "FAIL" }, context)) as {
      isError?: boolean;
      structuredContent: { ok: boolean; error: string | null };
    };
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent.ok, false);
    assert.match(failed.structuredContent.error ?? "", /mock record failure/);

    // lookup: structured matches.
    const looked = (await lookupTool!.execute({ query: "P-VERF-01" }, context)) as {
      structuredContent: { ok: boolean; matches: Array<{ id: string }> };
    };
    assert.equal(looked.structuredContent.ok, true);
    assert.ok(looked.structuredContent.matches.some((match) => match.id === "P-VERF-01"));

    // lookup: missing pack is a structured error, not a throw.
    const brokenLookupTools = createEvolverTools({ evolverHome: path.join(sandbox.root, "absent") });
    const brokenLookup = (await brokenLookupTools[1]!.execute({ query: "门禁" }, context)) as {
      isError?: boolean;
      structuredContent: { ok: boolean };
    };
    assert.equal(brokenLookup.isError, true);
    assert.equal(brokenLookup.structuredContent.ok, false);

    // sync: pushHosts defaults to the plugin setting and reaches the fake host.
    const synced = (await syncTool!.execute({}, context)) as {
      structuredContent: { ok: boolean; hostReport: { onlineCount: number } | null };
    };
    assert.equal(synced.structuredContent.ok, true);
    assert.equal(synced.structuredContent.hostReport?.onlineCount, 1);

    // sync: explicit pushHosts false overrides the setting.
    const localOnly = (await syncTool!.execute({ pushHosts: false }, context)) as {
      structuredContent: { hostReport: unknown };
    };
    assert.equal(localOnly.structuredContent.hostReport, null);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});
