import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/release.mjs', import.meta.url));
const json = (value) => JSON.stringify(value, null, 2) + '\n';

function fixture(t, options = {}) {
  const temp = realpathSync(tmpdir());
  const cwd = realpathSync(mkdtempSync(join(temp, 'evolver-release-test-')));
  t.after(() => {
    assert.equal(dirname(realpathSync(cwd)), temp);
    assert.match(basename(cwd), /^evolver-release-test-/);
    rmSync(cwd, { recursive: true, force: true });
  });
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, '.git', 'empty-global') };
  const git = (...args) => {
    const p = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true });
    assert.equal(p.status, 0, p.stderr || p.error?.message);
    return p.stdout.trim();
  };
  const write = (file, value) => {
    const target = join(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof value === 'string' ? value : json(value));
  };
  const read = (file) => JSON.parse(readFileSync(join(cwd, file), 'utf8'));
  const readRaw = (file) => readFileSync(join(cwd, file), 'utf8');

  git('init', '-q', '-b', 'dev');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'release-test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.hooksPath', join(cwd, '.git', 'hooks'));

  const baseVersion = options.noVersion ? '0.0.0' : '0.10.5';
  const pluginPkgVersion = options.pluginPkgVersion ?? (options.noVersion ? undefined : baseVersion);
  const tsVersion = options.tsVersion ?? baseVersion;
  const eol = options.crlf ? '\r\n' : '\n';

  write('package.json', { name: 'agent-evolver', ...(options.noVersion ? {} : { version: baseVersion }) });
  write('paseo-plugin/package.json', {
    name: 'paseo-plugin-agent-evolver',
    ...(pluginPkgVersion === undefined ? {} : { version: pluginPkgVersion }),
  });
  if (!options.noLock) {
    write('package-lock.json', {
      name: 'agent-evolver', version: baseVersion, lockfileVersion: 3,
      packages: { '': { name: 'agent-evolver', version: baseVersion }, 'node_modules/ts': { version: '5.8.0' } },
    });
    write('paseo-plugin/package-lock.json', {
      name: 'paseo-plugin-agent-evolver', version: baseVersion, lockfileVersion: 3,
      packages: { '': { name: 'paseo-plugin-agent-evolver', version: baseVersion }, 'node_modules/zod': { version: '4.4.3' } },
    });
  }
  write('paseo-plugin/paseo-plugin.json', {
    id: 'agent-evolver',
    name: 'Agent 自我进化',
    description: options.description ?? 'v0.10.4 · v0.10.5 · 在 Paseo 管理方法论订阅与进化。',
    translations: {
      en: { name: 'Agent Evolver', description: 'v0.10.5 · Manage self-evolution in Paseo.' },
      ja: { name: 'Agent Evolver' },
    },
  });
  write('paseo-plugin/shared/version.ts', options.versionTsText ?? [
    `export const pluginVersion = "${tsVersion}";`,
    'export const REPORTS_MIN_CORE = "0.10.0";',
    '',
  ].join(eol));

  git('add', '.');
  git('commit', '-qm', 'Initial fixture');
  const before = git('rev-parse', 'HEAD');
  const run = (argument) => spawnSync(process.execPath, [script, argument], { cwd, env, encoding: 'utf8', windowsHide: true });
  const unchanged = (tags = '') => {
    assert.equal(git('rev-parse', 'HEAD'), before);
    assert.equal(git('tag', '--list'), tags);
    assert.equal(git('status', '--porcelain'), '');
  };
  return { cwd, git, read, readRaw, run, unchanged };
}

test('releases all 6 managed files and annotated tag cleanly, and repeating explicit version is a no-op', (t) => {
  const { git, read, readRaw, run } = fixture(t, { crlf: true });
  const first = run('v0.11.0');
  assert.equal(first.status, 0, first.stderr);
  const commit = git('rev-parse', 'HEAD');
  assert.equal(git('cat-file', '-t', 'v0.11.0'), 'tag');
  assert.equal(git('rev-parse', 'v0.11.0^{}'), commit);
  assert.equal(git('status', '--porcelain'), '');

  assert.equal(read('package.json').version, '0.11.0');
  assert.equal(read('paseo-plugin/package.json').version, '0.11.0');

  const rootLock = read('package-lock.json');
  assert.equal(rootLock.version, '0.11.0');
  assert.equal(rootLock.packages[''].version, '0.11.0');
  assert.equal(rootLock.packages['node_modules/ts'].version, '5.8.0');

  const pluginLock = read('paseo-plugin/package-lock.json');
  assert.equal(pluginLock.version, '0.11.0');
  assert.equal(pluginLock.packages[''].version, '0.11.0');
  assert.equal(pluginLock.packages['node_modules/zod'].version, '4.4.3');

  const manifest = read('paseo-plugin/paseo-plugin.json');
  assert.equal(manifest.description, 'v0.11.0 · 在 Paseo 管理方法论订阅与进化。');
  assert.deepEqual(manifest.translations, {
    en: { name: 'Agent Evolver', description: 'v0.11.0 · Manage self-evolution in Paseo.' },
    ja: { name: 'Agent Evolver' },
  });

  assert.equal(
    readRaw('paseo-plugin/shared/version.ts'),
    'export const pluginVersion = "0.11.0";\r\nexport const REPORTS_MIN_CORE = "0.10.0";\r\n',
  );

  const tag = git('rev-parse', 'v0.11.0');
  const again = run('0.11.0');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already released/);
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('rev-parse', 'v0.11.0'), tag);
});

test('patch, minor, and major bumps synchronize all 6 managed files', (t) => {
  const { read, readRaw, run } = fixture(t);
  for (const [bump, expected] of [['patch', '0.10.6'], ['minor', '0.11.0'], ['major', '1.0.0']]) {
    const result = run(bump);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('package.json').version, expected);
    assert.equal(read('paseo-plugin/package.json').version, expected);
    assert.equal(read('package-lock.json').packages[''].version, expected);
    assert.equal(read('paseo-plugin/package-lock.json').packages[''].version, expected);
    assert.equal(read('paseo-plugin/paseo-plugin.json').description, `v${expected} · 在 Paseo 管理方法论订阅与进化。`);
    assert.match(readRaw('paseo-plugin/shared/version.ts'), new RegExp(`^export const pluginVersion = "${expected}";`, 'm'));
  }
});

test('adds a missing version without creating lockfiles', (t) => {
  const { git, read, readRaw, run } = fixture(t, { noVersion: true, noLock: true });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.0.1');
  assert.equal(read('paseo-plugin/package.json').version, '0.0.1');
  assert.match(readRaw('paseo-plugin/shared/version.ts'), /export const pluginVersion = "0\.0\.1";/);
  assert.doesNotMatch(git('ls-tree', '-r', '--name-only', 'HEAD'), /package-lock/);
});

test('rejects version drift across package.json, paseo-plugin/package.json, and version.ts without changing repo', (t) => {
  for (const overrides of [
    { pluginPkgVersion: '0.10.4' },
    { tsVersion: '0.10.4' },
    { versionTsText: 'export const REPORTS_MIN_CORE = "0.10.0";\n' },
  ]) {
    const { read, readRaw, run, unchanged } = fixture(t, overrides);
    const beforeTs = readRaw('paseo-plugin/shared/version.ts');
    const result = run('0.11.0');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /mismatch|pluginVersion/i);
    unchanged();
    assert.equal(read('package.json').version, '0.10.5');
    assert.equal(readRaw('paseo-plugin/shared/version.ts'), beforeTs);
  }
});

test('rejects invalid version, downgrade, and unrelated existing tag before making changes', (t) => {
  const { git, run, unchanged } = fixture(t);
  assert.match(run('00.11.0').stderr, /version/i);
  unchanged();
  assert.match(run('0.10.4').stderr, /older/i);
  unchanged();
  git('tag', 'v0.11.0');
  assert.match(run('0.11.0').stderr, /tag.*exists/i);
  unchanged('v0.11.0');
});

test('refuses non-dev branch, dirty worktree, and empty or prefix-only description', (t) => {
  const { cwd, git, run, unchanged } = fixture(t, { description: 'v0.10.5 ·   ' });
  git('switch', '-qc', 'main');
  assert.match(run('patch').stderr, /\bdev\b/);
  unchanged();
  git('switch', '-q', 'dev');
  const notes = join(cwd, 'notes.txt');
  writeFileSync(notes, 'keep me');
  assert.match(run('patch').stderr, /clean/i);
  assert.equal(readFileSync(notes, 'utf8'), 'keep me');
  git('add', 'notes.txt');
  git('commit', '-qm', 'Keep notes');
  const head = git('rev-parse', 'HEAD');
  assert.match(run('patch').stderr, /description/i);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('tag', '--list'), '');
  assert.equal(git('status', '--porcelain'), '');
});

test('rolls back all 6 managed files and leaves dev and tag unchanged if Git rejects publishing refs', (t) => {
  const { cwd, read, readRaw, run, unchanged } = fixture(t);
  const hookDir = join(cwd, '.git', 'hooks');
  mkdirSync(hookDir, { recursive: true });
  const hook = join(hookDir, 'reference-transaction');
  writeFileSync(hook, '#!/bin/sh\n[ "$1" != prepared ]\n');
  chmodSync(hook, 0o755);
  const result = run('0.11.0');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /reference-transaction hook|ref updates aborted by hook/i);
  unchanged();
  assert.equal(read('package.json').version, '0.10.5');
  assert.equal(read('paseo-plugin/package.json').version, '0.10.5');
  assert.equal(read('package-lock.json').packages[''].version, '0.10.5');
  assert.equal(read('paseo-plugin/package-lock.json').packages[''].version, '0.10.5');
  assert.equal(read('paseo-plugin/paseo-plugin.json').description, 'v0.10.4 · v0.10.5 · 在 Paseo 管理方法论订阅与进化。');
  assert.match(readRaw('paseo-plugin/shared/version.ts'), /export const pluginVersion = "0\.10\.5";/);
});
