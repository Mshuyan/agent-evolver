import fs from "node:fs";
import path from "node:path";
import { expandTilde, type EvolverPaths } from "../paths.js";
import { uninstallScheduler } from "../sync/scheduler.js";
import { withPackWriteLock } from "../sync/syncer.js";
import { uninstallTargets } from "../sync/targets.js";
import type { EvolverConfig } from "../types.js";

type Flags = Record<string, string | boolean>;

function deletionOptions(flags: Flags): { deleteConfig: boolean; deleteData: boolean } {
  const purge = flags.purge === true;
  if (flags["keep-config"] === true && flags["delete-config"] === true) {
    throw new Error("--keep-config cannot be combined with --delete-config");
  }
  if (flags["keep-data"] === true && flags["delete-data"] === true) {
    throw new Error("--keep-data cannot be combined with --delete-data");
  }
  if (purge && (flags["keep-config"] === true || flags["keep-data"] === true)) {
    throw new Error("--purge cannot be combined with --keep-config or --keep-data");
  }
  return { deleteConfig: purge || flags["delete-config"] === true, deleteData: purge || flags["delete-data"] === true };
}

function isSafeHome(home: string): boolean {
  const entry = fs.lstatSync(home, { throwIfNoEntry: false });
  return entry?.isDirectory() === true && !entry.isSymbolicLink();
}

export function hasUnsafeUninstallHome(home: string): boolean {
  return Boolean(fs.lstatSync(home, { throwIfNoEntry: false }) && !isSafeHome(home));
}

function safeDataDirectory(root: string, dir: string): boolean {
  if (!isSafeHome(root)) return false;
  const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!entry?.isDirectory() || entry.isSymbolicLink()) return false;
  const realRoot = fs.realpathSync(root);
  const relative = path.relative(realRoot, fs.realpathSync(dir));
  // Only a real directory under the install home, not a link or a different volume.
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative) && entry.dev === fs.statSync(realRoot).dev;
}

export function uninstallCoreState(config: EvolverConfig, paths: EvolverPaths, flags: Flags) {
  const { deleteConfig, deleteData } = deletionOptions(flags);
  const warnings: string[] = [];
  if (hasUnsafeUninstallHome(paths.evolverHome)) {
    const error = "Refusing to clean up a linked or non-directory evolver home: " + paths.evolverHome;
    return {
      ok: false, error, configRemoved: false, dataRemoved: false, removedDataPaths: [], preservedPaths: [paths.evolverHome], warnings: [error],
      removedPaths: [], cleanedFiles: [], removedUnitFiles: [], cronCleaned: false, removedPlistFiles: [], removedTasks: [],
    };
  }
  const tgt = safeDataDirectory(paths.evolverHome, paths.privateDir)
    ? withPackWriteLock(config, paths, () => uninstallTargets(paths))
    : uninstallTargets(paths);
  const sched = uninstallScheduler(paths);

  let configRemoved = false;
  const configEntry = deleteConfig && isSafeHome(paths.evolverHome)
    ? fs.lstatSync(paths.configFile, { throwIfNoEntry: false }) : undefined;
  if (deleteConfig && (configEntry?.isFile() || configEntry?.isSymbolicLink())) {
    fs.unlinkSync(paths.configFile);
    configRemoved = true;
  }
  const removedDataPaths: string[] = [];
  if (deleteData) {
    for (const dir of [paths.privateDir, paths.defaultPackRepo]) {
      if (!safeDataDirectory(paths.evolverHome, dir)) continue;
      fs.rmSync(dir, { recursive: true });
      removedDataPaths.push(dir);
    }
  }
  if (deleteConfig && deleteData && isSafeHome(paths.evolverHome) &&
      fs.readdirSync(paths.evolverHome).length === 0) fs.rmdirSync(paths.evolverHome);

  const preservedPaths = [...new Set([
    paths.configFile, paths.privateDir, paths.defaultPackRepo, expandTilde(config.pack.localRepo, paths.homeDir),
  ])].filter((entry) => fs.lstatSync(entry, { throwIfNoEntry: false }));
  return { ok: true, configRemoved, dataRemoved: removedDataPaths.length > 0, removedDataPaths, preservedPaths, warnings, ...tgt, ...sched };
}
