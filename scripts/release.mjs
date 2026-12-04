import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const DEV = 'refs/heads/dev';
const PACKAGE = 'package.json';
const LOCK = 'package-lock.json';
const PLUGIN_PACKAGE = 'paseo-plugin/package.json';
const PLUGIN_LOCK = 'paseo-plugin/package-lock.json';
const PLUGIN_MANIFEST = 'paseo-plugin/paseo-plugin.json';
const PLUGIN_VERSION_TS = 'paseo-plugin/shared/version.ts';

const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const oldPrefix = /^(?:v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\s*·\s*)+/i;
const pluginVersionDecl = /^([ \t]*export[ \t]+const[ \t]+pluginVersion[ \t]*=[ \t]*)(["'])([^"'\r\n]+)\2([ \t]*;?[ \t]*)(?=\r?$)/gm;
const bumps = ['major', 'minor', 'patch'];
let cwd = process.cwd();

function git(args, { input, env = process.env, trim = true } = {}) {
  const result = spawnSync('git', args, { cwd, env, input, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('git ' + args[0] + ' failed: ' + (result.stderr || result.stdout || result.signal).trim());
  }
  return trim ? result.stdout.trimEnd() : result.stdout;
}

function readBlob(commit, name) {
  return git(['cat-file', '-p', commit + ':' + name], { trim: false });
}

function hasPath(commit, name) {
  return git(['ls-tree', '--name-only', commit, '--', name]) === name;
}

function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be a JSON object');
  }
  return value;
}

function readJson(commit, name) {
  let value;
  try {
    value = JSON.parse(readBlob(commit, name).replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error('Cannot read ' + name + ': ' + error.message);
  }
  return requireObject(value, name);
}

function formatJson(doc) {
  return JSON.stringify(doc, null, 2) + '\n';
}

function readVersionTs(commit) {
  if (!hasPath(commit, PLUGIN_VERSION_TS)) {
    throw new Error('Missing ' + PLUGIN_VERSION_TS);
  }
  const raw = readBlob(commit, PLUGIN_VERSION_TS);
  const matches = [...raw.matchAll(pluginVersionDecl)];
  if (matches.length !== 1) {
    throw new Error(PLUGIN_VERSION_TS + ' must contain exactly one export const pluginVersion declaration');
  }
  const match = matches[0];
  const current = match[3];
  return {
    raw,
    version: current,
    render(nextVersion) {
      return raw.slice(0, match.index) + match[1] + match[2] + nextVersion + match[2] + match[4] +
        raw.slice(match.index + match[0].length);
    },
  };
}

function tagFields(ref) {
  return git(['for-each-ref', '--format=%(objecttype) %(objectname) %(*objectname)', ref]).split(' ');
}

function versionParts(value, label = 'version') {
  if (typeof value !== 'string' || !stableVersion.test(value)) {
    throw new Error('Expected a stable ' + label + ' X.Y.Z, got ' + JSON.stringify(value));
  }
  return value.split('.').map(BigInt);
}

function targetVersion(current, input) {
  const parts = versionParts(current ?? '0.0.0');
  const bump = bumps.indexOf(input);
  if (bump !== -1) {
    parts[bump] += 1n;
    return parts.map((value, index) => index > bump ? '0' : value.toString()).join('.');
  }
  const next = input.replace(/^v/, '');
  const firstDifferent = versionParts(next).map((n, index) => n - parts[index]).find((n) => n !== 0n);
  if (firstDifferent < 0n) throw new Error('Target version is older than current version');
  return next;
}

function prefixDescription(doc, version, label) {
  if (typeof doc.description !== 'string') throw new Error(label + '.description must be a string');
  const original = doc.description.trim().replace(oldPrefix, '').trim();
  if (!original) throw new Error(label + '.description must contain a description after the version');
  doc.description = 'v' + version + ' · ' + original;
}

function updateLockfile(base, lockPath, version, edits) {
  if (!hasPath(base, lockPath)) return;
  const lock = readJson(base, lockPath);
  lock.version = version;
  if (Object.hasOwn(lock, 'packages')) {
    const packages = requireObject(lock.packages, lockPath + '.packages');
    requireObject(packages[''], lockPath + '.packages[""]').version = version;
  }
  edits.push({ file: lockPath, kind: 'json', value: lock });
}

function resolveBaselineVersion(pkg, pluginPkg, versionTs) {
  const rootVer = pkg.version;
  const pluginVer = pluginPkg.version;
  const tsVer = versionTs.version;
  versionParts(tsVer, PLUGIN_VERSION_TS + ' pluginVersion');
  if (rootVer !== undefined) {
    versionParts(rootVer, PACKAGE + '.version');
    if (pluginVer !== rootVer || tsVer !== rootVer) {
      throw new Error('Version mismatch across package.json (' + rootVer + '), ' + PLUGIN_PACKAGE +
        ' (' + JSON.stringify(pluginVer) + '), and ' + PLUGIN_VERSION_TS + ' (' + tsVer + ')');
    }
    return rootVer;
  }
  if (pluginVer !== undefined) {
    versionParts(pluginVer, PLUGIN_PACKAGE + '.version');
    throw new Error('Version mismatch: ' + PLUGIN_PACKAGE + ' has version ' + pluginVer + ' while ' + PACKAGE + ' has none');
  }
  if (tsVer !== '0.0.0') {
    throw new Error('Version mismatch: ' + PLUGIN_VERSION_TS + ' has version ' + tsVer + ' while ' + PACKAGE + ' and ' + PLUGIN_PACKAGE + ' have none');
  }
  return undefined;
}

function prepareMetadata(base, input) {
  const pkg = readJson(base, PACKAGE);
  const pluginPkg = readJson(base, PLUGIN_PACKAGE);
  const versionTs = readVersionTs(base);
  const current = resolveBaselineVersion(pkg, pluginPkg, versionTs);
  const version = targetVersion(current, input);

  const manifest = readJson(base, PLUGIN_MANIFEST);
  prefixDescription(manifest, version, PLUGIN_MANIFEST);
  if (Object.hasOwn(manifest, 'translations')) {
    for (const [locale, doc] of Object.entries(requireObject(manifest.translations, 'translations'))) {
      const label = 'translations.' + locale;
      requireObject(doc, label);
      if (Object.hasOwn(doc, 'description')) prefixDescription(doc, version, label);
    }
  }

  pkg.version = version;
  pluginPkg.version = version;
  const edits = [
    { file: PACKAGE, kind: 'json', value: pkg },
    { file: PLUGIN_PACKAGE, kind: 'json', value: pluginPkg },
    { file: PLUGIN_MANIFEST, kind: 'json', value: manifest },
    { file: PLUGIN_VERSION_TS, kind: 'text', value: versionTs.render(version) },
  ];
  updateLockfile(base, LOCK, version, edits);
  updateLockfile(base, PLUGIN_LOCK, version, edits);
  return { version, current, edits };
}

function createTree(base, edits) {
  // Build and validate the release tree without staging anything in the caller's index.
  const temp = mkdtempSync(join(tmpdir(), 'evolver-release-index-'));
  const index = join(temp, 'index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    git(['read-tree', base], { env });
    for (const edit of edits) {
      const mode = git(['ls-tree', base, '--', edit.file]).split(' ')[0];
      if (mode !== '100644' && mode !== '100755') throw new Error('Expected a tracked regular file: ' + edit.file);
      const content = edit.kind === 'json' ? formatJson(edit.value) : edit.value;
      const blob = git(['hash-object', '-w', '--stdin', '--path=' + edit.file], { input: content });
      git(['update-index', '--cacheinfo', mode + ',' + blob + ',' + edit.file], { env });
    }
    return git(['write-tree'], { env });
  } finally {
    if (existsSync(index)) unlinkSync(index);
    rmdirSync(temp);
  }
}

function requireCleanDev() {
  if (git(['branch', '--show-current']) !== 'dev') throw new Error('Run from branch dev');
  for (const state of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']) {
    if (existsSync(resolve(cwd, git(['rev-parse', '--git-path', state])))) {
      throw new Error('Finish the in-progress Git operation before releasing: ' + state);
    }
  }
  if (git(['status', '--porcelain=v1', '--untracked-files=normal'])) {
    throw new Error('A clean worktree and index are required');
  }
}

function publishLocalRefs(base, commit, tagRef, tagObject) {
  // Apply only the checked fast-forward. The branch and tag then move in one ref transaction.
  requireCleanDev();
  if (git(['rev-parse', 'HEAD']) !== base) throw new Error('dev moved while preparing the release');
  git(['read-tree', '-m', '-u', base, commit]);
  try {
    git(['update-ref', '--stdin'], {
      input: ['start', 'update ' + DEV + ' ' + commit + ' ' + base,
        'create ' + tagRef + ' ' + tagObject, 'prepare', 'commit', ''].join('\n'),
    });
  } catch (error) {
    // Git's two-tree update refuses to overwrite intervening worktree changes.
    if (git(['branch', '--show-current']) !== 'dev' || git(['rev-parse', 'HEAD']) !== base) {
      throw new Error(error.message + '\nRepository changed concurrently; inspect its state before retrying.');
    }
    try {
      git(['read-tree', '-m', '-u', commit, base]);
    } catch (rollbackError) {
      throw new Error(error.message + '\nRollback failed: ' + rollbackError.message);
    }
    throw error;
  }
}

function release(input) {
  if (process.env.GIT_INDEX_FILE) throw new Error('Unset GIT_INDEX_FILE before releasing');
  cwd = git(['rev-parse', '--show-toplevel']);
  requireCleanDev();
  const base = git(['rev-parse', 'HEAD']);
  const { version, current, edits } = prepareMetadata(base, input);
  const tag = 'v' + version;
  const tagRef = 'refs/tags/' + tag;
  const [existingType, , existingCommit] = tagFields(tagRef);
  if (existingType) {
    const metadataMatches = edits.every((edit) => edit.kind === 'json'
      ? JSON.stringify(readJson(base, edit.file)) === JSON.stringify(edit.value)
      : readBlob(base, edit.file) === edit.value);
    if (current === version && metadataMatches && existingType === 'tag' && existingCommit === base) {
      console.log(tag + ' already released at ' + base + ' (no changes)');
      return;
    }
    throw new Error('Tag ' + tag + ' already exists without a matching release at HEAD');
  }
  if (version === current) throw new Error('This version is already in package.json without a matching release tag');

  const tree = createTree(base, edits);
  const message = 'Release ' + tag;
  const commit = git(['commit-tree', tree, '-p', base, '-m', message]);
  git(['-c', 'core.whitespace=cr-at-eol', 'diff', '--check', base, commit]);
  const tagger = git(['var', 'GIT_COMMITTER_IDENT']);
  const tagObject = git(['mktag'], {
    input: ['object ' + commit, 'type commit', 'tag ' + tag, 'tagger ' + tagger, '', message, ''].join('\n'),
  });
  publishLocalRefs(base, commit, tagRef, tagObject);
  console.log(tag + ' created at ' + commit);
}

const [, , argument, ...rest] = process.argv;
if (!argument || rest.length || argument === '--help' || argument === '-h') {
  console.log('Usage: node scripts/release.mjs <X.Y.Z|patch|minor|major>');
  process.exitCode = (argument === '--help' || argument === '-h') && rest.length === 0 ? 0 : 1;
} else {
  try {
    release(argument);
  } catch (error) {
    console.error('Release failed: ' + error.message);
    process.exitCode = 1;
  }
}
