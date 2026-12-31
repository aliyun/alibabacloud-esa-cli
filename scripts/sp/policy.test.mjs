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
  submitRelease,
  verifyRelease,
  resumeFrom,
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
    base: ref('sp', sha),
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
    { base: ref('sp', head) },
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

const release = { version: sp, integrity: digest('archive'), commit: sha };
const env = {
  GITHUB_REPOSITORY: repo,
  GITHUB_RUN_ID: '123',
  GITHUB_REF: 'refs/heads/sp',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_SHA: sha,
  EXPECTED_SHA: sha
};

function registryState({ visible = true, tag = sp, commit = sha } = {}) {
  const versions = { '1.0.14': { version: '1.0.14' } };
  if (visible)
    versions[sp] = {
      version: sp,
      esaBuildCommit: commit,
      dist: { integrity: release.integrity }
    };
  return {
    name: 'esa-cli',
    versions,
    'dist-tags': { latest: '1.0.14', sp: tag }
  };
}
const absent = registryState({ visible: false, tag: '1.0.14' });

function fixture(read, outcomes = []) {
  let elapsed = 0;
  let calls = 0;
  const uploads = [];
  const io = {
    log: () => {},
    now: () => elapsed,
    wait: async (ms) => {
      elapsed += ms;
    },
    tip: () => sha,
    request: async () => {
      const state = read(calls++, elapsed);
      return state instanceof Response ? state : Response.json(state);
    },
    runNpm: (command, args) => {
      uploads.push([command, ...args]);
      return outcomes.shift() ?? { status: 0 };
    }
  };
  return {
    io,
    uploads,
    submit: () =>
      submitRelease(
        env,
        ['publish', 'archive.tgz', '--tag', 'sp'],
        release.integrity,
        io
      ),
    verify: () => verifyRelease(release, io)
  };
}

test('wait for npm processing and a delayed sp tag without another upload', async () => {
  const f = fixture((_, ms) => {
    if (ms < 127000) return absent;
    return registryState({ tag: ms < 295000 ? 'older' : sp });
  });
  await f.submit();
  await f.verify();
  assert.equal(f.io.now(), 295000);
  assert.deepEqual(f.uploads, [
    [
      'npm',
      'publish',
      'archive.tgz',
      '--tag',
      'sp',
      '--provenance',
      '--fetch-retries=0'
    ]
  ]);
});

test('stop verification after five minutes and retry verification alone', async () => {
  const f = fixture((_, ms) => (ms < 300000 ? absent : registryState()));
  await assert.rejects(f.verify(), /5 minutes/);
  assert.equal(f.io.now(), 300000);
  await f.verify();
  assert.equal(f.uploads.length, 0);
});

test('resume the same run at the first unfinished release step', () => {
  const retry = (jobs, attempt) =>
    resumeFrom(jobs, {
      GITHUB_JOB: 'publish',
      GITHUB_RUN_ATTEMPT: String(attempt),
      ARCHIVE_STEP: 'archive',
      SUBMIT_STEP: 'submit'
    });
  const job = (run_attempt, saved, submitted) => ({
    name: 'publish',
    run_attempt,
    steps: [
      { name: 'archive', conclusion: saved },
      { name: 'submit', conclusion: submitted }
    ]
  });
  const skipped = job(2, 'skipped', 'skipped');
  for (const status of ['success', 'cancelled', 'timed_out', null]) {
    const first = job(1, 'success', status);
    assert.equal(retry([first], 2), 'verify');
    assert.equal(retry([skipped, first], 3), 'verify');
  }
  for (const status of ['failure', 'skipped']) {
    const first = job(1, 'success', status);
    assert.equal(retry([first, skipped], 2), 'publish');
    assert.equal(retry([first, skipped], 3), 'publish');
  }
  assert.equal(retry([job(1, 'failure', 'skipped')], 2), 'pack');
  assert.throws(() => retry([skipped], 3), /history/);
  assert.throws(() => retry([], 2), /history/);
});

test('retry transient registry failures before and after submission', async () => {
  const f = fixture((n) => {
    if (n === 0) throw new Error('network reset');
    if (n === 1) return new Response('', { status: 503 });
    if (n === 2) return absent;
    if (n === 3) return new Response('', { status: 429 });
    if (n === 4) return new Response('{');
    return registryState();
  });
  await f.submit();
  await f.verify();
  assert.equal(f.uploads.length, 1);
  assert.equal(f.io.now(), 13000);
});

test('recover from a failed GitHub read before invoking npm', async () => {
  const f = fixture(() => absent);
  f.io.tip = () => {
    if (!f.io.now()) throw new Error('GitHub unavailable');
    return sha;
  };
  await f.submit();
  assert.equal(f.io.now(), 1000);
  assert.equal(f.uploads.length, 1);
});

test('never submit on a broken registry response or an exhausted read budget', async () => {
  for (const data of [
    {},
    new Response('', { status: 403 }),
    new Response('', { status: 503 })
  ]) {
    const f = fixture(() => data);
    await assert.rejects(f.submit(), /metadata|403/);
    assert.equal(f.uploads.length, 0);
  }
});

test('skip a rerun if either the matching package or the tag is already visible', async () => {
  for (const data of [
    registryState(),
    registryState({ tag: 'older' }),
    registryState({ visible: false })
  ]) {
    const f = fixture(() => data);
    await f.submit();
    assert.equal(f.uploads.length, 0);
  }
});

test('wait for the earlier sp manifest before deciding whether this commit was published', async () => {
  const earlier = spVersion('122');
  const f = fixture((n) => {
    const data = registryState({ visible: false, tag: earlier });
    if (n > 0)
      data.versions[earlier] = { version: earlier, esaBuildCommit: sha };
    return data;
  });
  await assert.rejects(f.submit(), /existing release/);
  assert.equal(f.io.now(), 1000);
  assert.equal(f.uploads.length, 0);
});

test('reject mismatched provenance even if the tag is delayed', async () => {
  const f = fixture(() => registryState({ tag: 'older', commit: head }));
  await assert.rejects(f.submit(), /different content/);
  await assert.rejects(f.verify(), /different content/);
  assert.equal(f.uploads.length, 0);
  assert.equal(f.io.now(), 0);
});

test('retry a connection refusal only after fresh registry and branch checks', async () => {
  const refused = { status: 1, stderr: 'npm error code ECONNREFUSED\n' };
  const f = fixture(() => absent, [refused]);
  await f.submit();
  assert.equal(f.uploads.length, 2);
  assert.deepEqual(f.uploads[0], f.uploads[1]);
  const visible = fixture(
    (n) => (n === 0 ? absent : registryState()),
    [refused]
  );
  await visible.submit();
  assert.equal(visible.uploads.length, 1);
  const moved = fixture(() => absent, [refused]);
  moved.io.tip = () => (moved.io.now() ? head : sha);
  await assert.rejects(moved.submit(), /stale/);
  assert.equal(moved.uploads.length, 1);
  const down = fixture(() => absent, Array(3).fill(refused));
  await assert.rejects(down.submit(), /ECONNREFUSED/);
  assert.equal(down.uploads.length, 3);
});

test('never blindly retry a lost response, timeout or version conflict', async () => {
  for (const code of [
    'ECONNRESET',
    'ETIMEDOUT',
    'ERESPONSETIMEOUT',
    'ETRANSFERTIMEOUT',
    'E408',
    'E503',
    'EPUBLISHCONFLICT'
  ]) {
    const f = fixture(
      (n) => (n < 2 ? absent : registryState()),
      [{ status: 1, error: { code } }]
    );
    await f.submit();
    await f.verify();
    assert.equal(f.uploads.length, 1);
  }
});

test('fail fast on a rejected publisher', async () => {
  const f = fixture(
    () => absent,
    [{ status: 1, stderr: 'npm error code ENEEDAUTH\n' }]
  );
  await assert.rejects(f.submit(), /ENEEDAUTH/);
  assert.equal(f.uploads.length, 1);
  assert.equal(f.io.now(), 0);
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
    { tag: 'latest' },
    { tag: 'beta' },
    { publishConfig: { tag: 'latest' } }
  ]) {
    pack(extra);
    assert.throws(() => checkPackage(file, sp, base, sha));
  }
});
