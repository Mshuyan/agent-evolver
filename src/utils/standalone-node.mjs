import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Discover an executable for the actual filesystem, not for a scheduler target.
const windowsPaths = path.sep === "\\";
const nodeExecutable = windowsPaths ? "node.exe" : "node";

/** @param {string} file */
function recordedNode(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data?.schemaVersion === 1 && typeof data.nodeExecPath === "string" ? data.nodeExecPath : undefined;
  } catch { return undefined; }
}

export function standaloneNodeEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete env[key];
  }
  return env;
}

/** @param {string} file */
function isStandaloneNode(file) {
  // Do not start a known application executable even as a probe. A plausible
  // filename alone isn't enough: prove it can run JS with no Electron/preload flags.
  const basename = path.basename(file);
  if (!path.isAbsolute(file) || (windowsPaths ? basename.toLowerCase() : basename) !== nodeExecutable) return false;
  try {
    if (!fs.statSync(file).isFile()) return false;
  } catch { return false; }
  const env = standaloneNodeEnvironment();
  for (const key of Object.keys(env)) {
    if (/^NODE_(?:OPTIONS|PATH)$/i.test(key)) delete env[key];
  }
  const probe = spawnSync(file, ["-e",
    "if(process.release.name==='node'&&!process.versions.electron)process.stdout.write(process.versions.node)",
  ], { env, encoding: "utf8", windowsHide: true, timeout: 3000 });
  return probe.status === 0 && /^\d+\.\d+\.\d+(?:[-+].+)?$/.test(probe.stdout) &&
    Number(probe.stdout.split(".")[0]) >= 24;
}

/** @param {string} evolverHome */
export function resolveStandaloneNode(evolverHome) {
  const pathEnv = Object.entries(process.env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const candidates = new Set([
    recordedNode(path.join(evolverHome, "core", "install-meta.json")),
    recordedNode(path.join(evolverHome, "private", "runtime.json")),
    ...(process.versions.electron ? [] : [process.execPath]),
    ...pathEnv.split(path.delimiter).map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
      .filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, nodeExecutable)),
  ]);
  for (const file of candidates) if (file && isStandaloneNode(file)) return file;
  throw new Error("No standalone Node.js 24 or newer could run JavaScript with Electron mode off. Install Node.js and put node on PATH, then retry.");
}
