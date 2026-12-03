import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { applyManifestRepair } from "../dist/sync/reconcile-content.js";
import { inspectRuleRemote, ruleGitEnv, validateRuleRemote } from "../dist/pack/git-transport.js";
import { reverseManifest, singleRevertedVersion } from "../dist/pack/forward-revert.js";
import { isRevertedVersion } from "../dist/pack/manifest.js";
import { resolvePaths } from "../dist/paths.js";
import { parseCandidatesYaml, patchCandidatesYaml } from "../dist/utils/yaml.js";
import type { PackManifest } from "../dist/types.js";

test("AI repair keeps independent raw fields by stable ID and cannot inject future fields", () => {
  const original = { schemaVersion: 1, packVersion: "1.0.0", updatedAt: "2026-01-01", changelogSummary: "fixture",
    coreBudget: { maxChineseChars: 100, maxPrinciples: 2, maxBytes: 1000 },
    principles: [{ id: "P-TEST-01", title: "" }], skills: [{ name: "existing", path: "skills/existing/SKILL.md", description: "keep" }] } as unknown as PackManifest;
  const local = { ...original, future: { local: true },
    principles: [{ ...original.principles[0], links: { local: 1 } }] };
  const remote = { ...original, future: { remote: true },
    principles: [{ ...original.principles[0], links: { remote: 2 } }] };
  const draft = { ...original, future: "data not owned by AI", coreBudget: { ...original.coreBudget, maxPrinciples: 4 },
    skills: [{ ...original.skills[0]!, description: "changed by AI" }],
    principles: [{ ...original.principles[0]!, title: "repaired", links: { injected: 3 } }] };
  const result = applyManifestRepair(draft, [JSON.stringify(remote), JSON.stringify(local)]) as typeof local;
  assert.deepEqual(result.future, { local: true, remote: true });
  assert.deepEqual(result.principles[0]?.links, { remote: 2, local: 1 });
  assert.equal(result.principles[0]?.title, "repaired");
  assert.equal(result.skills[0]?.description, "keep");
  assert.equal(result.coreBudget.maxPrinciples, 2);
});

test("forward manifest rollback modifies only the selected delta and rejects conflicting edits", () => {
  const parent = { packVersion: "1.0.0", principles: [{ id: "P-TEST-01", title: "before", unknown: { a: 1 } }] };
  const selected = { packVersion: "1.0.1", principles: [{ ...parent.principles[0]!, title: "selected" }] };
  const current = { packVersion: "1.0.2", principles: [{ ...selected.principles[0]!, unknown: { a: 1, b: 2 } }] };
  assert.deepEqual(reverseManifest(current, selected, parent), {
    packVersion: current.packVersion, principles: [{ id: "P-TEST-01", title: "before", unknown: { a: 1, b: 2 } }],
  });
  assert.throws(() => reverseManifest({ ...current, principles: [{ ...current.principles[0]!, title: "independent" }] },
    selected, parent), /overlaps.*title/);
  for (const version of ["1.0.1", "1.1.0", "2.0.0"]) {
    const range = singleRevertedVersion(version);
    assert.equal(isRevertedVersion(version, [range]), true);
    assert.equal(isRevertedVersion(range.after, [range]), false);
    assert.equal(isRevertedVersion(range.before, [range]), false);
  }
});

test("private YAML updates one stable ID while preserving opaque neighboring blocks and CRLF", () => {
  const raw = [
    "schemaVersion: 1", "extraRoot: { marker: keep }", "candidates:", "  - mistakeClass: first",
    "    summary: old", "    next-shape:", "      - odd: preserve", "  - mistakeClass: second",
    "    summary: untouched", "    other: [x, y]", "futureTail:", "  any: value", "",
  ].join("\r\n");
  const items = parseCandidatesYaml(raw);
  items[0]!.summary = "changed";
  const updated = patchCandidatesYaml(raw, items, (value) => value.toLowerCase());
  assert.match(updated, /summary: "changed"\r\n    next-shape:\r\n      - odd: preserve/);
  assert.match(updated, /summary: untouched\r\n    other: \[x, y\]\r\nfutureTail:/);
  assert.match(updated, /extraRoot: \{ marker: keep \}/);
  assert.deepEqual(parseCandidatesYaml(updated).map((item) => item.summary), ["changed", "untouched"]);
});

test("managed SSH settings are scoped, noninteractive and fail if trust material is missing", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "evolver-transport-unit-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const paths = resolvePaths({ homeDir: temp, evolverHome: path.join(temp, "data") });
  const modes = { https: { mode: "system" }, ssh: { mode: "managed" } } as const;
  const url = "git@example.invalid:team/rules.git";
  assert.throws(() => ruleGitEnv(url, paths, modes), /not ready/);
  const root = path.join(paths.privateDir, "git-ssh");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "id_ed25519"), "synthetic fixture only", { mode: 0o600 });
  fs.writeFileSync(path.join(root, "known_hosts"), "synthetic fixture only");
  const before = process.env.GIT_SSH_COMMAND;
  const env = ruleGitEnv(url, paths, modes);
  assert.match(env.GIT_SSH_COMMAND!, /id_ed25519.*IdentitiesOnly=yes.*BatchMode=yes.*UserKnownHostsFile=.*known_hosts.*StrictHostKeyChecking=yes/);
  assert.doesNotMatch(env.GIT_SSH_COMMAND!, /synthetic fixture/);
  assert.equal(process.env.GIT_SSH_COMMAND, before);
  assert.equal(ruleGitEnv(url, paths).GIT_SSH_COMMAND, before);
  assert.throws(() => validateRuleRemote("https://user:fake@example.invalid/repo", "main"), /must not embed credentials/);
  assert.throws(() => validateRuleRemote("ext::fake", "main"), /Invalid rule repository address/);
  assert.throws(() => validateRuleRemote(url, "main^"), /Invalid rule repository branch/);
  assert.equal(inspectRuleRemote(path.join(temp, "not-a-repo"), "main",
    { ...env, GIT_ALLOW_PROTOCOL: "file" }).status, "unreachable");
});
