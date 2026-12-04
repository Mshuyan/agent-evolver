import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import { isIP } from "node:net";
import path from "node:path";
import type { EvolverPaths } from "../paths.js";
import { writeFileAtomic } from "../utils/fs.js";
import { runGit } from "../utils/git.js";
import { detectRemoteProtocol } from "./push-check.js";

export interface RuleCredentialRuntime {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  git?: (args: string[], opts: { env: NodeJS.ProcessEnv; input?: string }) => string;
  helperInstalled?: (name: string) => boolean;
  command?: (binary: string, args: string[]) => string;
  githubMeta?: () => Promise<unknown>;
}

const control = /[\u0000-\u001f\u007f]/;
const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{43}$/;
const platform = (runtime?: RuleCredentialRuntime) => runtime?.platform ?? process.platform;
const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export function validateRuleAddress(source: string): void {
  if (!source.trim() || source.startsWith("-") || control.test(source) || /^\w[\w-]*::/.test(source)) {
    throw new Error("Invalid rule repository address");
  }
  if (source.includes("://")) {
    let url: URL;
    try { url = new URL(source); } catch { throw new Error("Invalid rule repository URL"); }
    if (!["https:", "http:", "ssh:", "file:"].includes(url.protocol) || url.password ||
        (/^https?:$/.test(url.protocol) && url.username) || url.search || url.hash) {
      throw new Error("Rule repository URL must not embed credentials, query parameters or fragments");
    }
  }
}

export function ruleCredentialEnv(runtime?: RuleCredentialRuntime): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(runtime?.env ?? process.env), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" };
  for (const key of Object.keys(env)) {
    if (/^(?:GIT_TRACE|GCM_TRACE)|^(?:GIT_CURL_VERBOSE|GIT_SSL_NO_VERIFY|GIT_ASKPASS|SSH_ASKPASS|GIT_CONFIG_PARAMETERS)$/i.test(key)) delete env[key];
  }
  // GIT_TRACE2_* otherwise also consult the user's persistent trace targets.
  Object.assign(env, { GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0" });
  return env;
}

function configureGit(env: NodeJS.ProcessEnv, pairs: Array<[string, string]>): void {
  let index = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("Invalid Git process configuration");
  for (const [name, value] of pairs) {
    env["GIT_CONFIG_KEY_" + index] = name;
    env["GIT_CONFIG_VALUE_" + index++] = value;
  }
  env.GIT_CONFIG_COUNT = String(index);
}

function fileStat(file: string, privateMode?: number): fs.Stats | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || (privateMode !== undefined && process.platform !== "win32" &&
      ((stat.mode & 0o777) !== privateMode || stat.uid !== process.getuid?.()))) {
    throw new Error(privateMode === 0o600 ? "Managed Git credential file must be an owned regular file with mode 0600" : "Invalid managed Git credential file");
  }
  return stat;
}

function checkDirectory(dir: string, privateOnly = false): boolean {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || (process.platform !== "win32" &&
    ((stat.mode & (privateOnly ? 0o077 : 0o022)) !== 0 || stat.uid !== process.getuid?.()))) {
    throw new Error("Managed Git credentials require an owned, non-shared directory");
  }
  return true;
}

function sshRoot(paths: EvolverPaths, create = false): string {
  const root = path.join(paths.privateDir, "git-ssh");
  if (create) fs.mkdirSync(paths.privateDir, { recursive: true, mode: 0o700 });
  checkDirectory(paths.privateDir);
  if (create) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  checkDirectory(root, true);
  return root;
}

function knownHelper(name: string, env: NodeJS.ProcessEnv, runtime?: RuleCredentialRuntime): boolean {
  if (runtime?.helperInstalled) return runtime.helperInstalled(name);
  const git = runtime?.git ?? runGit;
  try { return git(["--list-cmds=main,others"], { env }).split(/\s+/).includes(`credential-${name}`); }
  catch { /* Support older Git without --list-cmds. */ }
  let execPath = "";
  try { execPath = git(["--exec-path"], { env }); } catch { return false; }
  const candidates = [execPath, ...(env.PATH ?? env.Path ?? "").split(path.delimiter)].filter((dir) => path.isAbsolute(dir));
  const names = platform(runtime) === "win32" ? [`git-credential-${name}.exe`, `git-credential-${name}`] : [`git-credential-${name}`];
  return candidates.some((dir) => names.some((file) => {
    try { fs.accessSync(path.join(dir, file), fs.constants.X_OK); return fs.statSync(path.join(dir, file)).isFile(); }
    catch { return false; }
  }));
}

function getGitConfig(key: string, source: string, env: NodeJS.ProcessEnv, runtime?: RuleCredentialRuntime): string {
  try { return (runtime?.git ?? runGit)(["config", "--get-urlmatch", key, source], { env }); }
  catch (error) {
    if ((error as { status?: number }).status === 1) return "";
    throw new Error("Cannot determine the configured Git credential helper");
  }
}

type HttpsStorage = "helper" | "private-file";
export type RuleHttpsCredentialStatus = { configured: false } | { configured: true; storage: HttpsStorage; username: string };

function httpsContext(source: string): string {
  validateRuleAddress(source);
  if (!/^https:\/\//i.test(source) || source.trim() !== source || source.includes("\\")) {
    throw new Error("Managed HTTPS credentials require an HTTPS repository URL");
  }
  const url = new URL(source);
  let repoPath: string;
  try { repoPath = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, ""); } catch { throw new Error("Invalid HTTPS repository path"); }
  if (!url.host || !repoPath || control.test(repoPath)) throw new Error("Invalid HTTPS repository path");
  // Git's own URL parser defines the exact host/path identity used both during
  // clone/fetch/push and when invoking credential helpers directly.
  return `url=${source}\n`;
}

export function managedHttpsTransport(source: string, paths: EvolverPaths, runtime?: RuleCredentialRuntime,
    create = false): { env: NodeJS.ProcessEnv; storage?: HttpsStorage } {
  httpsContext(source);
  const env = ruleCredentialEnv(runtime);
  const os = platform(runtime);
  const configured = getGitConfig("credential.helper", source, env, runtime);
  const desktop = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.DBUS_SESSION_BUS_ADDRESS);
  const gcmStore = os === "linux" ? env.GCM_CREDENTIAL_STORE ?? getGitConfig("credential.credentialStore", source, env, runtime) : "";
  const helpers = os === "win32" ? ["manager", "manager-core", "wincred"] : os === "darwin" ? ["osxkeychain", "manager", "manager-core"] :
    os === "linux" ? [...(desktop ? ["libsecret"] : []), ...(/^(?:gpg|secretservice)$/i.test(gcmStore) ? ["manager", "manager-core"] : [])] : [];
  const helper = Array.from(new Set([...helpers.filter((name) => configured === name), ...helpers]))
    .find((name) => knownHelper(name, env, runtime));
  const url = new URL(source).href;
  const pairs: Array<[string, string]> = [["credential.helper", ""], ["credential.useHttpPath", "true"], [`credential.${url}.useHttpPath`, "true"],
    ["core.askPass", ""], [`http.${url}.sslVerify`, "true"], [`http.${url}.followRedirects`, "false"]];
  let storage: HttpsStorage | undefined;
  if (helper) {
    if (os === "win32") env.GCM_CREDENTIAL_STORE = "wincredman";
    if (os === "darwin") env.GCM_CREDENTIAL_STORE = "keychain";
    pairs.push(["credential.helper", helper]);
    storage = "helper";
  } else if (os === "linux" && !desktop && !/^(?:gpg|secretservice)$/i.test(gcmStore)) {
    const store = path.join(paths.privateDir, "git-credentials");
    if (create) fs.mkdirSync(paths.privateDir, { recursive: true, mode: 0o700 });
    checkDirectory(paths.privateDir);
    if (create && !fileStat(store, 0o600)) {
      try { fs.writeFileSync(store, "", { flag: "wx", mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    if (fileStat(store, 0o600)) {
      if (control.test(store)) throw new Error("Invalid HTTPS credential store path");
      pairs.push(["credential.helper", "store --file=" + shellWord(store)]);
      storage = "private-file";
    }
  }
  configureGit(env, pairs);
  return { env, storage };
}

function credentialField(value: string): boolean {
  return typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value) <= 16_384 && !control.test(value);
}

function credentialGit(args: string[], opts: { env: NodeJS.ProcessEnv; input?: string }): string {
  return execFileSync("git", args, { ...opts, stdio: ["pipe", "pipe", "pipe"], encoding: "utf8",
    timeout: 15_000, maxBuffer: 128 * 1024, windowsHide: true });
}

function authFields(output: string): { username: string; password: string } | undefined {
  const fields = new Map(output.split("\n").filter((line) => line.includes("=")).map((line) => {
    const separator = line.indexOf("=");
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
  const username = fields.get("username"), password = fields.get("password");
  return username && password && credentialField(username) && !control.test(password) ? { username, password } : undefined;
}

function credentialFill(context: string, env: NodeJS.ProcessEnv, runtime?: RuleCredentialRuntime) {
  try { return authFields((runtime?.git ?? credentialGit)(["credential", "fill"], { env, input: context + "\n" })); }
  catch (error) {
    if (/terminal prompts disabled|could not read (?:username|password)/i.test(String((error as { stderr?: unknown }).stderr ?? ""))) return undefined;
    throw new Error("Cannot read managed HTTPS credential status");
  }
}

export function getRuleHttpsCredentialStatus(source: string, paths: EvolverPaths, runtime?: RuleCredentialRuntime): RuleHttpsCredentialStatus {
  const context = httpsContext(source);
  const { env, storage } = managedHttpsTransport(source, paths, runtime);
  if (!storage) return { configured: false };
  const stored = credentialFill(context, env, runtime);
  return stored ? { configured: true, storage, username: stored.username } : { configured: false };
}

export function saveRuleHttpsCredential(source: string, paths: EvolverPaths, input: { username: string; token: string },
    runtime?: RuleCredentialRuntime): Extract<RuleHttpsCredentialStatus, { configured: true }> {
  const context = httpsContext(source);
  if (!credentialField(input.username) || !credentialField(input.token)) throw new Error("Invalid HTTPS credential fields");
  const { env, storage } = managedHttpsTransport(source, paths, runtime, true);
  if (!storage) throw new Error("No secure Git credential helper is available; configure one or use SSH");
  const account = context + `username=${input.username}\n`;
  try {
    (runtime?.git ?? credentialGit)(["credential", "approve"], { env, input: account + `password=${input.token}\n\n` });
    const stored = credentialFill(account, env, runtime);
    if (stored?.username !== input.username || stored.password !== input.token) throw new Error();
  } catch { throw new Error("Cannot save managed HTTPS credential in the selected Git credential store"); }
  return { configured: true, storage, username: input.username };
}

export function clearRuleHttpsCredential(source: string, paths: EvolverPaths, runtime?: RuleCredentialRuntime): void {
  const context = httpsContext(source);
  const { env, storage } = managedHttpsTransport(source, paths, runtime);
  if (!storage) return;
  try {
    const stored = credentialFill(context, env, runtime);
    if (!stored) return;
    const account = context + `username=${stored.username}\n`;
    (runtime?.git ?? credentialGit)(["credential", "reject"], { env, input: account + "\n" });
    if (credentialFill(account, env, runtime)) throw new Error();
  } catch { throw new Error("Cannot clear managed HTTPS credential in the selected Git credential store"); }
}

interface SshDestination { host: string; port: number; }
function sshDestination(source: string): SshDestination {
  validateRuleAddress(source);
  let host = "", username = "", port = 22;
  if (/^ssh:\/\//i.test(source)) {
    const url = new URL(source);
    host = url.hostname;
    username = url.username;
    if (url.port) port = Number(url.port);
  } else {
    const match = /^(?:([A-Za-z0-9_.-]+)@)?(\[[^\]]+\]|[^:/\\\s@]+):([^:].*)$/.exec(source);
    if (match) [, username = "", host = ""] = match;
  }
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  const validHost = isIP(host) || /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/.test(host);
  if (!validHost || (username && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(username)) ||
      source !== source.trim() || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid managed SSH repository address");
  return { host, port };
}

function knownHostsFile(paths: EvolverPaths, target: SshDestination): string {
  const hostId = createHash("sha256").update(`${target.host}:${target.port}`).digest("hex").slice(0, 24);
  return path.join(sshRoot(paths), `known_hosts-${hostId}`);
}

export interface RuleSshKeyStatus { publicKey: string; fingerprint: string; }
function sshKey(line: string): RuleSshKeyStatus | undefined {
  const [type, encoded] = line.trim().split(/\s+/);
  if (!type || !encoded || !/^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$/.test(type) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
  const data = Buffer.from(encoded, "base64");
  if (data.length <= 4 + type.length || data.readUInt32BE(0) !== type.length || data.subarray(4, 4 + type.length).toString() !== type ||
      data.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) return undefined;
  const fingerprint = "SHA256:" + createHash("sha256").update(data).digest("base64").replace(/=+$/, "");
  return { publicKey: `${type} ${encoded}`, fingerprint };
}

function sshCommand(binary: string, args: string[], runtime?: RuleCredentialRuntime): string {
  if (runtime?.command) return runtime.command(binary, args);
  return execFileSync(binary, args, { env: ruleCredentialEnv(runtime), stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
    timeout: 15_000, maxBuffer: 128 * 1024, windowsHide: true });
}

function localIdentityPath(value: string): string {
  if (!path.isAbsolute(value) || control.test(value) || /%|"|\$\{/.test(value)) throw new Error("Invalid managed SSH file path");
  return value;
}

function identityStatus(privateKey: string): RuleSshKeyStatus {
  const privateStat = fileStat(localIdentityPath(privateKey));
  const pub = privateKey + ".pub";
  const pubStat = fileStat(pub);
  if (!privateStat || !pubStat || pubStat.size > 32_768 ||
      (process.platform !== "win32" && ((privateStat.mode & 0o077) !== 0 || privateStat.uid !== process.getuid?.()))) {
    throw new Error("Managed SSH requires a private key and its matching public key file");
  }
  const parsed = sshKey(fs.readFileSync(pub, "utf8"));
  if (!parsed) throw new Error("Invalid SSH public key file");
  return parsed;
}

function selectedIdentity(paths: EvolverPaths): { privateKey: string; status: RuleSshKeyStatus } | undefined {
  const root = sshRoot(paths);
  const selected = path.join(root, "selected-key");
  const selection = fileStat(selected);
  if (!selection) return undefined;
  if (selection.size > 32_768) throw new Error("Invalid managed SSH key selection");
  const record = fs.readFileSync(selected, "utf8").split("\n");
  const privateKey = localIdentityPath(record[0] ?? "");
  const status = identityStatus(privateKey);
  if (status.fingerprint !== record[1]) throw new Error("Managed SSH identity changed; select the key again");
  return { privateKey, status };
}

function saveSelection(paths: EvolverPaths, privateKey: string, status: RuleSshKeyStatus): void {
  const selection = path.join(sshRoot(paths, true), "selected-key");
  fileStat(selection);
  writeFileAtomic(selection, `${privateKey}\n${status.fingerprint}\n`);
}

export function getRuleSshKeyStatus(paths: EvolverPaths): RuleSshKeyStatus | undefined {
  return selectedIdentity(paths)?.status;
}

export function selectRuleSshKey(paths: EvolverPaths, publicKeyPath: string, runtime?: RuleCredentialRuntime): RuleSshKeyStatus {
  if (!publicKeyPath.endsWith(".pub")) throw new Error("Select the existing SSH public key file (.pub)");
  const privateKey = localIdentityPath(publicKeyPath.slice(0, -4));
  const status = identityStatus(privateKey);
  let fingerprint: string | undefined;
  try { fingerprint = sshKey(sshCommand("ssh-keygen", ["-y", "-P", "", "-f", privateKey], runtime))?.fingerprint; }
  catch { fingerprint = encryptedOpenSshPublicFingerprint(privateKey); }
  if (fingerprint !== status.fingerprint) throw new Error("The selected SSH public key does not match its private key or could not be verified");
  saveSelection(paths, privateKey, status);
  return status;
}

/** OpenSSH stores the public record before the encrypted private section. */
function encryptedOpenSshPublicFingerprint(file: string): string | undefined {
  const buffer = Buffer.alloc(4096);
  const fd = fs.openSync(file, "r");
  let decoded: Buffer | undefined;
  try {
    const prefix = buffer.toString("ascii", 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
    const header = /^-----BEGIN OPENSSH PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)/.exec(prefix)?.[1];
    if (!header) return undefined;
    const magic = "openssh-key-v1\0";
    decoded = Buffer.from(header, "base64");
    if (decoded.toString("ascii", 0, magic.length) !== magic) return undefined;
    let offset = magic.length;
    const field = () => {
      const size = decoded!.readUInt32BE(offset);
      offset += 4;
      if (size > decoded!.length - offset) throw new Error();
      const value = decoded!.subarray(offset, offset + size);
      offset += size;
      return value;
    };
    if (field().toString() === "none") return undefined;
    field(); // KDF identifier.
    field(); // KDF options.
    if (decoded.readUInt32BE(offset) !== 1) return undefined;
    offset += 4;
    const publicRecord = field();
    const type = publicRecord.toString("ascii", 4, 4 + publicRecord.readUInt32BE(0));
    return sshKey(`${type} ${publicRecord.toString("base64")}`)?.fingerprint;
  } catch { return undefined; }
  finally { fs.closeSync(fd); buffer.fill(0); decoded?.fill(0); }
}

export function generateRuleSshKey(paths: EvolverPaths, runtime?: RuleCredentialRuntime): RuleSshKeyStatus {
  const root = sshRoot(paths, true);
  const generated = path.join(root, "generated");
  const dedicated = path.join(generated, "id_ed25519");
  if (!checkDirectory(generated, true)) {
    const tmp = fs.mkdtempSync(path.join(root, ".generate-"));
    const key = path.join(tmp, "id_ed25519");
    try {
      sshCommand("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "agent-evolver-rules", "-f", key], runtime);
      if (!identityStatus(key).publicKey.startsWith("ssh-ed25519 ")) throw new Error();
      try { fs.renameSync(tmp, generated); }
      catch (error) { if (!checkDirectory(generated, true)) throw error; }
    } catch { throw new Error("Cannot generate the dedicated rule repository SSH key"); }
    finally {
      if (fs.existsSync(tmp)) {
        fs.rmSync(key, { force: true });
        fs.rmSync(key + ".pub", { force: true });
        fs.rmdirSync(tmp);
      }
    }
  }
  const status = identityStatus(dedicated);
  if (!status.publicKey.startsWith("ssh-ed25519 ")) throw new Error("Invalid dedicated rule repository SSH key");
  saveSelection(paths, dedicated, status);
  return status;
}

function scanHost(target: SshDestination, runtime?: RuleCredentialRuntime): RuleSshKeyStatus[] {
  let result: string;
  try { result = sshCommand("ssh-keyscan", ["-T", "5", "-t", "ed25519,ecdsa,rsa", "-p", String(target.port), target.host], runtime); }
  catch { throw new Error("Cannot read SSH host keys for the rule repository"); }
  const keys = new Map<string, RuleSshKeyStatus>();
  for (const line of result.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const key = sshKey(line.trim().split(/\s+/).slice(1).join(" "));
    if (key) keys.set(key.fingerprint, key);
  }
  if (!keys.size) throw new Error("No valid SSH host key was returned for the rule repository");
  return [...keys.values()];
}

export function inspectRuleSshHost(source: string, _paths: EvolverPaths, runtime?: RuleCredentialRuntime) {
  const target = sshDestination(source);
  return { ...target, fingerprints: scanHost(target, runtime).map(({ fingerprint }) => fingerprint) };
}

function fetchGithubMeta(): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = https.get("https://api.github.com/meta", { rejectUnauthorized: true, signal: AbortSignal.timeout(8000),
      headers: { Accept: "application/vnd.github+json", "User-Agent": "agent-evolver" } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error()); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) req.destroy(new Error());
        else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error()); }
      });
    });
    req.on("error", reject);
  });
}

// Published deployment pins, scoped to gitlab.com:22.
// https://docs.gitlab.com/user/gitlab_com/#ssh-host-keys-fingerprints
const gitlabKeys = {
  "ssh-ed25519": "SHA256:eUXGGm1YGsMAS7vkcx6JOJdOGHPem5gQp4taiCfCLB8",
  "ecdsa-sha2-nistp256": "SHA256:HbW3g8zUjNSksFbqTiUWPWg2Bq1x8xdGUrliXFzSnUw",
  "ssh-rsa": "SHA256:ROQFvPThGrW4RuWLoL9tq9I9zJ42fK4XywyRtbOz/EQ",
};

export async function trustRuleSshHost(source: string, paths: EvolverPaths, confirmedFingerprint?: string,
    runtime?: RuleCredentialRuntime): Promise<{ host: string; port: number; fingerprint: string }> {
  const target = sshDestination(source);
  const offered = scanHost(target, runtime);
  if (confirmedFingerprint !== undefined && !fingerprintPattern.test(confirmedFingerprint)) throw new Error("Invalid SSH host fingerprint");
  const known = knownHostsFile(paths, target);
  const existing = fileStat(known, 0o600);
  if (existing) {
    const pinned = sshKey(fs.readFileSync(known, "utf8").trim().split(/\s+/).slice(1).join(" "));
    if (pinned && offered.some((key) => key.fingerprint === pinned.fingerprint) &&
      (confirmedFingerprint === undefined || confirmedFingerprint === pinned.fingerprint)) return { ...target, fingerprint: pinned.fingerprint };
    throw new Error("Managed SSH host key has changed; existing trust was not overwritten");
  }
  let isOfficial = false;
  let pins: Record<string, string> = {};
  if (target.port === 22 && target.host === "github.com") {
    isOfficial = true;
    try {
      const meta = await (runtime?.githubMeta ?? fetchGithubMeta)() as { ssh_key_fingerprints?: Record<string, unknown> };
      for (const [key, field] of Object.entries({ "ssh-ed25519": "SHA256_ED25519", "ecdsa-sha2-nistp256": "SHA256_ECDSA", "ssh-rsa": "SHA256_RSA" })) {
        const value = meta.ssh_key_fingerprints?.[field];
        if (typeof value === "string") pins[key] = value.startsWith("SHA256:") ? value : `SHA256:${value}`;
      }
    } catch { throw new Error("Cannot verify the official GitHub SSH host fingerprints"); }
  } else if (target.port === 22 && target.host === "gitlab.com") {
    isOfficial = true;
    pins = gitlabKeys;
  }
  if (!isOfficial && confirmedFingerprint === undefined) throw new Error("Confirm the SSH host fingerprint with the repository administrator");
  const match = offered.find((key) => (confirmedFingerprint === undefined || key.fingerprint === confirmedFingerprint) &&
    (!isOfficial || pins[key.publicKey.split(" ")[0]!] === key.fingerprint));
  if (!match) throw new Error(isOfficial ? "SSH host key does not match the official published fingerprint" : "Confirmed SSH host fingerprint does not match the current server");
  sshRoot(paths, true);
  const address = target.port === 22 ? target.host : `[${target.host}]:${target.port}`;
  try { fs.writeFileSync(known, `${address} ${match.publicKey}\n`, { flag: "wx", mode: 0o600 }); }
  catch { throw new Error("Could not save SSH host trust without overwriting an existing record"); }
  return { ...target, fingerprint: match.fingerprint };
}

export function managedSshCommand(source: string, paths: EvolverPaths): string {
  const host = sshDestination(source);
  const known = localIdentityPath(knownHostsFile(paths, host));
  if (!fileStat(known, 0o600)) throw new Error("Managed SSH host key has not been verified");
  const key = selectedIdentity(paths)?.privateKey;
  if (!key) throw new Error("Managed SSH identity is not configured");
  const asSshPath = (file: string) => process.platform === "win32" ? file.replaceAll("\\", "/") : file;
  return ["ssh", "-F", "none", "-i", shellWord(asSshPath(key)), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
    "-o", shellWord(`UserKnownHostsFile="${asSshPath(known)}"`), "-o", "StrictHostKeyChecking=yes", "-o", "GlobalKnownHostsFile=none"].join(" ");
}
