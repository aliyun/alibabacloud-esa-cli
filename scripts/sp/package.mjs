import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { digest, lockPath, registry, verifyTools } from './tools.mjs';

export function spVersion(runId) {
  if (!/^[1-9]\d*$/.test(runId)) throw new Error('Invalid Actions run ID');
  return '0.0.0-sp.' + runId;
}

export function checkPackage(path, version, tools, commit) {
  const member = (name) =>
    JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/' + name]));
  const pkg = member('package.json');
  if (
    !/^0\.0\.0-sp\.[1-9]\d*$/.test(version) ||
    pkg.version !== version ||
    pkg.name !== 'esa-cli' ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    pkg.esaBuildCommit !== commit ||
    pkg.tag !== undefined ||
    pkg.publishConfig !== undefined ||
    !isDeepStrictEqual(member('dist/build/tools.json'), tools)
  )
    throw new Error(
      'Unexpected package, sp version, publish configuration or tool manifest'
    );
  return digest(readFileSync(path));
}

export function canPublish(env, tip) {
  return (
    env.GITHUB_REPOSITORY === 'aliyun/alibabacloud-esa-cli' &&
    env.GITHUB_REF === 'refs/heads/sp' &&
    ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) &&
    /^[a-f0-9]{40}$/.test(tip) &&
    env.GITHUB_SHA === tip &&
    env.EXPECTED_SHA === tip
  );
}

export function checkExisting(data, version, integrity, commit) {
  if (!Object.hasOwn(data.versions, version)) {
    const earlier = Object.values(data.versions).find(
      (pkg) =>
        pkg.esaBuildCommit === commit && /^0\.0\.0-sp\.\d+$/.test(pkg.version)
    );
    if (earlier)
      throw new Error(
        'Use the existing release for this commit: esa-cli@' + earlier.version
      );
    return false;
  }
  if (
    data.versions[version].version !== version ||
    data.versions[version].dist?.integrity !== integrity ||
    data.versions[version].esaBuildCommit !== commit
  )
    throw new Error('An immutable npm version already has different content');
  return true;
}

const verificationMs = 5 * 60_000;
const readTimeoutMs = 10_000;
const submitAttempts = 3;
const connectionFailures = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED']);
const rejected = new Set([
  'ENEEDAUTH',
  'E401',
  'E403',
  'EOTP',
  'E400',
  'EACCES',
  'ENOENT'
]);

// A stale CDN response can hide an earlier release of the same commit.
// A failed read must never be interpreted as permission to publish.
async function metadata(request, timeout) {
  let response;
  try {
    response = await request(registry + '/esa-cli?check=' + Date.now(), {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeout)
    });
  } catch {
    return null;
  }
  if (!response.ok) {
    if ([404, 408, 429].includes(response.status) || response.status >= 500)
      return null;
    throw new Error(
      'Cannot read public esa-cli package: HTTP ' + response.status
    );
  }
  let data;
  try {
    data = await response.json();
  } catch {
    return null;
  }
  if (
    data?.name !== 'esa-cli' ||
    typeof data['dist-tags']?.latest !== 'string' ||
    !data.versions ||
    !Object.hasOwn(data.versions, data['dist-tags']?.latest)
  )
    throw new Error('Invalid public esa-cli metadata');
  return data;
}

export async function verifyRelease(
  { version, integrity, commit },
  { request = fetch, wait = sleep, now = Date.now } = {}
) {
  const deadline = now() + verificationMs;
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const data = await metadata(request, Math.min(readTimeoutMs, remaining));
    if (
      data &&
      checkExisting(data, version, integrity, commit) &&
      data['dist-tags'].sp === version
    )
      return;
    const delay = Math.min(5000, deadline - now());
    if (delay > 0) await wait(delay);
  }
  throw new Error(
    'Cannot verify esa-cli@' +
      version +
      ' on sp after 5 minutes. Rerun the failed job to retry verification only.'
  );
}

function currentTip() {
  return execFileSync(
    'gh',
    [
      'api',
      'repos/aliyun/alibabacloud-esa-cli/git/ref/heads/sp',
      '--jq',
      '.object.sha'
    ],
    { encoding: 'utf8', timeout: 15_000 }
  ).trim();
}

export async function submitRelease(
  env,
  args,
  integrity,
  {
    request = fetch,
    wait = sleep,
    tip = currentTip,
    runNpm = spawnSync,
    log = console.warn
  } = {}
) {
  const version = spVersion(env.GITHUB_RUN_ID);
  for (let attempt = 1; attempt <= submitAttempts; attempt++) {
    if (attempt > 1) {
      log(
        `Retry ${attempt}/${submitAttempts}: rechecking npm and the sp branch.`
      );
      await wait(1000 * (attempt - 1));
    }
    const data = await metadata(request, readTimeoutMs);
    if (!data) continue;
    let head;
    try {
      head = tip();
    } catch (err) {
      if (attempt === submitAttempts) throw err;
      continue;
    }
    if (!canPublish(env, head))
      throw new Error('Refusing a stale or untrusted sp release');
    if (
      checkExisting(data, version, integrity, env.GITHUB_SHA) ||
      data['dist-tags'].sp === version
    )
      return;

    // A previous run may already have published this commit. Wait for its
    // manifest instead of treating a partial view as absence.
    const tagged = data['dist-tags'].sp;
    if (tagged !== undefined && !Object.hasOwn(data.versions, tagged)) continue;

    // Disable npm's own PUT retries. Only retry failures before a connection
    // was established, and repeat both safety checks before each attempt.
    const result = runNpm(
      'npm',
      [...args, '--provenance', '--fetch-retries=0'],
      {
        stdio: ['ignore', 'inherit', 'pipe'],
        encoding: 'utf8',
        timeout: 120_000
      }
    );
    if (result.stderr) log(result.stderr.trimEnd());
    if (result.status === 0) return;
    const code =
      result.error?.code ?? result.stderr?.match(/^npm error code (\w+)/m)?.[1];
    if (connectionFailures.has(code) || result.error?.code === 'EAGAIN') {
      if (attempt < submitAttempts) continue;
      throw new Error('npm publish failed: ' + code);
    }
    if (rejected.has(code)) throw new Error('npm publish failed: ' + code);
    // A non-zero exit can follow an accepted PUT. Only read-only verification
    // can confirm success by matching the manifest, digest and tag.
    log(
      'Upload outcome unknown. Verify the existing version without resubmitting.'
    );
    return;
  }
  throw new Error(
    `Cannot read public esa-cli metadata after ${submitAttempts} attempts`
  );
}

// A re-run uses the same version. A successful submit step also covers an
// ambiguous npm response, so never repeat it even if npm still looks stale.
export function resumeFrom(jobs, env) {
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (
    !env.ARCHIVE_STEP ||
    !env.SUBMIT_STEP ||
    !env.GITHUB_JOB ||
    !(attempt > 1)
  )
    throw new Error('Missing sp retry inputs');
  const previous = jobs.filter(
    (job) => job.name === env.GITHUB_JOB && job.run_attempt < attempt
  );
  if (new Set(previous.map((job) => job.run_attempt)).size !== attempt - 1)
    throw new Error('Missing previous sp release history');
  const steps = previous.flatMap((job) => job.steps);
  if (
    steps.some(
      (step) =>
        step.name === env.SUBMIT_STEP &&
        !['skipped', 'failure'].includes(step.conclusion)
    )
  )
    return 'verify';
  if (
    steps.some(
      (step) => step.name === env.ARCHIVE_STEP && step.conclusion === 'success'
    )
  )
    return 'publish';
  return 'pack';
}

const npm = (args) => execFileSync('npm', args, { stdio: 'inherit' });
async function run(mode) {
  const env = process.env;
  const version = spVersion(env.GITHUB_RUN_ID);
  if (mode === 'retry') {
    const pages = JSON.parse(
      execFileSync(
        'gh',
        [
          'api',
          '--paginate',
          '--slurp',
          `repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/jobs?filter=all&per_page=100`
        ],
        { encoding: 'utf8', timeout: 30_000 }
      )
    );
    const resume = resumeFrom(
      pages.flatMap((page) => page.jobs),
      env
    );
    appendFileSync(env.GITHUB_OUTPUT, 'resume=' + resume + '\n');
    return;
  }
  const name = 'esa-cli-' + version + '.tgz';
  const archive = resolve('release-artifacts', name);
  const tools = JSON.parse(readFileSync(lockPath, 'utf8'));
  const record = {
    schemaVersion: 1,
    cli: { package: 'esa-cli', version, registry },
    commit: env.GITHUB_SHA
  };
  if (mode === 'pack') {
    await verifyTools(tools);
    npm(['version', version, '--no-git-tag-version', '--ignore-scripts']);
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    pkg.esaBuildCommit = env.GITHUB_SHA;
    writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
    npm(['run', 'build']);
    npm([
      'pack',
      '--ignore-scripts',
      '--pack-destination',
      'release-artifacts',
      '--silent'
    ]);
  }
  const integrity = checkPackage(archive, version, tools, env.GITHUB_SHA);
  record.cli.integrity = integrity;
  const args = [
    'publish',
    archive,
    '--tag',
    'sp',
    '--access',
    'public',
    '--ignore-scripts',
    '--registry=' + registry
  ];
  if (mode === 'pack') {
    execFileSync(
      process.execPath,
      ['scripts/release/smoke.mjs', archive, version],
      { stdio: 'inherit' }
    );
    npm([...args, '--dry-run', '--loglevel=error']);
    writeFileSync(
      'release-artifacts/esa-cli.lock.json',
      JSON.stringify(record, null, 2) + '\n'
    );
    appendFileSync(env.GITHUB_OUTPUT, 'integrity=' + integrity + '\n');
    return;
  }
  if (
    (mode !== 'publish' && mode !== 'verify') ||
    (mode === 'publish' && integrity !== env.ARCHIVE_INTEGRITY) ||
    !isDeepStrictEqual(
      JSON.parse(readFileSync('release-artifacts/esa-cli.lock.json', 'utf8')),
      record
    )
  )
    throw new Error('Unverified npm artifact');
  if (mode === 'verify') {
    const commit = env.GITHUB_SHA;
    await verifyRelease({ version, integrity, commit });
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      'Published esa-cli@' +
        version +
        ' from ' +
        commit +
        ' with integrity ' +
        integrity +
        '\n'
    );
    return;
  }
  await submitRelease(env, args, integrity);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await run(process.argv[2]);
