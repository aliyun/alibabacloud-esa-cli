import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  selectTools,
  verifyTools,
  lockPath,
  digest,
  registry,
  toolNames
} from './tools.mjs';
import { verifyPull } from './update.mjs';
import {
  spVersion,
  checkPackage,
  checkExisting,
  canPublish
} from './package.mjs';

const spec = (name, version) => ({
  package: toolNames[name],
  version,
  registry,
  integrity: digest(version)
});
const base = {
  schemaVersion: 1,
  tools: { pcg: spec('pcg', '0.2.0'), builder: spec('builder', '0.0.1-beta.4') }
};
const sha = 'a'.repeat(40);
const head = 'b'.repeat(40);
const repo = 'aliyun/alibabacloud-esa-cli';
const branch = 'sp-tools-123';
const sp = '0.0.0-sp.123';

test('two queued updates on the same base preserve both tool changes', async () => {
  const current = await selectTools(base, base, { pcg: '0.2.1-beta.11' }, spec);
  const next = await selectTools(
    base,
    current,
    { builder: '0.0.1-beta.5' },
    spec
  );
  assert.deepEqual(next.tools.pcg, current.tools.pcg);
  assert.deepEqual(next.tools.builder, spec('builder', '0.0.1-beta.5'));
  await verifyTools(next, spec);
  assert.deepEqual(
    await selectTools(base, next, { builder: '0.0.1-beta.5' }, spec),
    next
  );
  await assert.rejects(
    selectTools(base, next, { builder: '0.0.1-beta.6' }, spec),
    /Concurrent/
  );
});

test('reject empty, floating, command, path, registry and digest overrides', async () => {
  for (const pcg of [
    '',
    'beta',
    '^1.2.3',
    '1.0.0\nfoo',
    '1.2.3; echo bad',
    '1.2.3/../../else'
  ])
    await assert.rejects(selectTools(base, base, { pcg }, spec));
  for (const override of [
    { registry: 'https://invalid' },
    { package: 'other' },
    { integrity: digest('other') }
  ]) {
    const doc = structuredClone(base);
    Object.assign(doc.tools.pcg, override);
    await assert.rejects(verifyTools(doc, spec));
  }
});

test('merge only the exact tested one-file PR', () => {
  const ref = (ref, sha) => ({ repo: { full_name: repo }, ref, sha });
  const pull = {
    state: 'open',
    draft: false,
    user: { login: 'github-actions[bot]' },
    base: ref('test/cli-sp-1220', sha),
    head: ref(branch, head),
    commits: 1,
    changed_files: 1
  };
  const commit = {
    sha: head,
    parents: [{ sha }],
    files: [{ filename: lockPath, status: 'modified' }]
  };
  const check = (p, c) => verifyPull(p, c, { base: sha, head, branch });
  check(pull, commit);
  for (const override of [
    { base: ref('master', sha) },
    { base: ref('test/cli-sp-1220', head) },
    { head: ref(branch, sha) },
    { changed_files: 2 },
    { user: { login: 'someone' } },
    { draft: true },
    { head: { ...pull.head, repo: { full_name: 'a/fork' } } }
  ])
    assert.throws(() => check({ ...pull, ...override }, commit));
  for (const override of [
    { parents: [{ sha: head }] },
    { files: [{ filename: 'package.json', status: 'modified' }] }
  ])
    assert.throws(() => check(pull, { ...commit, ...override }));
});

test('release only the exact current integration commit, never a PR or master', () => {
  const env = {
    GITHUB_REPOSITORY: repo,
    GITHUB_REF: 'refs/heads/sp',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_SHA: sha,
    EXPECTED_SHA: sha
  };
  assert.ok(canPublish(env, sha));
  assert.ok(
    canPublish({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, sha)
  );
  assert.ok(!canPublish(env, head));
  for (const override of [
    { GITHUB_REF: 'refs/heads/master' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REPOSITORY: 'fork/repo' },
    { EXPECTED_SHA: head }
  ])
    assert.ok(!canPublish({ ...env, ...override }, sha));
});

test('reruns use the same immutable version and reject different bytes', () => {
  assert.equal(spVersion('123'), sp);
  assert.notEqual(spVersion('124'), sp);
  for (const id of ['01', 'beta', '-1', '1.0'])
    assert.throws(() => spVersion(id));
  const data = {
    versions: {
      [sp]: { version: sp, esaBuildCommit: sha, dist: { integrity: 'one' } }
    }
  };
  assert.ok(checkExisting(data, sp, 'one', sha));
  assert.throws(
    () => checkExisting(data, spVersion('124'), 'other', sha),
    /existing release/
  );
  assert.ok(!checkExisting(data, spVersion('124'), 'other', head));
  assert.throws(() => checkExisting(data, sp, 'other', sha));
});

test('inspect actual tarball version, publish settings and embedded tools', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'esa-sp-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const file = join(work, 'pack.tgz');
  mkdirSync(join(work, 'package/dist/build'), { recursive: true });
  function pack(extra = {}) {
    writeFileSync(
      join(work, 'package/package.json'),
      JSON.stringify({
        name: 'esa-cli',
        version: sp,
        esaBuildCommit: sha,
        ...extra
      })
    );
    writeFileSync(
      join(work, 'package/dist/build/tools.json'),
      JSON.stringify(base)
    );
    execFileSync('tar', ['-czf', file, '-C', work, 'package']);
  }
  pack();
  assert.match(checkPackage(file, sp, base, sha), /^sha512-/);
  assert.throws(() =>
    checkPackage(file, sp, { ...base, schemaVersion: 2 }, sha)
  );
  for (const extra of [
    { name: 'other' },
    { esaBuildCommit: head },
    { version: '1.0.0' },
    { version: '1.0.1-beta.1' },
    { publishConfig: { tag: 'latest' } }
  ]) {
    pack(extra);
    assert.throws(() => checkPackage(file, sp, base, sha));
  }
});
