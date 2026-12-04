/**
 * Wave 2 edge coverage: scheduler backends (launchd / windows-task / systemd /
 * cron), scheduler health checks, Claude/Antigravity hook merge & refusal
 * semantics, syncer offline/idempotent/mode-switch behavior, collector
 * --ignore-watermarks, and env-sandboxed dist/cli.js subprocess contracts.
 *
 * Safety rules honored throughout:
 * - every test runs in a fresh os.tmpdir() sandbox (resolvePaths with explicit
 *   homeDir/evolverHome); the real $HOME is never touched;
 * - every scheduler call injects mock executors (systemctl/crontab/launchctl/
 *   schtasks); any executor a fallback chain could reach is injected too, and
 *   unused ones get throwing mocks so a real binary can never run;
 * - git init/commit/tag only inside fresh sandbox repos, via gitIdentityArgs
 *   per-command overrides (no git config is ever written);
 * - pack fixtures are minimal, lint-legal, and leak-free.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectSessionsAndIncidents } from "../dist/collect/collector.js";
import { createDefaultConfig } from "../dist/config.js";
import type { EvolverPaths } from "../dist/paths.js";
import { resolvePaths } from "../dist/paths.js";
import { installAntigravityHooks, installClaudeHook, removeClaudeHook } from "../dist/sync/hooks.js";
import type { SchedulerHealthOptions } from "../dist/sync/scheduler.js";
import { checkSchedulerHealth, installScheduler, uninstallScheduler } from "../dist/sync/scheduler.js";
import { subscribePack, syncNow } from "../dist/sync/syncer.js";
import type { EvolverConfig, TargetName } from "../dist/types.js";
import { ensureDir } from "../dist/utils/fs.js";
import { gitCommitAll, gitInit, gitTag } from "../dist/utils/git.js";

const CLI_PATH = path.resolve(import.meta.dirname, "../dist/cli.js");
/** Fake CLI entry used for scheduler generation assertions (never executed). */
const FAKE_CLI = "/fake/agent-evolver/cli.js";

const UNIT_NAMES = ["agent-evolver-sync", "agent-evolver-daily", "agent-evolver-weekly"];
const LAUNCHD_LABELS = [
  "com.agent-evolver.sync",
  "com.agent-evolver.evolve-daily",
  "com.agent-evolver.evolve-weekly",
];
const WINDOWS_TASK_NAMES = ["\\AgentEvolver\\Sync", "\\AgentEvolver\\EvolveDaily", "\\AgentEvolver\\EvolveWeekly"];

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface Sandbox {
  tmp: string;
  paths: EvolverPaths;
}

function makeSandbox(): Sandbox {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-sched-edge-"));
  const paths = resolvePaths({ homeDir: tmp, evolverHome: path.join(tmp, ".agent-evolver") });
  return { tmp, paths };
}

function cleanupSandbox(sb: Sandbox): void {
  fs.rmSync(sb.tmp, { recursive: true, force: true });
}

function makeConfig(paths: EvolverPaths, targets: TargetName[]): EvolverConfig {
  // detectRunner:false avoids `which` probe subprocesses entirely.
  const config = createDefaultConfig(paths, { detectRunner: false });
  config.targets.enabled = targets;
  config.sources.enabled = ["claude"];
  return config;
}

/** Throwing mock: any code path reaching a real executor fails the test loudly. */
function forbidden(label: string): () => never {
  return () => {
    throw new Error(`forbidden executor invoked: ${label}`);
  };
}

function execRecorder(): { calls: string[][]; exec: (args: string[]) => string } {
  const calls: string[][] = [];
  return {
    calls,
    exec: (args: string[]): string => {
      calls.push([...args]);
      return "";
    },
  };
}

const FIXTURE_CORE = `# 工程方法章程 (\`CORE.md\` v1.0.0)

## 核心认知原则

### P-DIAG-01 先诊断后动手

- **触发**：收到缺陷报告或失败现象时。
- **动作**：先复现并定位根因，再实施最小修复。
- **反模式**：未验证就批量改动代码。
- **自检**：能否说清根因与修复的对应关系？
`;

const FIXTURE_MANIFEST = {
  schemaVersion: 1,
  packVersion: "1.0.0",
  updatedAt: "2026-01-01T00:00:00.000Z",
  coreBudget: { maxChineseChars: 2200, maxPrinciples: 15, maxBytes: 12000 },
  principles: [
    {
      id: "P-DIAG-01",
      title: "先诊断后动手",
      domain: "diagnosis",
      status: "active",
      introducedIn: "1.0.0",
      lastTouchedIn: "1.0.0",
      targetMistakeClass: "UNVERIFIED_COMPLETION",
      playbook: "methodology-diagnosis",
    },
  ],
  skills: [
    {
      name: "methodology-diagnosis",
      path: "skills/methodology-diagnosis/SKILL.md",
      description: "Root-cause diagnosis playbook with reproducible checks.",
    },
  ],
  changelogSummary: "Seed fixture pack v1.0.0",
};

/** Minimal lint-legal, leak-free pack fixture (no real pack dependency). */
function writePackFixture(dir: string): void {
  fs.mkdirSync(path.join(dir, "skills", "methodology-diagnosis"), { recursive: true });
  fs.writeFileSync(path.join(dir, "CORE.md"), FIXTURE_CORE);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(FIXTURE_MANIFEST, null, 2) + "\n");
  fs.writeFileSync(
    path.join(dir, "CHANGELOG.md"),
    "# Changelog\n\n## [1.0.0] - 2026-01-01\n\n### Added\n- Seed fixture charter and diagnosis playbook.\n"
  );
  fs.writeFileSync(
    path.join(dir, "skills", "methodology-diagnosis", "SKILL.md"),
    "---\nname: methodology-diagnosis\ndescription: Root-cause diagnosis playbook with reproducible checks.\n---\n\n# Methodology Diagnosis\n\nReproduce the failure, isolate the root cause, then apply the smallest fix.\n"
  );
}

/**
 * Fresh sandbox git upstream with a v1.0.0 annotated tag. Identity comes from
 * gitIdentityArgs per-command `-c` overrides; no git config is written.
 */
function makeGitUpstream(tmp: string): string {
  const repo = path.join(tmp, "upstream-pack");
  writePackFixture(repo);
  gitInit(repo, "main");
  gitCommitAll(repo, "chore: seed v1.0.0");
  gitTag(repo, "v1.0.0", "Seed v1.0.0");
  return repo;
}

function jsonlLineCount(file: string): number {
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0).length;
}

function writeClaudeSession(file: string, sessionId: string, startIso: string): void {
  const endIso = new Date(Date.parse(startIso) + 60_000).toISOString();
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        type: "user",
        sessionId,
        cwd: "/repo/demo",
        timestamp: startIso,
        message: { role: "user", content: `Please check ${sessionId}` },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId,
        cwd: "/repo/demo",
        timestamp: endIso,
        message: { role: "assistant", model: "claude-sonnet", content: [{ type: "text", text: "Checked." }] },
      }),
    ].join("\n") + "\n"
  );
}

interface ClaudeHookItem {
  type?: string;
  command?: string;
}
interface ClaudeMatcherBlock {
  matcher?: string;
  hooks?: ClaudeHookItem[];
}

function readClaudeSettings(file: string): {
  hooks?: { SessionStart?: ClaudeMatcherBlock[]; Stop?: ClaudeMatcherBlock[] };
  [key: string]: unknown;
} {
  return JSON.parse(fs.readFileSync(file, "utf8")) as {
    hooks?: { SessionStart?: ClaudeMatcherBlock[]; Stop?: ClaudeMatcherBlock[] };
    [key: string]: unknown;
  };
}

// ---------------------------------------------------------------------------
// 1. launchd generation
// ---------------------------------------------------------------------------

test("launchd: 3 plists with TZ env, StartInterval/StartCalendarInterval schedules, load per plist without changing the enable override", () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude"]);
    const agentsDir = path.join(sb.tmp, "LaunchAgents");
    const rec = execRecorder();
    const res = installScheduler(config, sb.paths, {
      platform: "darwin",
      backend: "launchd",
      launchAgentsDir: agentsDir,
      launchctlExec: rec.exec,
      cliEntryPath: FAKE_CLI,
      crontabRead: forbidden("crontab -l"),
      crontabWrite: forbidden("crontab -"),
      systemctlExec: forbidden("systemctl"),
      schtasksExec: forbidden("schtasks"),
    });
    assert.equal(res.backend, "launchd");
    assert.equal(res.filesWritten.length, 3);
    assert.deepEqual(res.warnings, []);
    for (const label of LAUNCHD_LABELS) {
      assert.ok(fs.existsSync(path.join(agentsDir, `${label}.plist`)), `missing plist ${label}`);
    }

    const syncPlist = fs.readFileSync(path.join(agentsDir, "com.agent-evolver.sync.plist"), "utf8");
    assert.ok(syncPlist.includes("<key>EnvironmentVariables</key>"));
    assert.match(syncPlist, /<key>TZ<\/key>\s*<string>Asia\/Shanghai<\/string>/);
    assert.match(syncPlist, /<key>StartInterval<\/key>\s*<integer>21600<\/integer>/);
    assert.ok(syncPlist.includes(`<string>${process.execPath}</string>`));
    assert.ok(syncPlist.includes(`<string>${FAKE_CLI}</string>`));
    for (const file of res.filesWritten) {
      assert.match(fs.readFileSync(file, "utf8"), /<string>--trigger<\/string>\s*<string>scheduler<\/string>/);
    }
    assert.ok(syncPlist.includes("<string>sync</string>"));

    const dailyPlist = fs.readFileSync(path.join(agentsDir, "com.agent-evolver.evolve-daily.plist"), "utf8");
    assert.ok(dailyPlist.includes("<key>StartCalendarInterval</key>"));
    assert.match(dailyPlist, /<key>Hour<\/key>\s*<integer>3<\/integer>/);
    assert.match(dailyPlist, /<key>Minute<\/key>\s*<integer>0<\/integer>/);
    assert.match(dailyPlist, /<key>TZ<\/key>\s*<string>Asia\/Shanghai<\/string>/);

    const weeklyPlist = fs.readFileSync(path.join(agentsDir, "com.agent-evolver.evolve-weekly.plist"), "utf8");
    assert.ok(weeklyPlist.includes("<key>StartCalendarInterval</key>"));
    assert.match(weeklyPlist, /<key>Weekday<\/key>\s*<integer>0<\/integer>/);
    assert.match(weeklyPlist, /<key>Hour<\/key>\s*<integer>4<\/integer>/);
    assert.match(weeklyPlist, /<key>Minute<\/key>\s*<integer>0<\/integer>/);

    const loadCalls = rec.calls.filter((c) => c[0] === "load");
    assert.equal(loadCalls.length, 3);
    for (const label of LAUNCHD_LABELS) {
      const file = path.join(agentsDir, `${label}.plist`);
      assert.ok(
        loadCalls.some((c) => c.length === 2 && c[1] === file),
        `launchctl load missing for ${file}`
      );
    }
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 2. windows schtasks
// ---------------------------------------------------------------------------


test("custom Windows tasks migrate, detect and uninstall only same-home legacy entries", () => {
  const sb = makeSandbox();
  try {
    const paths = resolvePaths({ homeDir: sb.paths.homeDir, evolverHome: path.join(sb.tmp, "Custom & State") });
    const config = makeConfig(paths, ["claude"]);
    const tasks = new Map<string, string>();
    const [legacySync, defaultDaily, otherWeekly] = WINDOWS_TASK_NAMES;
    const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const xml = (args: string, command = "node.exe") => '<Task><Actions><Exec><Command>' + escape(command) + '</Command><Arguments>' +
      args + '</Arguments></Exec></Actions></Task>';
    const sameHome = xml('fixture.js sync --evolver-home &quot;' +
      paths.evolverHome.toUpperCase().replaceAll("\\", "/").replaceAll("&", "&amp;") + '/.&quot;');
    const defaultHome = xml('fixture.js evolve --mode daily');
    const otherHome = xml('fixture.js evolve --mode weekly --evolver-home &quot;C:/other-state&quot;');
    tasks.set(legacySync!, sameHome);
    tasks.set(defaultDaily!, defaultHome);
    tasks.set(otherWeekly!, otherHome);
    let reject = true;
    let created = 0;
    const schtasks = (args: string[]): string => {
      const [op, , name] = args;
      assert.ok(name);
      const query = tasks.get(name);
      if (op === "/Query") {
        if (!query) throw new Error("fixture task not found");
        return args.includes("/XML") ? query : "registered";
      }
      if (op === "/Delete") {
        if (!tasks.delete(name)) throw new Error("fixture task not found");
        return "";
      }
      if (op === "/Create") {
        if (args.includes("/XML")) {
          const content = fs.readFileSync(args[args.indexOf("/XML") + 1]!, "utf16le");
          assert.match(content, /encoding="UTF-16"/);
          tasks.set(name, content.slice(content.indexOf("<Task")));
        } else {
          if (reject && ++created === 2) throw new Error("fixture create failure");
          const registered = args[args.indexOf("/TR") + 1]!;
          const action = /^"([^"]+)" (.+)$/.exec(registered);
          assert.ok(action);
          tasks.set(name, xml(escape(action[2]!), action[1]!));
        }
        return "";
      }
      throw new Error("Unexpected schtasks call");
    };
    const opts = { platform: "win32" as const, backend: "windows-task" as const, paths, schtasksExec: schtasks,
      cliEntryPath: FAKE_CLI, crontabRead: forbidden("crontab"), crontabWrite: forbidden("crontab"),
      systemctlExec: forbidden("systemctl"), launchctlExec: forbidden("launchctl") };
    assert.equal(installScheduler(config, paths, opts).backend, "none");
    assert.deepEqual([...tasks], [[defaultDaily, defaultHome], [otherWeekly, otherHome], [legacySync, sameHome]]);
    reject = false;
    const installed = installScheduler(config, paths, opts);
    assert.equal(installed.backend, "windows-task");
    assert.equal(installed.tasks?.length, 3);
    assert.equal(tasks.has(legacySync!), false);
    assert.equal(checkSchedulerHealth(config, opts).ok, true);
    tasks.set(legacySync!, sameHome);
    const duplicate = checkSchedulerHealth(config, opts);
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.details.join("\n"), /duplicate legacy task/);
    assert.deepEqual(uninstallScheduler(paths, opts).removedTasks, [...installed.tasks!, legacySync]);
    assert.deepEqual([...tasks], [[defaultDaily, defaultHome], [otherWeekly, otherHome]]);

    const equalsHome = xml('fixture.js sync --evolver-home=&quot;' +
      paths.evolverHome.toUpperCase().replaceAll("\\", "/").replaceAll("&", "&amp;") + '/.&quot;');
    tasks.set(legacySync!, equalsHome);
    assert.equal(installScheduler(config, paths, opts).backend, "windows-task");
    assert.equal(tasks.has(legacySync!), false);
    tasks.set(legacySync!, equalsHome);
    assert.equal(checkSchedulerHealth(config, opts).ok, false);
    assert.deepEqual(uninstallScheduler(paths, opts).removedTasks, [...installed.tasks!, legacySync]);
    assert.deepEqual([...tasks], [[defaultDaily, defaultHome], [otherWeekly, otherHome]]);
  } finally { cleanupSandbox(sb); }
});

test("windows-task: 3 /Create with schedules and quoted /TR, uninstall /Delete, rollback on 3rd failure", () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude"]);
    const rec = execRecorder();
    const res = installScheduler(config, sb.paths, {
      platform: "win32",
      schtasksExec: rec.exec,
      cliEntryPath: FAKE_CLI,
      crontabRead: forbidden("crontab -l"),
      crontabWrite: forbidden("crontab -"),
      systemctlExec: forbidden("systemctl"),
      launchctlExec: forbidden("launchctl"),
    });
    assert.equal(res.backend, "windows-task");
    assert.deepEqual(res.tasks, WINDOWS_TASK_NAMES);
    assert.deepEqual(res.warnings, []);

    const creates = rec.calls.filter((c) => c[0] === "/Create");
    assert.equal(creates.length, 3);
    const byName = new Map(creates.map((c) => [c[2], c]));
    const expectations: Array<[string, string, string]> = [
      ["\\AgentEvolver\\Sync", "/SC HOURLY /MO 6 /ST 00:00", "sync --quiet"],
      ["\\AgentEvolver\\EvolveDaily", "/SC DAILY /ST 03:00", "evolve --mode daily"],
      ["\\AgentEvolver\\EvolveWeekly", "/SC WEEKLY /D SUN /ST 04:00", "evolve --mode weekly"],
    ];
    for (const [name, schedule, args] of expectations) {
      const call = byName.get(name);
      assert.ok(call, `missing /Create for ${name}`);
      assert.equal(call[1], "/TN");
      assert.ok(call.includes("/F"));
      assert.ok(call.join(" ").includes(schedule), `schedule mismatch for ${name}: ${call.join(" ")}`);
      const trIdx = call.indexOf("/TR");
      assert.ok(trIdx !== -1);
      assert.equal(call[trIdx + 1], `"${process.execPath}" "${FAKE_CLI}" ${args} --trigger scheduler`);
    }

    // uninstall: /Delete /TN <name> /F for all 3 tasks
    const urec = execRecorder();
    const un = uninstallScheduler(sb.paths, {
      platform: "win32",
      schtasksExec: urec.exec,
      systemdUserDir: path.join(sb.tmp, "systemd-user"),
      systemctlExec: forbidden("systemctl"),
      crontabRead: forbidden("crontab -l"),
      crontabWrite: forbidden("crontab -"),
      launchAgentsDir: path.join(sb.tmp, "LaunchAgents"),
      launchctlExec: forbidden("launchctl"),
    });
    assert.deepEqual(un.removedTasks, WINDOWS_TASK_NAMES);
    const deletes = urec.calls.filter((c) => c[0] === "/Delete");
    assert.equal(deletes.length, 3);
    assert.deepEqual(deletes.map((c) => c[2]), WINDOWS_TASK_NAMES);
    for (const d of deletes) {
      assert.equal(d[1], "/TN");
      assert.ok(d.includes("/F"));
    }

    // failure on the 3rd /Create: first two tasks rolled back, backend "none"
    const frec = execRecorder();
    let createCount = 0;
    const failExec = (args: string[]): string => {
      const out = frec.exec(args); // record the attempt before failing
      if (args[0] === "/Create") {
        createCount += 1;
        if (createCount === 3) throw new Error("schtasks: access is denied");
      }
      return out;
    };
    const fres = installScheduler(config, sb.paths, {
      platform: "win32",
      schtasksExec: failExec,
      cliEntryPath: FAKE_CLI,
      crontabRead: forbidden("crontab -l"),
      crontabWrite: forbidden("crontab -"),
      systemctlExec: forbidden("systemctl"),
      launchctlExec: forbidden("launchctl"),
    });
    assert.equal(fres.backend, "none");
    assert.equal(fres.tasks, undefined);
    assert.ok(fres.warnings.some((w) => w.includes("schtasks /Create failed")));
    assert.ok(fres.warnings.some((w) => w.includes("No OS scheduler backend available")));
    assert.equal(frec.calls.filter((c) => c[0] === "/Create").length, 3);
    const rollbackDeletes = frec.calls.filter((c) => c[0] === "/Delete");
    assert.deepEqual(rollbackDeletes.map((c) => c[2]), ["\\AgentEvolver\\Sync", "\\AgentEvolver\\EvolveDaily"]);
    for (const d of rollbackDeletes) assert.ok(d.includes("/F"));
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 3. systemd
// ---------------------------------------------------------------------------

test("systemd: calendar conversion + quoted ExecStart + TZ; enable failure rolls back to cron, then none", () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude"]);
    config.schedule.syncCron = "15 */6 * * *";
    const unitDir = path.join(sb.tmp, "systemd-user");
    const res = installScheduler(config, sb.paths, {
      platform: "linux",
      backend: "systemd",
      systemdUserDir: unitDir,
      systemctlExec: () => "",
      cliEntryPath: FAKE_CLI,
      crontabRead: forbidden("crontab -l"),
      crontabWrite: forbidden("crontab -"),
      launchctlExec: forbidden("launchctl"),
      schtasksExec: forbidden("schtasks"),
    });
    assert.equal(res.backend, "systemd");
    assert.equal(res.filesWritten.length, 6);
    for (const name of UNIT_NAMES) {
      for (const ext of [".service", ".timer"]) {
        assert.ok(fs.existsSync(path.join(unitDir, `${name}${ext}`)), `missing ${name}${ext}`);
      }
    }
    const syncService = fs.readFileSync(path.join(unitDir, "agent-evolver-sync.service"), "utf8");
    assert.ok(syncService.includes(`ExecStart="${process.execPath}" "${FAKE_CLI}" sync --quiet --trigger scheduler`));
    assert.ok(syncService.includes('Environment="TZ=Asia/Shanghai"'));
    const syncTimer = fs.readFileSync(path.join(unitDir, "agent-evolver-sync.timer"), "utf8");
    assert.ok(syncTimer.includes("OnCalendar=*-*-* 00/6:15:00 Asia/Shanghai"));
    const dailyTimer = fs.readFileSync(path.join(unitDir, "agent-evolver-daily.timer"), "utf8");
    assert.ok(dailyTimer.includes("OnCalendar=*-*-* 03:00:00 Asia/Shanghai"));
    const weeklyTimer = fs.readFileSync(path.join(unitDir, "agent-evolver-weekly.timer"), "utf8");
    assert.ok(weeklyTimer.includes("OnCalendar=Sun *-*-* 04:00:00 Asia/Shanghai"));

    // enable failure: written units deleted, daemon-reload retried, fallback cron
    const failDir = path.join(sb.tmp, "systemd-fail");
    const failCalls: string[][] = [];
    const enableFailExec = (args: string[]): string => {
      failCalls.push([...args]);
      if (args[0] === "enable") throw new Error("Failed to connect to bus: No medium found");
      return "";
    };
    let cronStore = "0 1 * * * echo user-job\n";
    const res2 = installScheduler(config, sb.paths, {
      platform: "linux",
      backend: "systemd",
      systemdUserDir: failDir,
      systemctlExec: enableFailExec,
      cliEntryPath: FAKE_CLI,
      crontabRead: () => cronStore,
      crontabWrite: (next) => {
        cronStore = next;
      },
      launchctlExec: forbidden("launchctl"),
      schtasksExec: forbidden("schtasks"),
    });
    assert.equal(res2.backend, "cron");
    assert.ok(
      res2.warnings.some(
        (w) => w.includes("systemd scheduler install failed") && w.includes("systemctl --user enable failed")
      )
    );
    assert.equal(failCalls.filter((c) => c[0] === "daemon-reload").length, 2);
    const leftovers = fs.readdirSync(failDir).filter((f) => f.endsWith(".service") || f.endsWith(".timer"));
    assert.deepEqual(leftovers, [], "failed systemd install must delete its unit files");
    assert.ok(cronStore.includes("# AGENT-EVOLVER:BEGIN"));
    assert.ok(cronStore.includes("echo user-job"));

    // same systemd failure plus an unreadable crontab: backend "none"
    const res3 = installScheduler(config, sb.paths, {
      platform: "linux",
      backend: "systemd",
      systemdUserDir: path.join(sb.tmp, "systemd-fail2"),
      systemctlExec: enableFailExec,
      cliEntryPath: FAKE_CLI,
      crontabRead: () => {
        throw new Error("Permission denied");
      },
      crontabWrite: forbidden("crontab -"),
      launchctlExec: forbidden("launchctl"),
      schtasksExec: forbidden("schtasks"),
    });
    assert.equal(res3.backend, "none");
    assert.ok(res3.warnings.some((w) => w.includes("cron scheduler install failed")));
    assert.ok(res3.warnings.some((w) => w.includes("No OS scheduler backend available")));
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 4. cron
// ---------------------------------------------------------------------------

test("cron: block preserves user jobs; unreadable crontab never clobbers; orphan BEGIN keeps user lines", () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude"]);

    // healthy install: user job preserved, CRON_TZ + BEGIN/END + 3 jobs
    let store = "0 1 * * * echo user-job\n";
    const writes: string[] = [];
    const res = installScheduler(config, sb.paths, {
      platform: "linux",
      backend: "cron",
      cliEntryPath: FAKE_CLI,
      crontabRead: () => store,
      crontabWrite: (next) => {
        writes.push(next);
        store = next;
      },
      systemctlExec: forbidden("systemctl"),
      launchctlExec: forbidden("launchctl"),
      schtasksExec: forbidden("schtasks"),
    });
    assert.equal(res.backend, "cron");
    assert.equal(res.cronLines.length, 3);
    assert.ok(res.cronLines.every((line) => line.endsWith(" --trigger scheduler")));
    assert.equal(writes.length, 1);
    assert.ok(store.includes("CRON_TZ=Asia/Shanghai"));
    assert.ok(store.includes("# AGENT-EVOLVER:BEGIN"));
    assert.ok(store.includes("# AGENT-EVOLVER:END"));
    assert.ok(store.includes("0 1 * * * echo user-job"));
    const block = store.slice(store.indexOf("# AGENT-EVOLVER:BEGIN"), store.indexOf("# AGENT-EVOLVER:END"));
    const jobLines = block
      .split("\n")
      .filter((l) => l.trim().length > 0 && !l.startsWith("#") && !l.startsWith("CRON_TZ="));
    assert.equal(jobLines.length, 3);
    assert.ok(jobLines[0]!.startsWith("0 */6 * * * "));
    assert.ok(jobLines[1]!.startsWith("0 3 * * * "));
    assert.ok(jobLines[2]!.startsWith("0 4 * * 0 "));

    // permission-denied read: crontabWrite NEVER called; systemd fallback blocked
    let writeCalled = false;
    const res2 = installScheduler(config, sb.paths, {
      platform: "linux",
      backend: "cron",
      cliEntryPath: FAKE_CLI,
      crontabRead: () => {
        throw new Error("Permission denied");
      },
      crontabWrite: () => {
        writeCalled = true;
      },
      systemctlExec: forbidden("systemctl"),
      launchctlExec: forbidden("launchctl"),
      schtasksExec: forbidden("schtasks"),
    });
    assert.equal(res2.backend, "none");
    assert.equal(writeCalled, false, "unreadable crontab must never be overwritten");
    assert.ok(
      res2.warnings.some((w) => w.includes("cron scheduler install failed") && w.includes("Permission denied"))
    );

    // orphan BEGIN (no END): install keeps following user lines, exactly one BEGIN
    const orphan = "0 1 * * * echo user-job\n# AGENT-EVOLVER:BEGIN\n30 2 * * * echo keep-me\n";
    let orphanStore = orphan;
    const res3 = installScheduler(config, sb.paths, {
      platform: "linux",
      backend: "cron",
      cliEntryPath: FAKE_CLI,
      crontabRead: () => orphanStore,
      crontabWrite: (next) => {
        orphanStore = next;
      },
      systemctlExec: forbidden("systemctl"),
      launchctlExec: forbidden("launchctl"),
      schtasksExec: forbidden("schtasks"),
    });
    assert.equal(res3.backend, "cron");
    assert.ok(orphanStore.includes("echo keep-me"));
    assert.ok(orphanStore.includes("echo user-job"));
    assert.equal(orphanStore.split("# AGENT-EVOLVER:BEGIN").length - 1, 1);
    assert.ok(orphanStore.includes("# AGENT-EVOLVER:END"));

    // uninstall on orphan-BEGIN content: only the BEGIN line is dropped
    let unStore = orphan;
    const un = uninstallScheduler(sb.paths, {
      platform: "linux",
      systemdUserDir: path.join(sb.tmp, "systemd-user"),
      systemctlExec: forbidden("systemctl"),
      crontabRead: () => unStore,
      crontabWrite: (next) => {
        unStore = next;
      },
      launchAgentsDir: path.join(sb.tmp, "LaunchAgents"),
      launchctlExec: forbidden("launchctl"),
      schtasksExec: forbidden("schtasks"),
    });
    assert.equal(un.cronCleaned, true);
    assert.ok(unStore.includes("echo keep-me"));
    assert.ok(unStore.includes("echo user-job"));
    assert.ok(!unStore.includes("AGENT-EVOLVER:BEGIN"));
    assert.ok(!unStore.includes("AGENT-EVOLVER:END"));
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 5. checkSchedulerHealth
// ---------------------------------------------------------------------------

test("checkSchedulerHealth: cron/systemd/launchd healthy and degraded reports, empty sandbox none", () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude"]);
    const unitDir = path.join(sb.tmp, "systemd-user");
    const agentsDir = path.join(sb.tmp, "LaunchAgents");
    const jobLines = [
      "0 */6 * * * node cli.js sync --quiet",
      "0 3 * * * node cli.js evolve --mode daily",
      "0 4 * * 0 node cli.js evolve --mode weekly",
    ];
    const fullBlock = [
      "0 1 * * * echo user-job",
      "# AGENT-EVOLVER:BEGIN",
      "CRON_TZ=Asia/Shanghai",
      ...jobLines,
      "# AGENT-EVOLVER:END",
      "",
    ].join("\n");
    const baseOpts: SchedulerHealthOptions = {
      paths: sb.paths,
      platform: "linux",
      systemdUserDir: unitDir,
      launchAgentsDir: agentsDir,
      systemctlExec: forbidden("systemctl"),
      crontabRead: () => fullBlock,
      launchctlExec: forbidden("launchctl"),
      schtasksExec: forbidden("schtasks"),
    };

    // healthy cron block
    const healthyCron = checkSchedulerHealth(config, baseOpts);
    assert.equal(healthyCron.ok, true);
    assert.equal(healthyCron.backend, "cron");

    // broken blocks: <3 jobs / missing END / wrong TZ
    const oneJob = ["# AGENT-EVOLVER:BEGIN", "CRON_TZ=Asia/Shanghai", jobLines[0]!, "# AGENT-EVOLVER:END"].join("\n");
    const missingEnd = ["# AGENT-EVOLVER:BEGIN", "CRON_TZ=Asia/Shanghai", ...jobLines].join("\n");
    const wrongTz = ["# AGENT-EVOLVER:BEGIN", "CRON_TZ=UTC", ...jobLines, "# AGENT-EVOLVER:END"].join("\n");
    for (const [label, raw] of [
      ["one job", oneJob],
      ["missing END", missingEnd],
      ["wrong TZ", wrongTz],
    ] as Array<[string, string]>) {
      const report = checkSchedulerHealth(config, { ...baseOpts, crontabRead: () => raw });
      assert.equal(report.ok, false, `expected unhealthy cron: ${label}`);
      assert.equal(report.backend, "cron");
    }

    // healthy systemd: 6 unit files + is-enabled "enabled" x3
    installScheduler(config, sb.paths, {
      platform: "linux",
      backend: "systemd",
      systemdUserDir: unitDir,
      systemctlExec: () => "",
      cliEntryPath: FAKE_CLI,
      crontabRead: forbidden("crontab -l"),
      crontabWrite: forbidden("crontab -"),
      launchctlExec: forbidden("launchctl"),
      schtasksExec: forbidden("schtasks"),
    });
    const systemdHealthOpts: SchedulerHealthOptions = {
      ...baseOpts,
      crontabRead: () => "",
      systemctlExec: (args) => (args[0] === "is-enabled" ? "enabled\n" : ""),
    };
    const healthySystemd = checkSchedulerHealth(config, systemdHealthOpts);
    assert.equal(healthySystemd.ok, true);
    assert.equal(healthySystemd.backend, "systemd");

    // missing timer file -> unhealthy
    fs.rmSync(path.join(unitDir, "agent-evolver-weekly.timer"));
    const missingTimer = checkSchedulerHealth(config, systemdHealthOpts);
    assert.equal(missingTimer.ok, false);
    assert.equal(missingTimer.backend, "systemd");
    assert.ok(missingTimer.details.some((d) => d.includes("agent-evolver-weekly.timer")));

    // empty sandbox -> ok:false backend none
    const emptyReport = checkSchedulerHealth(config, {
      ...baseOpts,
      systemdUserDir: path.join(sb.tmp, "empty-systemd"),
      launchAgentsDir: path.join(sb.tmp, "empty-agents"),
      crontabRead: () => "",
    });
    assert.equal(emptyReport.ok, false);
    assert.equal(emptyReport.backend, "none");

    // healthy launchd on darwin: 3 plists + launchctl list succeeds x3
    const darwinAgentsDir = path.join(sb.tmp, "DarwinLaunchAgents");
    installScheduler(config, sb.paths, {
      platform: "darwin",
      backend: "launchd",
      launchAgentsDir: darwinAgentsDir,
      launchctlExec: () => "",
      cliEntryPath: FAKE_CLI,
      crontabRead: forbidden("crontab -l"),
      crontabWrite: forbidden("crontab -"),
      systemctlExec: forbidden("systemctl"),
      schtasksExec: forbidden("schtasks"),
    });
    const launchdReport = checkSchedulerHealth(config, {
      paths: sb.paths,
      platform: "darwin",
      launchAgentsDir: darwinAgentsDir,
      launchctlExec: () => "",
      systemdUserDir: path.join(sb.tmp, "empty-systemd"),
      systemctlExec: forbidden("systemctl"),
      crontabRead: () => "",
      schtasksExec: forbidden("schtasks"),
    });
    assert.equal(launchdReport.ok, true);
    assert.equal(launchdReport.backend, "launchd");
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 6. corrupt Claude settings
// ---------------------------------------------------------------------------

test("corrupt Claude settings: install/remove refuse to rewrite; sync warns and still completes", () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude"]);
    ensureDir(sb.paths.claudeDir);
    const corrupt = "{ definitely not json";
    fs.writeFileSync(sb.paths.claudeSettingsFile, corrupt);

    assert.throws(
      () =>
        installClaudeHook(sb.paths.claudeSettingsFile, {
          cliEntryPath: FAKE_CLI,
          evolverHome: sb.paths.evolverHome,
          homeDir: sb.paths.homeDir,
        }),
      /Refusing to modify Claude settings/
    );
    assert.equal(fs.readFileSync(sb.paths.claudeSettingsFile, "utf8"), corrupt);
    assert.throws(() => removeClaudeHook(sb.paths.claudeSettingsFile), /Refusing to modify Claude settings/);
    assert.equal(fs.readFileSync(sb.paths.claudeSettingsFile, "utf8"), corrupt);

    // via subscribe/syncNow: warning surfaced, settings untouched, sync completes
    const upstream = makeGitUpstream(sb.tmp);
    const sub = subscribePack(upstream, config, sb.paths);
    assert.equal(sub.skipped, false);
    assert.equal(sub.version, "1.0.0");
    assert.ok(sub.warnings?.some((w) => w.includes("Claude session hook skipped")));
    assert.equal(fs.readFileSync(sb.paths.claudeSettingsFile, "utf8"), corrupt);
    assert.ok(fs.existsSync(sb.paths.claudeRulesFile));

    const again = syncNow(config, sb.paths, { noPull: true, force: true });
    assert.equal(again.skipped, false);
    assert.ok(again.warnings?.some((w) => w.includes("Claude session hook skipped")));
    assert.equal(fs.readFileSync(sb.paths.claudeSettingsFile, "utf8"), corrupt);
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 7. mixed matcher blocks
// ---------------------------------------------------------------------------

test("Claude hooks: mixed matcher blocks filtered surgically on install and remove", () => {
  const sb = makeSandbox();
  try {
    ensureDir(sb.paths.claudeDir);
    const ourCommand = `"${process.execPath}" "${path.join(sb.tmp, "old", "agent-evolver-session-sync.mjs")}"`;
    const userHookA: ClaudeHookItem = { type: "command", command: "echo user-start-a" };
    const ourHook: ClaudeHookItem = { type: "command", command: ourCommand };
    const stopBlock: ClaudeMatcherBlock = {
      matcher: "",
      hooks: [{ type: "command", command: "echo user-stop" }],
    };
    const userTopLevel = { keep: true, nested: [1, 2, 3] };
    fs.writeFileSync(
      sb.paths.claudeSettingsFile,
      JSON.stringify(
        {
          userTopLevel,
          hooks: {
            SessionStart: [
              { matcher: "", hooks: [userHookA, ourHook] },
              { matcher: "startup", hooks: [ourHook] },
            ],
            Stop: [stopBlock],
          },
        },
        null,
        2
      )
    );

    const hookScriptPath = path.join(sb.tmp, "hooks", "agent-evolver-session-sync.mjs");
    installClaudeHook(sb.paths.claudeSettingsFile, {
      cliEntryPath: FAKE_CLI,
      evolverHome: sb.paths.evolverHome,
      homeDir: sb.paths.homeDir,
      hookScriptPath,
    });
    assert.ok(fs.existsSync(hookScriptPath));
    const hookScript = fs.readFileSync(hookScriptPath, "utf8");
    assert.match(hookScript, /AGENT_EVOLVER_TRIGGER: "hook"/);
    assert.match(hookScript, /windowsHide: true/);
    const afterInstall = readClaudeSettings(sb.paths.claudeSettingsFile);
    const sessionStart = afterInstall.hooks?.SessionStart ?? [];
    const allHooks = sessionStart.flatMap((b) => b.hooks ?? []);
    assert.equal(allHooks.filter((h) => h.command === "echo user-start-a").length, 1);
    assert.equal(
      allHooks.filter((h) => typeof h.command === "string" && h.command.includes("agent-evolver-session-sync")).length,
      1,
      "our hook must appear exactly once (fresh block)"
    );
    assert.ok(!sessionStart.some((b) => b.matcher === "startup"), "startup-only block must be dropped");
    assert.deepEqual(afterInstall.hooks?.Stop, [stopBlock]);
    assert.deepEqual(afterInstall.userTopLevel, userTopLevel);
    const lastBlock = sessionStart[sessionStart.length - 1]!;
    assert.equal(lastBlock.matcher, "");
    assert.ok(lastBlock.hooks?.[0]?.command?.includes(hookScriptPath));

    // remove: only our entries gone; user hooks/keys preserved
    assert.equal(removeClaudeHook(sb.paths.claudeSettingsFile), true);
    const raw = fs.readFileSync(sb.paths.claudeSettingsFile, "utf8");
    assert.ok(!raw.includes("agent-evolver-session-sync"));
    const afterRemove = readClaudeSettings(sb.paths.claudeSettingsFile);
    assert.deepEqual(afterRemove.hooks?.SessionStart, [{ matcher: "", hooks: [userHookA] }]);
    assert.deepEqual(afterRemove.hooks?.Stop, [stopBlock]);
    assert.deepEqual(afterRemove.userTopLevel, userTopLevel);
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 8. Antigravity hooks merge
// ---------------------------------------------------------------------------

test("Antigravity hooks: merge preserves unrelated keys; corrupt hooks.json refused untouched", () => {
  const sb = makeSandbox();
  try {
    const pluginDir = path.join(sb.tmp, "plugin");
    ensureDir(pluginDir);
    const userPlugin = { SessionStart: [{ type: "command", command: "echo user-plugin" }], version: 3 };
    fs.writeFileSync(
      path.join(pluginDir, "hooks.json"),
      JSON.stringify(
        {
          "user-plugin": userPlugin,
          "agent-evolver-sync": {
            SessionStart: [
              { type: "command", id: "agent-evolver-sync", command: "old-stale-command" },
              { type: "command", command: "echo same-group-user-hook" },
            ],
            extraUserKey: 42,
          },
        },
        null,
        2
      )
    );
    installAntigravityHooks({
      pluginDir,
      cliEntryPath: FAKE_CLI,
      syncStateFile: sb.paths.syncStateFile,
      ttlHours: 4,
      evolverHome: sb.paths.evolverHome,
      homeDir: sb.paths.homeDir,
    });
    const scriptPath = path.join(pluginDir, "session-start-sync.mjs");
    assert.ok(fs.existsSync(scriptPath));
    assert.ok(path.isAbsolute(scriptPath));
    const hookScript = fs.readFileSync(scriptPath, "utf8");
    assert.match(hookScript, /AGENT_EVOLVER_TRIGGER: "hook"/);
    assert.match(hookScript, /windowsHide: true/);
    const merged = JSON.parse(fs.readFileSync(path.join(pluginDir, "hooks.json"), "utf8")) as {
      "user-plugin": unknown;
      "agent-evolver-sync": {
        SessionStart: Array<{ type: string; command: string; timeout: number }>;
        extraUserKey: number;
      };
    };
    assert.deepEqual(merged["user-plugin"], userPlugin);
    assert.equal(merged["agent-evolver-sync"].extraUserKey, 42);
    assert.equal(merged["agent-evolver-sync"].SessionStart.length, 2);
    assert.equal(merged["agent-evolver-sync"].SessionStart[0]!.command, "echo same-group-user-hook");
    const quoteArg = (value: string) =>
      process.platform === "win32" ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
    assert.equal(merged["agent-evolver-sync"].SessionStart[1]!.command, `${quoteArg(process.execPath)} ${quoteArg(scriptPath)}`);
    assert.equal(merged["agent-evolver-sync"].SessionStart[1]!.timeout, 5);

    // corrupt existing hooks.json: throws, file untouched
    const corruptDir = path.join(sb.tmp, "plugin-corrupt");
    ensureDir(corruptDir);
    const corrupt = "{ not valid json";
    fs.writeFileSync(path.join(corruptDir, "hooks.json"), corrupt);
    assert.throws(
      () =>
        installAntigravityHooks({
          pluginDir: corruptDir,
          cliEntryPath: FAKE_CLI,
          syncStateFile: sb.paths.syncStateFile,
          ttlHours: 4,
          evolverHome: sb.paths.evolverHome,
          homeDir: sb.paths.homeDir,
        }),
      /Refusing to overwrite Antigravity hooks\.json/
    );
    assert.equal(fs.readFileSync(path.join(corruptDir, "hooks.json"), "utf8"), corrupt);
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 9. offline sync fallback
// ---------------------------------------------------------------------------

test("offline sync: unreachable remote falls back to local pack and still completes", () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude"]);
    const upstream = makeGitUpstream(sb.tmp);
    const sub = subscribePack(upstream, config, sb.paths);
    assert.equal(sub.skipped, false);
    assert.equal(sub.version, "1.0.0");
    // One pulling sync records the remote branch HEAD independently of the latest tag.
    const converge = syncNow(config, sb.paths);
    assert.equal(converge.skipped, false);

    fs.renameSync(upstream, path.join(sb.tmp, "upstream-removed"));
    const res = syncNow(config, sb.paths, { quiet: true });
    assert.equal(res.skipped, false);
    assert.equal(res.version, "1.0.0");
    assert.ok(
      res.warnings?.some(
        (w) => w.includes("Remote pack unreachable") && w.includes("falling back to local pack")
      ),
      `expected offline fallback warning, got: ${JSON.stringify(res.warnings)}`
    );
    assert.ok(fs.existsSync(sb.paths.claudeRulesFile));
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 10. idempotent sync
// ---------------------------------------------------------------------------

test("idempotent sync: up-to-date skip leaves ledger and target files untouched; projectDir always runs", () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude"]);
    const upstream = makeGitUpstream(sb.tmp);
    subscribePack(upstream, config, sb.paths);
    // Converge the remote tag/hash fingerprint first (annotated tag object hash
    // differs from the local HEAD recorded by the noPull subscribe sync).
    const converge = syncNow(config, sb.paths);
    assert.equal(converge.skipped, false);

    const deployCount = jsonlLineCount(sb.paths.deploymentsFile);
    assert.ok(deployCount >= 1);
    const rulesContent = fs.readFileSync(sb.paths.claudeRulesFile, "utf8");
    const rulesMtime = fs.statSync(sb.paths.claudeRulesFile).mtimeMs;

    const res = syncNow(config, sb.paths);
    assert.equal(res.skipped, true);
    assert.equal(res.reason, "up-to-date");
    assert.equal(jsonlLineCount(sb.paths.deploymentsFile), deployCount);
    assert.equal(fs.readFileSync(sb.paths.claudeRulesFile, "utf8"), rulesContent);
    assert.equal(fs.statSync(sb.paths.claudeRulesFile).mtimeMs, rulesMtime, "rules file must not be rewritten");

    const projectDir = path.join(sb.tmp, "project");
    ensureDir(projectDir);
    const projRes = syncNow(config, sb.paths, { projectDir });
    assert.equal(projRes.skipped, false);
    assert.ok(fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8").includes("AGENT-METHODOLOGY:BEGIN"));
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 11. claudeMode switch + syncHooks=false
// ---------------------------------------------------------------------------

test("claudeMode rules<->claude-md round trip preserves user content; syncHooks=false removes hooks", () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude", "antigravity"]);
    const upstream = makeGitUpstream(sb.tmp);
    subscribePack(upstream, config, sb.paths);
    assert.ok(fs.existsSync(sb.paths.claudeRulesFile));

    const userMd = "# My Claude Rules\nKeep me.\n";
    fs.writeFileSync(sb.paths.claudeMdFile, userMd);

    config.targets.claudeMode = "claude-md";
    const toMd = syncNow(config, sb.paths, { noPull: true });
    assert.equal(toMd.skipped, false);
    const md = fs.readFileSync(sb.paths.claudeMdFile, "utf8");
    assert.ok(md.includes("AGENT-METHODOLOGY:BEGIN"));
    assert.ok(md.includes("AGENT-METHODOLOGY:END"));
    assert.ok(md.includes("# My Claude Rules"));
    assert.ok(md.includes("Keep me."));
    assert.ok(!fs.existsSync(sb.paths.claudeRulesFile), "stale rules file must be deleted in claude-md mode");

    config.targets.claudeMode = "rules";
    const toRules = syncNow(config, sb.paths, { noPull: true });
    assert.equal(toRules.skipped, false);
    assert.ok(fs.existsSync(sb.paths.claudeRulesFile));
    assert.equal(fs.readFileSync(sb.paths.claudeMdFile, "utf8"), userMd, "user CLAUDE.md bytes must round-trip");

    // hooks were installed while syncHooks=true
    assert.ok(fs.readFileSync(sb.paths.claudeSettingsFile, "utf8").includes("agent-evolver-session-sync"));
    const agyHooksJson = path.join(sb.paths.antigravityPluginDir, "hooks.json");
    const agyScript = path.join(sb.paths.antigravityPluginDir, "session-start-sync.mjs");
    assert.ok(fs.existsSync(agyHooksJson));
    assert.ok(fs.existsSync(agyScript));

    config.targets.syncHooks = false;
    const noHooks = syncNow(config, sb.paths, { noPull: true });
    assert.equal(noHooks.skipped, false);
    assert.ok(!fs.readFileSync(sb.paths.claudeSettingsFile, "utf8").includes("agent-evolver-session-sync"));
    assert.ok(!fs.existsSync(agyHooksJson));
    assert.ok(!fs.existsSync(agyScript));
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 12. collector --ignore-watermarks
// ---------------------------------------------------------------------------

test("collect ignoreWatermarks: re-collects all sessions without persisting disposable watermarks", async () => {
  const sb = makeSandbox();
  try {
    const config = makeConfig(sb.paths, ["claude"]);
    const projDir = path.join(sb.paths.claudeProjectsDir, "proj-1");
    ensureDir(projDir);
    writeClaudeSession(path.join(projDir, "sess-1.jsonl"), "sess-1", "2026-12-01T01:00:00Z");

    const first = await collectSessionsAndIncidents(config, sb.paths);
    assert.equal(first.sessionsCollected, 1);
    assert.ok(fs.existsSync(sb.paths.watermarksFile));
    const wm = JSON.parse(fs.readFileSync(sb.paths.watermarksFile, "utf8")) as {
      entries: Record<string, unknown>;
    };
    assert.ok(Object.keys(wm.entries).length > 0);
    const snapshot = fs.readFileSync(sb.paths.watermarksFile);

    writeClaudeSession(path.join(projDir, "sess-2.jsonl"), "sess-2", "2026-12-01T02:00:00Z");
    const ignored = await collectSessionsAndIncidents(config, sb.paths, { ignoreWatermarks: true });
    assert.equal(ignored.sessionsCollected, 2, "ignoreWatermarks must re-collect old sessions too");
    assert.ok(fs.readFileSync(sb.paths.watermarksFile).equals(snapshot), "watermarks.json must stay byte-identical");

    const normal = await collectSessionsAndIncidents(config, sb.paths);
    assert.equal(normal.sessionsCollected, 1, "subsequent normal collect stays incremental");
    assert.equal(normal.sessions[0]?.sessionId, "sess-2");
  } finally {
    cleanupSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// 13. dist/cli.js subprocess contracts (env-sandboxed)
// ---------------------------------------------------------------------------

test("dist/cli.js subprocess: version, dry-run flag forms, config validation, strict --date validation", () => {
  const sb = makeSandbox();
  try {
    const env = {
      ...process.env,
      AGENT_EVOLVER_TEST_HOME: sb.tmp,
      AGENT_EVOLVER_HOME: sb.paths.evolverHome,
    };
    const run = (args: string[]): { status: number; stdout: string; stderr: string } => {
      try {
        const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
          encoding: "utf8",
          env,
          timeout: 30_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { status: 0, stdout, stderr: "" };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return { status: e.status ?? -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };

    const expectedVersion = (
      JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")) as {
        version: string;
      }
    ).version;
    const version = run(["--version"]);
    assert.equal(version.status, 0);
    assert.equal(version.stdout.trim(), expectedVersion);

    const dryFalse = run(["collect", "--dry-run=false"]);
    assert.equal(dryFalse.status, 0);
    assert.equal((JSON.parse(dryFalse.stdout) as { dryRun: boolean }).dryRun, false);
    const dryTrue = run(["collect", "--dry-run=true"]);
    assert.equal(dryTrue.status, 0);
    assert.equal((JSON.parse(dryTrue.stdout) as { dryRun: boolean }).dryRun, true);
    const noDry = run(["collect", "--no-dry-run"]);
    assert.equal(noDry.status, 0);
    assert.equal((JSON.parse(noDry.stdout) as { dryRun: boolean }).dryRun, false);

    const cfg = run(["config", "--sources", "claude,dsh", "--targets", "claude"]);
    assert.equal(cfg.status, 0);
    const cfgJson = JSON.parse(cfg.stdout) as { sources: { enabled: string[] }; targets: { enabled: string[] } };
    assert.deepEqual(cfgJson.sources.enabled, ["claude", "dsh"]);
    assert.deepEqual(cfgJson.targets.enabled, ["claude"]);
    assert.ok(fs.existsSync(sb.paths.configFile), "config must be saved in the sandbox");
    const saved = JSON.parse(fs.readFileSync(sb.paths.configFile, "utf8")) as {
      sources: { enabled: string[] };
      targets: { enabled: string[] };
    };
    assert.deepEqual(saved.sources.enabled, ["claude", "dsh"]);
    assert.deepEqual(saved.targets.enabled, ["claude"]);

    const badName = run(["config", "--sources", "claude,bogus"]);
    assert.equal(badName.status, 1);
    assert.match(badName.stderr, /Unknown name "bogus"/);

    const badDate = run(["eval", "--date", "../bad"]);
    assert.equal(badDate.status, 1);
    assert.match(badDate.stderr, /Invalid --date/);
    const impossibleDate = run(["eval", "--date", "2026-02-31"]);
    assert.equal(impossibleDate.status, 1);
    assert.match(impossibleDate.stderr, /Invalid --date/);
  } finally {
    cleanupSandbox(sb);
  }
});
