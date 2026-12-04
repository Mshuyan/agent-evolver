import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import ts from "typescript";
import { createDefaultConfig } from "../dist/config.js";
import { resolvePaths } from "../dist/paths.js";
import {
  checkSchedulerHealth, installScheduler, isSandboxedHome, uninstallScheduler, type SchedulerOptions,
} from "../dist/sync/scheduler.js";
import { platformChain } from "../dist/sync/scheduler/shared.js";
import { copyDirAtomic } from "../dist/utils/fs.js";
import {
  applyPosixModeIfSupported,
  createPortableSymlink,
  getEnvCaseInsensitive,
  hasWindowsDrivePrefix,
  isCaseInsensitivePath,
  isInvalidWindowsRelativePath,
  isPathWithin,
  isPosixExecutableFile,
  isSamePath,
  isWindows,
  quoteHookCommandArg,
  resolveCrossPlatformPath,
  resolveWindowsLocalAppData,
  toComparablePathKey,
  toPosixSlashes,
} from "../dist/utils/platform.js";

const root = path.resolve(import.meta.dirname, "..");
const platforms = ["win32", "linux", "darwin"] as const;
const pluginDir = path.join(root, "paseo-plugin");
const srcDir = path.join(root, "src");

function sandbox(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-platform-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const platform of platforms) {
  test("platform primitives under " + platform, () => {
    const windows = platform === "win32";
    const env = { Path: "system-path", home: "test-home" };
    assert.equal(isWindows(platform), windows);
    assert.equal(getEnvCaseInsensitive(env, "PATH", platform), windows ? "system-path" : undefined);
    assert.equal(getEnvCaseInsensitive(env, "Path", platform), "system-path");
    assert.equal(getEnvCaseInsensitive(env, "HOME", platform), windows ? "test-home" : undefined);
    assert.equal(getEnvCaseInsensitive(env, "MISSING", platform), undefined);

    assert.equal(toPosixSlashes("C:\\Work\\Child"), "C:/Work/Child");
    assert.equal(hasWindowsDrivePrefix("c:folder"), true);
    assert.equal(hasWindowsDrivePrefix("/c:/folder"), false);
    assert.equal(isCaseInsensitivePath("/Work", platform), windows);
    assert.equal(isCaseInsensitivePath("C:/Work", platform), true);
    assert.equal(toComparablePathKey("/Work/Repo///", platform), windows ? "/work/repo" : "/Work/Repo");
    assert.equal(toComparablePathKey("C:\\Work\\Repo\\", platform), "c:/work/repo");
    assert.equal(isSamePath("/Work", "/work/", platform), windows);
    assert.equal(isSamePath("C:\\WORK", "c:/work/", platform), true);
    assert.equal(isPathWithin("/Work/Child", "/work/", platform), windows);
    assert.equal(isPathWithin("C:/WORK/Child", "c:\\work", platform), true);
    assert.equal(isPathWithin("C:/work", "c:/work", platform), true);
    assert.equal(isPathWithin("C:/workspace", "c:/work", platform), false);

    assert.equal(resolveCrossPlatformPath("C:\\Work\\..\\Repo", platform), "C:\\Repo");
    assert.equal(resolveCrossPlatformPath("/work/../Repo", platform),
      windows ? path.win32.resolve("/Repo") : "/Repo");
    assert.equal(resolveCrossPlatformPath("dir/../repo", platform),
      windows ? path.win32.resolve("repo") : path.resolve("repo"));
    assert.equal(isInvalidWindowsRelativePath("dir\\file", platform), windows);
    assert.equal(isInvalidWindowsRelativePath("dir/file:stream", platform), windows);
    assert.equal(isInvalidWindowsRelativePath("dir/file", platform), false);

    assert.equal(quoteHookCommandArg("a b'c", platform), windows ? '"a b\'c"' : "'a b'\\''c'");
  });
}

test("Windows LOCALAPPDATA honors casing, with a home-relative fallback", () => {
  const home = path.resolve("fixture-home");
  assert.equal(resolveWindowsLocalAppData(home, { LocalAppData: "D:\\Local Data" }), "D:\\Local Data");
  const fallback = path.join(home, "AppData", "Local");
  assert.equal(resolveWindowsLocalAppData(home, {}), fallback);
  assert.equal(resolveWindowsLocalAppData(home, { LOCALAPPDATA: "" }), fallback);
  assert.equal(resolveWindowsLocalAppData(home), process.env.LOCALAPPDATA || fallback);
});

test("portable directory copy preserves links and applies modes only on POSIX", (t) => {
  const dir = sandbox(t);
  const source = path.join(dir, "source");
  const target = path.join(dir, "target");
  const dest = path.join(dir, "copy");
  fs.mkdirSync(source);
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "external.txt"), "outside");
  fs.writeFileSync(path.join(source, "program"), "test");
  const program = path.join(source, "program");
  const link = path.join(source, "link");
  applyPosixModeIfSupported(program, 0o644);
  assert.equal(isPosixExecutableFile(program), false);
  const before = fs.statSync(program).mode;
  applyPosixModeIfSupported(program, 0o750);
  if (isWindows()) {
    assert.equal(fs.statSync(program).mode, before);
    assert.equal(isPosixExecutableFile(program), false);
  } else {
    assert.equal(fs.statSync(program).mode & 0o777, 0o750);
    assert.equal(isPosixExecutableFile(program), true);
  }
  // An absolute directory target allows the Windows junction fallback without privileges.
  createPortableSymlink(target, target, link);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  copyDirAtomic(source, dest);
  const copiedLink = path.join(dest, "link");
  assert.equal(fs.lstatSync(copiedLink).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(copiedLink), fs.realpathSync(target));
  assert.equal(fs.readFileSync(path.join(copiedLink, "external.txt"), "utf8"), "outside");
  assert.equal(fs.readFileSync(path.join(dest, "program"), "utf8"), "test");
  assert.equal(isPosixExecutableFile(path.join(dest, "program")), !isWindows());
});

test("scheduler chains and sandbox detection respect their platform path rules", (t) => {
  assert.deepEqual(platformChain("win32"), ["windows-task"]);
  assert.deepEqual(platformChain("linux"), ["systemd", "cron"]);
  assert.deepEqual(platformChain("darwin"), ["launchd", "cron"]);
  assert.deepEqual(platformChain("freebsd"), ["cron"]);
  const paths = resolvePaths({ homeDir: sandbox(t) });
  assert.equal(isSandboxedHome(paths), true);
  const fixtureHome = isWindows() ? "C:\\Users\\FixtureHome" : "/home/FixtureHome";
  t.mock.method(os, "homedir", () => fixtureHome);
  assert.equal(isSandboxedHome({ ...paths, homeDir: fixtureHome }), false);
  assert.equal(isSandboxedHome({ ...paths, homeDir: fixtureHome.toLowerCase() }), !isWindows());
  assert.equal(isSandboxedHome({ ...paths, homeDir: fixtureHome + "-other" }), true);
  assert.equal(isSandboxedHome({ ...paths, homeDir: fixtureHome.replaceAll("\\", "/") }), false);
  if (!isWindows()) {
    assert.equal(isSandboxedHome({ ...paths, homeDir: fixtureHome.replaceAll("/", "\\") }), true);
  }
});

for (const platform of platforms) {
  for (const fallback of platform === "linux" ? [false, true] : [false]) {
    test("scheduler facade routes install, health and uninstall for " + platform + (fallback ? " via cron fallback" : ""), (t) => {
      const homeDir = sandbox(t);
      const paths = resolvePaths({ homeDir });
      const config = createDefaultConfig(paths, { detectRunner: false });
      const active = new Set<string>();
      const windowsActions = new Map<string, string>();
      const calls: string[] = [];
      let cron = "";
      const opts: SchedulerOptions = {
        platform,
        cliEntryPath: path.join(homeDir, "dist", "cli.js"),
        systemctlExec: ([op, ...args]) => {
          calls.push("systemd:" + op);
          if (fallback && op === "--version") throw new Error("systemd unavailable");
          const timer = args.at(-1) ?? "";
          if (op === "enable") active.add(timer);
          if (op === "disable") active.delete(timer);
          if (op === "is-enabled") return active.has(timer) ? "enabled" : "disabled";
          if (op === "is-active") return active.has(timer) ? "active" : "inactive";
          return "";
        },
        crontabRead: () => { calls.push("cron:read"); return cron; },
        crontabWrite: (value) => { calls.push("cron:write"); cron = value; },
        launchctlExec: ([op, ...args]) => {
          calls.push("launchd:" + op);
          const label = path.basename(args.at(-1) ?? "", ".plist");
          if (op === "load") active.add(label);
          if (op === "unload") active.delete(label);
          if (op === "list") {
            if (!active.has(label)) throw new Error("not loaded");
            return label;
          }
          return "";
        },
        schtasksExec: ([op, ...args]) => {
          calls.push("windows:" + op);
          const name = args[args.indexOf("/TN") + 1];
          if (op === "/Create") {
            const action = args[args.indexOf("/TR") + 1]!;
            const command = /^"([^"]+)"/.exec(action)?.[1];
            assert.ok(command);
            windowsActions.set(name!, command.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
          }
          if (op === "/Delete") windowsActions.delete(name!);
          if (op === "/Query" && args.includes("/TN")) {
            const command = windowsActions.get(name!);
            if (!command) throw new Error("The system cannot find the file specified");
            if (args.includes("/XML")) return "<Task><Actions><Exec><Command>" + command + "</Command></Exec></Actions></Task>";
          }
          return "";
        },
      };
      const backend = fallback ? "cron" : platformChain(platform)[0];
      const result = installScheduler(config, paths, opts);
      assert.equal(result.backend, backend, result.warnings.join("\n"));
      assert.equal(result.filesWritten.length, backend === "systemd" ? 6 : backend === "launchd" ? 3 : 0);
      assert.equal(result.tasks?.length ?? 0, backend === "windows-task" ? 3 : 0);
      assert.equal(result.cronLines.length, backend === "cron" ? 3 : 0);
      const health = checkSchedulerHealth(config, { ...opts, paths });
      assert.equal(health.backend, backend, health.details.join("\n"));
      assert.equal(health.ok, true, health.details.join("\n"));

      const removed = uninstallScheduler(paths, opts);
      assert.deepEqual(removed.removedUnitFiles, backend === "systemd" ? result.filesWritten : []);
      assert.deepEqual(removed.removedPlistFiles, backend === "launchd" ? result.filesWritten : []);
      assert.deepEqual(removed.removedTasks, backend === "windows-task" ? result.tasks : []);
      assert.equal(removed.cronCleaned, backend === "cron");
      assert.equal(active.size, 0);
      assert.equal(cron.trim(), "");
      assert.equal(checkSchedulerHealth(config, { ...opts, paths }).backend, "none");
      const adapters = [...new Set(calls.map((call) => call.split(":")[0]))];
      assert.deepEqual(adapters, platform === "win32" ? ["windows"] :
        platform === "darwin" ? ["launchd", "cron"] : ["systemd", "cron"]);
    });
  }
}

function scriptFiles(dir: string, extension: RegExp, exclude: ReadonlySet<string>): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return exclude.has(entry.name) ? [] : scriptFiles(full, extension, exclude);
    return entry.isFile() && extension.test(entry.name) ? [full] : [];
  }).sort();
}

function parseSource(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
}

function forEachNode(source: ts.SourceFile, callback: (node: ts.Node) => void): void {
  function visit(node: ts.Node): void {
    callback(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function moduleSpecifiers(source: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  forEachNode(source, (node) => {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    else if (ts.isExternalModuleReference(node)) specifier = node.expression;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) specifier = node.arguments[0];
    if (specifier && ts.isStringLiteralLike(specifier)) specifiers.push(specifier.text);
  });
  return specifiers;
}

function relativeImports(file: string): string[] {
  return moduleSpecifiers(parseSource(file)).filter((value) => /^\.{1,2}[\\/]/.test(value));
}

function cyclePaths(files: string[]): string[][] {
  const graph = new Map(files.map((file) => [file, [] as string[]]));
  for (const [file, targets] of graph) {
    for (const specifier of relativeImports(file)) {
      const base = path.resolve(path.dirname(file), specifier);
      const stem = base.replace(/\.[cm]?jsx?$/, "");
      const resolved = [base, stem + ".ts", stem + ".tsx", path.join(base, "index.ts"), path.join(base, "index.tsx")]
        .find((candidate) => graph.has(candidate));
      if (resolved) targets.push(resolved);
    }
  }
  const visited = new Set<string>();
  const active = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  function visit(file: string): void {
    const index = active.get(file);
    if (index !== undefined) {
      cycles.push([...stack.slice(index), file].map((item) => path.relative(root, item)));
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    active.set(file, stack.length);
    stack.push(file);
    for (const target of graph.get(file) ?? []) visit(target);
    stack.pop();
    active.delete(file);
  }
  for (const file of files) visit(file);
  return cycles;
}

test("source and Paseo plugin import graphs are acyclic, including type imports", () => {
  const excluded = new Set(["node_modules", "dist", "tests"]);
  const cli = scriptFiles(srcDir, /\.tsx?$/, excluded);
  const plugin = scriptFiles(pluginDir, /\.tsx?$/, excluded);
  assert.ok(cli.length > 0 && plugin.length > 0);
  assert.deepEqual(cyclePaths(cli), [], "src/ import cycles");
  assert.deepEqual(cyclePaths(plugin), [], "paseo-plugin/ import cycles");
  assert.deepEqual(cyclePaths([...cli, ...plugin]), [], "cross-package import cycles");
});

test("Paseo plugin is self-contained and its TSX uses React Native components", () => {
  const excluded = new Set(["node_modules", "dist"]);
  const violations: string[] = [];
  for (const file of scriptFiles(pluginDir, /\.[cm]?[jt]sx?$/, excluded)) {
    const label = path.relative(root, file);
    for (const specifier of relativeImports(file)) {
      const target = path.resolve(path.dirname(file), specifier);
      if (/^\.\.\/src(?:\/|$)/.test(toPosixSlashes(specifier)) || isPathWithin(target, srcDir)) {
        violations.push(label + " imports " + specifier);
      }
    }
  }
  for (const file of scriptFiles(path.join(pluginDir, "client"), /\.tsx$/, excluded)) {
    forEachNode(parseSource(file), (node) => {
      if ((!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) ||
          !ts.isIdentifier(node.tagName) || !/^[a-z]/.test(node.tagName.text)) return;
      violations.push(path.relative(root, file) + " renders <" + node.tagName.text + ">");
    });
  }
  assert.deepEqual(violations, []);
});

test("every Git and zstd execFileSync call hides its window, and zstd is bounded", () => {
  for (const name of ["git", "zstd"]) {
    const source = parseSource(path.join(srcDir, "utils", name + ".ts"));
    const named = new Set<string>();
    const namespaces = new Set<string>();
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) ||
          !["child_process", "node:child_process"].includes(node.moduleSpecifier.text)) continue;
      const { name: defaultImport, namedBindings } = node.importClause ?? {};
      if (defaultImport) namespaces.add(defaultImport.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) namespaces.add(namedBindings.name.text);
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const item of namedBindings.elements) {
          if ((item.propertyName ?? item.name).text === "execFileSync") named.add(item.name.text);
        }
      }
    }
    let checked = 0;
    forEachNode(source, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      if (!(ts.isIdentifier(callee) && named.has(callee.text)) &&
          !(ts.isPropertyAccessExpression(callee) && callee.name.text === "execFileSync" &&
            ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text))) return;
      checked++;
      const location = name + ".ts:" + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      const options = node.arguments[2];
      assert.ok(options && ts.isObjectLiteralExpression(options), location + " must set subprocess options");
      const properties = options.properties.filter(ts.isPropertyAssignment);
      const assigned = (key: string) => properties.findLast((property) =>
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === key)?.initializer;
      assert.equal(assigned("windowsHide")?.kind, ts.SyntaxKind.TrueKeyword, location + " must set windowsHide: true");
      if (name === "zstd") {
        const timeout = assigned("timeout");
        assert.ok(timeout && ts.isNumericLiteral(timeout) && Number(timeout.text) > 0, location + " must set a positive timeout");
      }
    });
    assert.ok(checked > 0, "no execFileSync calls checked in " + name + ".ts");
  }
});
