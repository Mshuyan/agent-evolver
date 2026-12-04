import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { resolvePaths } from "../dist/paths.js";
import { ruleGitEnv } from "../dist/pack/git-transport.js";
import {
  clearRuleHttpsCredential, generateRuleSshKey, getRuleHttpsCredentialStatus, getRuleSshKeyStatus,
  inspectRuleSshHost, saveRuleHttpsCredential, selectRuleSshKey, trustRuleSshHost,
  type RuleCredentialRuntime,
} from "../dist/pack/rule-credentials.js";

const https = "https://vcs.invalid/team/rules.git";
const ssh = "ssh://git@vcs.invalid:2222/team/rules.git";
const managed = { https: { mode: "managed" }, ssh: { mode: "managed" } } as const;
const sample = "fixture-only opaque token / =";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evolver credential's "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return resolvePaths({ homeDir: root, evolverHome: root });
}

function helperRuntime(overrides: RuleCredentialRuntime = {}) {
  let data = "";
  const calls: Array<{ args: string[]; input?: string; env: NodeJS.ProcessEnv }> = [];
  const runtime: RuleCredentialRuntime = {
    platform: "win32", env: { GIT_TRACE: "1", GCM_TRACE: "1", GIT_SSL_NO_VERIFY: "1", GIT_ASKPASS: "unused" },
    helperInstalled: (name) => name === "manager",
    git: (args, { input, env }) => {
      calls.push({ args, input, env });
      if (args[0] === "config") return "manager";
      if (args[1] === "approve") data = input ?? "";
      if (args[1] === "reject") data = "";
      if (args[1] === "fill") {
        if (!data) throw Object.assign(new Error("git failure"), { status: 128, stderr: "terminal prompts disabled" });
        return data;
      }
      return "";
    },
    ...overrides,
  };
  return { runtime, calls };
}

test("managed HTTPS only passes the token via credential stdin and shows the username alone", (t) => {
  const paths = fixture(t);
  const { runtime, calls } = helperRuntime();
  assert.deepEqual(getRuleHttpsCredentialStatus(https, paths, runtime), { configured: false });
  assert.deepEqual(saveRuleHttpsCredential(https, paths, { username: "fixture", token: sample }, runtime),
    { configured: true, storage: "helper", username: "fixture" });
  const operations = calls.filter(({ args }) => args[0] === "credential");
  assert.match(operations.find(({ args }) => args[1] === "approve")?.input ?? "", /url=https:\/\/vcs\.invalid\/team\/rules\.git\nusername=fixture\npassword=fixture-only opaque token \/ =\n/);
  for (const { args, env } of calls) {
    assert.ok(!JSON.stringify({ args, env }).includes(sample));
    assert.notEqual(env.GIT_TRACE, "1");
    assert.notEqual(env.GCM_TRACE, "1");
    assert.equal(env.GIT_SSL_NO_VERIFY, undefined);
  }
  assert.equal(JSON.stringify(getRuleHttpsCredentialStatus(https, paths, runtime)).includes(sample), false);
  clearRuleHttpsCredential(https, paths, runtime);
  assert.equal(operations.some(({ args, input }) => args[1] === "reject" && input?.includes(sample)), false);
  assert.ok(calls.some(({ args, input }) => args[1] === "reject" && input?.includes("username=fixture") && !input.includes(sample)));
  assert.deepEqual(getRuleHttpsCredentialStatus(https, paths, runtime), { configured: false });
});

test("malformed credential fields and remote URLs are rejected before Git runs", (t) => {
  const paths = fixture(t);
  const { runtime, calls } = helperRuntime();
  const input = { username: "fixture", token: sample };
  for (const url of ["http://vcs.invalid/repo", "https://user:secret@vcs.invalid/repo", "https://vcs.invalid/a%0arepo", "https://vcs.invalid/a%00repo", "https://vcs.invalid/a?token=secret", "ext::git elsewhere"]) {
    assert.throws(() => saveRuleHttpsCredential(url, paths, input, runtime));
  }
  assert.throws(() => saveRuleHttpsCredential(https, paths, { ...input, token: "x\r\npassword=y" }, runtime));
  assert.throws(() => saveRuleHttpsCredential(https, paths, { ...input, username: "x\nprotocol=file" }, runtime));
  assert.deepEqual(calls, []);
});

test("helper errors are scrubbed and desktop Linux does not silently use plaintext", (t) => {
  const paths = fixture(t);
  const { runtime } = helperRuntime({ git: (args) => {
    if (args[0] === "config") return "manager";
    throw new Error(sample);
  } });
  assert.throws(() => saveRuleHttpsCredential(https, paths, { username: "fixture", token: sample }, runtime),
    (error: Error) => /save/i.test(error.message) && !error.message.includes(sample) && error.cause === undefined);
  const desktop = { platform: "linux", env: { DISPLAY: ":0" }, helperInstalled: () => false, git: () => "store" } as const;
  assert.throws(() => saveRuleHttpsCredential(https, paths, { username: "fixture", token: sample }, desktop), /secure Git credential helper/i);
  assert.equal(fs.existsSync(path.join(paths.privateDir, "git-credentials")), false);
});

test("managed HTTPS chooses from Git's installed secure helpers and does not change system mode", (t) => {
  const paths = fixture(t);
  const runtime = { platform: "win32", env: { GIT_SSH_COMMAND: "custom", GIT_ASKPASS: "system-askpass" },
    git: (args: string[]) => args[0] === "config" ? "store" : "credential-manager\ncredential-wincred",
  } as const;
  const managedConfig = ruleGitEnv(https, paths, managed, runtime);
  assert.ok(Object.values(managedConfig).includes("manager"));
  assert.ok(!Object.values(managedConfig).includes("store"));
  const systemConfig = ruleGitEnv(https, paths, undefined, runtime);
  assert.equal(systemConfig.GIT_ASKPASS, "system-askpass");
  assert.equal(systemConfig.GIT_SSH_COMMAND, "custom");
  assert.equal(systemConfig.GIT_CONFIG_COUNT, undefined);
});

test("headless Linux uses only its scoped fallback and rejects permissive files", { skip: process.platform !== "linux" }, (t) => {
  const paths = fixture(t);
  const { runtime } = helperRuntime({ platform: "linux", env: {}, helperInstalled: () => false });
  const store = path.join(paths.privateDir, "git-credentials");
  assert.deepEqual(saveRuleHttpsCredential(https, paths, { username: "fixture", token: sample }, runtime),
    { configured: true, storage: "private-file", username: "fixture" });
  assert.equal(fs.statSync(store).mode & 0o777, 0o600);
  assert.match(JSON.stringify(ruleGitEnv(https, paths, managed, runtime)), /store --file=/);
  fs.chmodSync(store, 0o644);
  assert.throws(() => ruleGitEnv(https, paths, managed, runtime), /0600/);
});

function key(seed: number) {
  const type = "ssh-ed25519";
  const record = Buffer.concat([Buffer.from([0, 0, 0, type.length]), Buffer.from(type), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, seed)]);
  return { line: `${type} ${record.toString("base64")}`, fingerprint: "SHA256:" + createHash("sha256").update(record).digest("base64url").replaceAll("-", "+").replaceAll("_", "/") };
}

test("SSH confirms a scanned fingerprint, scopes the trust by port and refuses changed keys", async (t) => {
  const paths = fixture(t), first = key(1), second = key(2);
  const keyPath = path.join(paths.homeDir, "local id");
  fs.writeFileSync(keyPath, "fake private key fixture", { mode: 0o600 });
  fs.writeFileSync(keyPath + ".pub", first.line + " recorded-comment\n");
  let scanned = first;
  const runtime: RuleCredentialRuntime = { command: (binary, args) => {
    if (binary === "ssh-keygen") return first.line;
    assert.equal(binary, "ssh-keyscan");
    assert.equal(args.at(-1), "vcs.invalid");
    return `untrusted-output-prefix ${scanned.line}`;
  } };
  assert.equal(selectRuleSshKey(paths, keyPath + ".pub", runtime).publicKey, first.line);
  assert.deepEqual(inspectRuleSshHost(ssh, paths, runtime), { host: "vcs.invalid", port: 2222, fingerprints: [first.fingerprint] });
  await assert.rejects(() => trustRuleSshHost(ssh, paths, undefined, runtime), /confirm/i);
  await trustRuleSshHost(ssh, paths, first.fingerprint, runtime);
  const command = ruleGitEnv(ssh, paths, managed, runtime).GIT_SSH_COMMAND ?? "";
  for (const option of ["StrictHostKeyChecking=yes", "GlobalKnownHostsFile=none", "IdentitiesOnly=yes", "local id", "known_hosts"]) assert.ok(command.includes(option));
  assert.throws(() => ruleGitEnv(ssh.replace(":2222", ":2223"), paths, managed, runtime), /host key/i);
  scanned = second;
  await assert.rejects(() => trustRuleSshHost(ssh, paths, second.fingerprint, runtime), /changed/i);
  assert.equal(ruleGitEnv(ssh, paths, managed, runtime).GIT_SSH_COMMAND, command);
  assert.equal(fs.readFileSync(keyPath, "utf8"), "fake private key fixture");
});

test("GitHub automatic trust requires the official fingerprint, never an asserted override", async (t) => {
  const paths = fixture(t), first = key(1), second = key(2);
  const source = "git@github.com:team/rules.git";
  const runtime: RuleCredentialRuntime = {
    command: () => `github.com ${first.line}`,
    githubMeta: async () => ({ ssh_key_fingerprints: { SHA256_ED25519: second.fingerprint } }),
  };
  await assert.rejects(() => trustRuleSshHost(source, paths, first.fingerprint, runtime), /official/i);
  await trustRuleSshHost(source, paths, undefined, { ...runtime,
    githubMeta: async () => ({ ssh_key_fingerprints: { SHA256_ED25519: first.fingerprint.replace("SHA256:", "") } }),
  });
});

test("SSH generation produces a dedicated ed25519 identity without replacing it", (t) => {
  const paths = fixture(t);
  const first = generateRuleSshKey(paths);
  assert.match(first.publicKey, /^ssh-ed25519 /);
  assert.match(first.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.deepEqual(getRuleSshKeyStatus(paths), first);
  assert.deepEqual(generateRuleSshKey(paths), first);
});

test("Git's shell and OpenSSH parse the managed identity and trust paths without connecting", async (t) => {
  const paths = fixture(t);
  generateRuleSshKey(paths);
  const host = key(12);
  await trustRuleSshHost(ssh, paths, host.fingerprint, { command: () => `vcs.invalid ${host.line}` });
  const env = ruleGitEnv(ssh, paths, managed, { env: {
    ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(paths.homeDir, "absent-git-config"),
  } });
  const printed = execFileSync("git", ["-c", "alias.evolver-test-ssh-config=!" + env.GIT_SSH_COMMAND + " -G vcs.invalid", "evolver-test-ssh-config"],
    { cwd: paths.homeDir, env, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(printed, /^identityfile .+evolver credential's .+id_ed25519$/m);
  assert.match(printed, /^userknownhostsfile .+evolver credential's .+known_hosts-/m);
  assert.match(printed, /^stricthostkeychecking (?:true|yes)$/m);
  assert.match(printed, /^globalknownhostsfile none$/m);
  assert.match(printed, /^batchmode yes$/m);
});

test("SSH selection accepts an encrypted OpenSSH pair and rejects a mismatched public key", (t) => {
  const paths = fixture(t);
  const privateKey = path.join(paths.homeDir, "external");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "fixture-passphrase", "-f", privateKey], { windowsHide: true });
  assert.match(selectRuleSshKey(paths, privateKey + ".pub").publicKey, /^ssh-ed25519 /);
  fs.writeFileSync(privateKey + ".pub", key(42).line);
  assert.throws(() => selectRuleSshKey(paths, privateKey + ".pub"), /does not match/);
  assert.throws(() => getRuleSshKeyStatus(paths), /identity changed/);
});

test("real Git uses an isolated store helper without accessing any host account", (t) => {
  const paths = fixture(t);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|GCM_)/i.test(key)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(paths.homeDir, "absent-git-config") });
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.DBUS_SESSION_BUS_ADDRESS;
  const runtime = { env, platform: "linux", helperInstalled: () => false } as const;
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL!, '[http "' + https + '"]\n  sslVerify = false\n  followRedirects = true\n'
    + '[credential "' + https + '"]\n  useHttpPath = false\n');
  const gitEnv = ruleGitEnv(https, paths, managed, runtime);
  const value = (name: string) => execFileSync("git", ["config", "--get-urlmatch", `http.${name}`, https],
    { env: gitEnv, windowsHide: true, encoding: "utf8" }).trim();
  assert.equal(value("sslVerify"), "true");
  assert.equal(value("followRedirects"), "false");
  assert.equal(saveRuleHttpsCredential(https, paths, { username: "fixture", token: sample + " " }, runtime).configured, true);
  assert.deepEqual(getRuleHttpsCredentialStatus(https.replace("rules.git", "other.git"), paths, runtime), { configured: false });
  assert.deepEqual(getRuleHttpsCredentialStatus(https, paths, runtime), { configured: true, storage: "private-file", username: "fixture" });
  clearRuleHttpsCredential(https, paths, runtime);
  assert.deepEqual(getRuleHttpsCredentialStatus(https, paths, runtime), { configured: false });
});
