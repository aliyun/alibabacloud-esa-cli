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
import { planBeta } from '../../scripts/release/auto-beta.mjs';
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

test('automatic beta continues the active line or starts the next patch and stops on conflicts', () => {
  const pending = [{ version: '1.0.15-beta.12', source: 'PR #17' }];
  assert.deepEqual(
    suggestBeta('auto', registry, '1.0.14', pending),
    suggestBeta('continue', registry, '1.0.14', pending)
  );
  const noBeta = { ...registry, 'dist-tags': { latest: '1.0.14' } };
  const stale = {
    'dist-tags': { ...registry['dist-tags'], latest: '1.0.15' },
    versions: { ...registry.versions, '1.0.15': {} }
  };
  assert.equal(
    suggestBeta('auto', noBeta, '1.0.14', []).version,
    '1.0.15-beta.10'
  );
  assert.equal(
    suggestBeta('auto', stale, '1.0.15', []).version,
    '1.0.16-beta.1'
  );
  for (const [data, master, entries] of [
    [registry, '1.0.14', [{ version: '1.0.15', source: 'PR #18' }]],
    [registry, '1.1.0', []]
  ]) {
    const result = suggestBeta('auto', data, master, entries);
    assert.equal(result.version, undefined);
    assert.match(result.summary, /run \*\*Prepare beta\*\* manually/);
    assert.throws(() => suggestBeta('continue', data, master, entries));
  }
  const invalid = { ...registry, 'dist-tags': { latest: '9.9.9' } };
  assert.throws(
    () => suggestBeta('auto', invalid, '1.0.14', []),
    /must point to a published/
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

const sha = 'a'.repeat(40);
const previous = 'b'.repeat(40);
const pr = {
  number: 17,
  merged_at: '2026-12-09',
  merge_commit_sha: sha,
  base: { ref: 'master', repo: { full_name: 'aliyun/alibabacloud-esa-cli' } }
};
const first = '1.0.15-beta.10';
function plan({
  pulls = [pr],
  files = ['src/index.ts'],
  head = sha,
  master = sha,
  tags = '',
  ...changes
} = {}) {
  return planBeta({
    sha,
    mode: 'verify',
    first,
    readPages: (path) =>
      path.startsWith('commits/')
        ? pulls
        : files.map((filename) =>
            typeof filename === 'string' ? { filename } : filename
          ),
    runGit: (cmd, ref) => {
      if (cmd === 'show')
        return JSON.stringify({
          version: ref.includes('^1') ? '1.0.14' : '1.0.15'
        });
      return cmd === 'for-each-ref' ? tags : ref === 'HEAD' ? head : master;
    },
    readState: async () => ({ registry, master: '1.0.14', entries: [] }),
    ...changes
  });
}
test('automatic release is restricted to a PR merged into this repository at the tested master tip', async () => {
  for (const pull of [
    { ...pr, merged_at: null },
    { ...pr, merge_commit_sha: previous },
    { ...pr, base: { ...pr.base, ref: 'other' } },
    { ...pr, base: { ...pr.base, repo: { full_name: 'fork/repo' } } }
  ])
    assert.equal((await plan({ pulls: [pull] })).version, undefined);
  assert.equal((await plan({ pulls: [] })).version, undefined);
  assert.equal((await plan({ master: previous })).version, undefined);
  await assert.rejects(plan({ head: previous }), /checkout/);
  await assert.rejects(plan({ mode: 'other' }), /mode/);
  await assert.rejects(
    plan({
      readPages: () => {
        throw new Error('API unavailable');
      }
    }),
    /API unavailable/
  );
  const next = await plan({ pulls: [{ ...pr, merged_at: null }, pr] });
  assert.equal(next.version, first);
  assert.match(next.summary, /Verification only/);
});

test('documentation and manual release PRs are skipped, renames and mixed changes are checked', async () => {
  for (const files of [
    ['README.md', 'docs/guide/image.png', 'zh_CN.md'],
    [
      'docs/releases/1.0.15.md',
      'CHANGELOG.md',
      'package.json',
      'package-lock.json'
    ]
  ])
    assert.equal((await plan({ files })).version, undefined);
  for (const files of [
    ['README.md', 'package-lock.json'],
    ['docs/releases/1.0.14.md', 'package.json', 'package-lock.json'],
    [{ filename: 'docs/intro.md', previous_filename: 'src/index.ts' }],
    ['docs/releases/1.0.15.md', 'bin/enter.cjs']
  ])
    assert.equal((await plan({ files })).version, first);
  for (const files of [[], Array(3000).fill('docs/a.md')])
    await assert.rejects(plan({ files }), /full PR file list/);
});

test('first automatic publication requires the approved version and rejects an occupied number', async () => {
  assert.equal((await plan({ mode: 'publish' })).version, first);
  for (const value of ['', '1.0.15', '1.0.15-beta.11'])
    await assert.rejects(plan({ mode: 'publish', first: value }));
  const state = {
    registry,
    master: '1.0.14',
    entries: [{ version: first, source: 'PR #18' }]
  };
  await assert.rejects(
    plan({ mode: 'publish', readState: async () => state }),
    /approved version/
  );
  assert.equal(
    (await plan({ tags: `v1.0.15-beta.8 ${sha}` })).version,
    undefined
  );
});

test('the previous beta must be complete and must not be republished for the same SHA', async () => {
  const data = {
    'dist-tags': { latest: '1.0.14', beta: first },
    versions: { ...registry.versions, [first]: {} }
  };
  const opts = {
    mode: 'publish',
    tags: `v${first} ${previous}`,
    readState: async () => ({ registry: data, master: '1.0.14', entries: [] }),
    readSource: async () => ({
      manifest: { sha: previous },
      distTagVersion: first
    })
  };
  assert.equal((await plan(opts)).version, '1.0.15-beta.11');
  assert.equal(
    (
      await plan({
        ...opts,
        tags: `v${first} ${sha}`,
        readSource: async () => ({ manifest: { sha }, distTagVersion: first })
      })
    ).version,
    undefined
  );
  await assert.rejects(plan({ ...opts, tags: '' }), /approved version/);
  await assert.rejects(
    plan({ ...opts, tags: `v${first} ${sha}` }),
    /must agree/
  );
  await assert.rejects(
    plan({
      ...opts,
      readSource: async () => {
        throw new Error('Release incomplete');
      }
    }),
    /Release incomplete/
  );
  const next = '1.0.15-beta.11';
  data.versions[next] = {};
  data['dist-tags'].beta = next;
  await assert.rejects(plan(opts), /Missing published beta tag/);
});

test('a docs merge can carry an earlier merged change whose release was superseded', async () => {
  const options = {
    readPages(path) {
      if (path === `commits/${sha}/pulls`) return [pr];
      if (path === `commits/${previous}/pulls`)
        return [{ ...pr, number: 16, merge_commit_sha: previous }];
      return [
        { filename: path === 'pulls/17/files' ? 'README.md' : 'src/new.ts' }
      ];
    },
    runGit(cmd) {
      return {
        'rev-parse': sha,
        log: previous,
        'ls-tree': 'scripts/release/auto-beta.mjs',
        tag: '',
        'for-each-ref': ''
      }[cmd];
    }
  };
  const next = await plan(options);
  assert.equal(next.version, first);
  assert.match(next.summary, /unreleased PR #16/);
  const done = await plan({
    ...options,
    runGit: (cmd) => (cmd === 'tag' ? 'v1.0.15-beta.9' : options.runGit(cmd))
  });
  assert.equal(done.version, undefined);
  const direct = await plan({
    ...options,
    readPages: (path) =>
      path.includes(previous) ? [] : options.readPages(path)
  });
  assert.equal(direct.version, undefined);
});
