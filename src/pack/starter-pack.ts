import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getGlobalDenylistPatterns } from "../config.js";
import { expandTilde, type EvolverPaths } from "../paths.js";
import type { EvolverConfig } from "../types.js";
import { runGit } from "../utils/git.js";
import { lintPack } from "./lint.js";
import { readManifest } from "./manifest.js";

const VERSION = "1.0.0";
const REQUIRED_FILES = ["CORE.md", "manifest.json"];

export type SeedStarterPackResult =
  | { seeded: true; localRepo: string; version: typeof VERSION }
  | { seeded: false; reason: "already-exists"; localRepo: string; version: string };

function hasPackFiles(dir: string): boolean {
  return REQUIRED_FILES.every((file) =>
    fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile() === true);
}

function assertNoSymlinkChain(targetPath: string, ownershipError: () => Error): void {
  const target = path.resolve(targetPath);
  const tmpRoot = path.resolve(os.tmpdir());
  const within = (root: string, file: string) => {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };
  // macOS exposes system temp paths through links such as /tmp and /var.
  // Do not exempt any path below the temp root or on other platforms.
  const systemTemp = process.platform === "darwin" && within(tmpRoot, target);
  const root = path.parse(target).root;
  let current = root;
  for (const component of ["", ...path.relative(root, target).split(path.sep).filter(Boolean)]) {
    current = path.join(current, component);
    if (!(systemTemp && within(current, tmpRoot)) &&
        fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw ownershipError();
  }
}

export function resolveStarterPackDir(cliEntryPath?: string): string {
  if (cliEntryPath) {
    let dir = path.dirname(path.resolve(cliEntryPath));
    while (true) {
      const candidate = path.join(dir, "assets", "starter-pack");
      if (hasPackFiles(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const bundled = path.resolve(import.meta.dirname, "..", "..", "assets", "starter-pack");
  if (hasPackFiles(bundled)) return bundled;
  throw new Error("Bundled starter pack is missing CORE.md or manifest.json: " + bundled);
}

export function seedStarterPackIfMissing(
  config: EvolverConfig, paths: EvolverPaths, opts?: { cliEntryPath?: string },
): SeedStarterPackResult {
  const localRepo = expandTilde(config.pack.localRepo, paths.homeDir);
  const ownershipError = () => new Error("Refusing to overwrite a path not owned by the methodology pack: " + localRepo);
  assertNoSymlinkChain(localRepo, ownershipError);
  const existing = fs.lstatSync(localRepo, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw ownershipError();
    if (hasPackFiles(localRepo)) {
      return { seeded: false, reason: "already-exists", localRepo, version: readManifest(localRepo).packVersion };
    }
    throw ownershipError();
  }

  const bundled = resolveStarterPackDir(opts?.cliEntryPath);
  const parent = path.dirname(localRepo);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, ".starter-pack-"));
  let gitEnvDir: string | undefined;
  try {
    fs.cpSync(bundled, staging, { recursive: true });

    // The starter commit must not use caller configuration, templates or hooks.
    gitEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-seed-git-"));
    const emptyGitConfig = path.join(gitEnvDir, "gitconfig");
    fs.writeFileSync(emptyGitConfig, "");
    const env: NodeJS.ProcessEnv = {
      ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: "1",
      GIT_TEMPLATE_DIR: "", GIT_TERMINAL_PROMPT: "0",
    };
    for (const key of [
      "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_COUNT", "XDG_CONFIG_HOME", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
    ]) delete env[key];
    const git = (...args: string[]) =>
      runGit(["-c", "core.autocrlf=false", "-c", "core.hooksPath=.git/no-hooks", ...args], { cwd: staging, env });
    git("init", "-b", config.pack.branch);
    git("config", "--local", "user.name", "agent-evolver");
    git("config", "--local", "user.email", "agent-evolver@local");
    git("add", "--force", "--all");
    git("commit", "--no-gpg-sign", "-m", "Initial starter methodology pack v" + VERSION);
    if (config.schemaVersion !== 2) git("tag", "--no-sign", "-a", "v" + VERSION, "-m", "Starter methodology pack v" + VERSION);

    const lint = lintPack(staging, { extraDenylist: getGlobalDenylistPatterns(config), gitEnv: env });
    if (!lint.ok) throw new Error("Bundled starter pack failed lint: " +
      lint.issues.filter((issue) => issue.severity === "error").map((issue) => issue.message).join("; "));
    if (readManifest(staging).packVersion !== VERSION) throw new Error("Bundled starter pack version mismatch");

    assertNoSymlinkChain(localRepo, ownershipError);
    if (fs.lstatSync(localRepo, { throwIfNoEntry: false })) throw ownershipError();
    fs.renameSync(staging, localRepo);
    return { seeded: true, localRepo, version: VERSION };
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); }
    finally { if (gitEnvDir) fs.rmSync(gitEnvDir, { recursive: true, force: true }); }
  }
}
