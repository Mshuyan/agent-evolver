import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixture = import.meta.dirname;
const repo = path.resolve(fixture, "../../..");
export const oldRoot = path.join(fixture, "old-core");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const pin = readJson(path.join(fixture, "provenance.json"));
const run = (command, args, cwd) => execFileSync(command, args, { cwd, windowsHide: true, encoding: "utf8" }).trim();
const sha256 = (file) => {
  const raw = fs.readFileSync(file);
  const content = raw.includes(0) ? raw : Buffer.from(raw.toString("utf8").replaceAll("\r\n", "\n"), "utf8");
  return createHash("sha256").update(content).digest("hex");
};

function treeDigest(root) {
  const files = fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
  return createHash("sha256")
    .update(files.map((file) => `${sha256(path.join(root, file))}  ${file}\n`).join(""))
    .digest("hex");
}

function fingerprints(root) {
  return {
    cliSha256: sha256(path.join(root, "dist/cli.js")),
    distSha256: treeDigest(path.join(root, "dist")),
    assetsSha256: treeDigest(path.join(root, "assets")),
    packageSha256: sha256(path.join(root, "package.json")),
    lockSha256: sha256(path.join(root, "package-lock.json")),
  };
}

export function verifyOldCore() {
  assert.ok(fs.existsSync(oldRoot), "Build the pinned fixture with node test/fixtures/sync-model/old-core.mjs");
  assert.deepEqual(fingerprints(oldRoot), pin.fingerprints, "Pinned v0.10.3 output differs");
}

function build() {
  if (fs.existsSync(oldRoot)) {
    verifyOldCore();
    return pin.fingerprints;
  }
  const ref = `refs/tags/${pin.tag}`;
  assert.equal(run("git", ["rev-parse", ref], repo), pin.tagObject);
  assert.equal(run("git", ["rev-parse", `${ref}^{commit}`], repo), pin.commit);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-tag-build-"));
  try {
    const archive = path.join(temp, "source.tar");
    const source = path.join(temp, "source");
    fs.mkdirSync(source);
    run("git", ["-c", "core.autocrlf=false", "archive", "--format=tar", `--output=${archive}`, pin.commit], repo);
    run("tar", ["-xf", archive, "-C", source], temp);
    const dependencies = readJson(path.join(source, "package-lock.json")).packages;
    const installed = readJson(path.join(repo, "node_modules/.package-lock.json")).packages;
    for (const [name, locked] of Object.entries(dependencies)) {
      if (!name) continue;
      const from = path.join(repo, name);
      assert.equal(installed[name]?.integrity, locked.integrity, `${name} differs from the tag lock`);
      assert.equal(readJson(path.join(from, "package.json")).version, locked.version);
      fs.cpSync(from, path.join(source, name), { recursive: true });
    }
    run(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--newLine", "lf"], source);
    assert.equal(run(process.execPath, ["dist/cli.js", "--version"], source), pin.tag.slice(1));
    const hashes = fingerprints(source);
    assert.deepEqual(hashes, pin.fingerprints, "Rebuild differs from the pinned output");
    fs.mkdirSync(oldRoot);
    for (const name of ["dist", "assets", "package.json", "package-lock.json"]) {
      fs.cpSync(path.join(source, name), path.join(oldRoot, name), { recursive: true });
    }
    return hashes;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(build(), null, 2));
}
