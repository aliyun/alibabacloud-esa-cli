import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { compareVersions } from '../../scripts/release/guards.mjs';
import { suggestBeta } from '../../scripts/release/suggest-beta.mjs';

const registry = {
  'dist-tags': { latest: '1.0.14', beta: '1.0.15-beta.2' },
  versions: {
    '1.0.14': {},
    '1.0.15-beta.2': {},
    '1.0.15-beta.9': {},
    '1.0.15-efc.0': {}
  }
};

test('beta suggestions bump from latest or continue the current beta with numeric precedence', () => {
  for (const [mode, expected] of Object.entries({
    continue: '1.0.15-beta.10',
    patch: '1.0.15-beta.10',
    minor: '1.1.0-beta.1',
    major: '2.0.0-beta.1'
  })) {
    const { version, summary } = suggestBeta(mode, registry, '1.0.14', []);
    assert.equal(version, expected);
    assert.ok(summary.includes(expected));
    if (mode === 'patch') assert.match(summary, /1\.0\.15-beta\.9.*npm/);
  }
  const nextMinor = {
    'dist-tags': { latest: '1.0.14', beta: '1.1.0-beta.0' },
    versions: { '1.0.14': {}, '1.1.0-beta.0': {} }
  };
  assert.equal(
    suggestBeta('continue', nextMinor, '1.0.14', []).version,
    '1.1.0-beta.1'
  );
  assert.throws(
    () => suggestBeta('patch', nextMinor, '1.0.14', []),
    /must be newer/
  );
});

test('beta suggestions account for the repository and explain the highest occupied number', () => {
  for (const source of ['Git tag', 'prepare/release branch', 'PR #17']) {
    const entries = [{ version: '1.0.15-beta.12', source }];
    const result = suggestBeta('continue', registry, '1.0.15-beta.11', entries);
    assert.equal(result.version, '1.0.15-beta.13');
    assert.ok(result.summary.includes(source));
    assert.deepEqual(
      suggestBeta('continue', registry, '1.0.15-beta.11', entries),
      result
    );
  }
  assert.equal(
    suggestBeta('patch', registry, '1.0.15-beta.12', []).version,
    '1.0.15-beta.13'
  );
  for (const source of ['Git tag', 'prepare/release branch', 'PR #17'])
    assert.throws(
      () =>
        suggestBeta('patch', registry, '1.0.14', [
          { version: '1.0.15', source }
        ]),
      (error) =>
        error.message.includes(
          `Stable target 1.0.15 already exists in ${source}`
        )
    );
  assert.throws(
    () => suggestBeta('patch', registry, '1.1.0', []),
    /must be newer/
  );
});

test('missing, stale or inconsistent dist-tags cannot silently start a different beta line', () => {
  const stableOnly = {
    'dist-tags': { latest: '1.0.14' },
    versions: { '1.0.14': {} }
  };
  assert.equal(
    suggestBeta('patch', stableOnly, '1.0.14', []).version,
    '1.0.15-beta.1'
  );
  assert.throws(
    () => suggestBeta('continue', stableOnly, '1.0.14', []),
    /No active npm beta/
  );
  assert.throws(
    () => suggestBeta('unknown', stableOnly, '1.0.14', []),
    /Choose continue/
  );
  const stale = {
    ...registry,
    'dist-tags': { latest: '1.0.15', beta: '1.0.15-beta.2' },
    versions: { ...registry.versions, '1.0.15': {} }
  };
  assert.throws(
    () => suggestBeta('continue', stale, '1.0.15', []),
    /No active npm beta/
  );
  assert.equal(
    suggestBeta('patch', stale, '1.0.15', []).version,
    '1.0.16-beta.1'
  );
  for (const tags of [
    { latest: '1.0.14', beta: '1.0.15-beta.3' },
    { latest: '1.0.12' }
  ])
    assert.throws(
      () =>
        suggestBeta('patch', { ...registry, 'dist-tags': tags }, '1.0.14', []),
      /must point to a published/
    );
});

test('version preparation updates both manifests without running package scripts or creating tags', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'esa-prepare-test-'));
  try {
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify({
        name: 'esa-cli',
        version: '1.2.3',
        scripts: { version: 'exit 99' }
      })
    );
    writeFileSync(
      join(cwd, 'package-lock.json'),
      JSON.stringify({
        name: 'esa-cli',
        version: '1.2.3',
        lockfileVersion: 3,
        packages: { '': { name: 'esa-cli', version: '1.2.3' } }
      })
    );
    execFileSync(
      process.execPath,
      [resolve('scripts/release/prepare.mjs'), '1.2.4'],
      { cwd, stdio: 'pipe' }
    );
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    const lock = JSON.parse(
      readFileSync(join(cwd, 'package-lock.json'), 'utf8')
    );
    assert.equal(pkg.version, '1.2.4');
    assert.equal(lock.version, '1.2.4');
    assert.equal(lock.packages[''].version, '1.2.4');
    assert.ok(
      readFileSync(join(cwd, 'docs/releases/1.2.4.md'), 'utf8').includes('TODO')
    );
    assert.equal(existsSync(join(cwd, 'doc')), false);
    assert.equal(existsSync(join(cwd, '.git')), false);
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [resolve('scripts/release/prepare.mjs'), '1.2.3'],
        { cwd, stdio: 'pipe' }
      )
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('version comparison handles stable and numeric beta precedence', () => {
  assert.equal(compareVersions('1.10.0', '1.9.99'), 1);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.99.0', '2.0.0'), -1);
  assert.equal(compareVersions('1.2.3-beta.1', '1.2.3'), -1);
  assert.equal(compareVersions('1.2.3-beta.10', '1.2.3-beta.2'), 1);
  assert.throws(() => compareVersions('1.2.3-rc.1', '1.2.3'));
});

test('version preparation supports beta iterations and stable promotion without changing the project version in place', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'esa-beta-prepare-test-'));
  try {
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify({
        name: 'esa-cli',
        version: '1.2.3',
        scripts: { version: 'exit 99' }
      })
    );
    writeFileSync(
      join(cwd, 'package-lock.json'),
      JSON.stringify({
        name: 'esa-cli',
        version: '1.2.3',
        lockfileVersion: 3,
        packages: { '': { name: 'esa-cli', version: '1.2.3' } }
      })
    );
    for (const version of [
      '1.2.4-beta.1',
      '1.2.4-beta.2',
      '1.2.4-beta.10',
      '1.2.4'
    ]) {
      execFileSync(
        process.execPath,
        [resolve('scripts/release/prepare.mjs'), version],
        { cwd, stdio: 'pipe' }
      );
      assert.equal(
        JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).version,
        version
      );
      assert.equal(
        JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8'))
          .packages[''].version,
        version
      );
      assert.ok(existsSync(join(cwd, `docs/releases/${version}.md`)));
    }
    for (const version of ['1.2.4-beta.11', '1.2.4-rc.1', '1.2.3'])
      assert.throws(() =>
        execFileSync(
          process.execPath,
          [resolve('scripts/release/prepare.mjs'), version],
          { cwd, stdio: 'pipe' }
        )
      );
    assert.equal(existsSync(join(cwd, '.git')), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
