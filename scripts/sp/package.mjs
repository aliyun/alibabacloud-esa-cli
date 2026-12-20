import { execFileSync } from 'node:child_process';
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

export function checkPackage(path, version, tools) {
  const member = (name) =>
    JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/' + name]));
  const pkg = member('package.json');
  if (
    !/^0\.0\.0-sp\.[1-9]\d*$/.test(version) ||
    pkg.version !== version ||
    pkg.name !== 'esa-cli' ||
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

export function checkExisting(data, version, integrity) {
  if (!Object.hasOwn(data.versions, version)) return false;
  if (data.versions[version].dist.integrity !== integrity)
    throw new Error('An immutable npm version already has different content');
  return true;
}

async function metadata() {
  const response = await fetch(registry + '/esa-cli', {
    redirect: 'error',
    cache: 'no-store'
  });
  if (!response.ok) throw new Error('Cannot read public esa-cli package');
  return response.json();
}

const npm = (args) => execFileSync('npm', args, { stdio: 'inherit' });
async function run(mode) {
  const env = process.env;
  const version = spVersion(env.GITHUB_RUN_ID);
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
    npm(['run', 'build']);
    npm([
      'pack',
      '--ignore-scripts',
      '--pack-destination',
      'release-artifacts',
      '--silent'
    ]);
  }
  const integrity = checkPackage(archive, version, tools);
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
    mode !== 'publish' ||
    integrity !== env.ARCHIVE_INTEGRITY ||
    !isDeepStrictEqual(
      JSON.parse(readFileSync('release-artifacts/esa-cli.lock.json', 'utf8')),
      record
    )
  )
    throw new Error('Unverified npm artifact');
  const data = await metadata();
  const tip = execFileSync(
    'gh',
    [
      'api',
      'repos/aliyun/alibabacloud-esa-cli/git/ref/heads/sp',
      '--jq',
      '.object.sha'
    ],
    { encoding: 'utf8' }
  ).trim();
  if (!canPublish(env, tip))
    throw new Error('Refusing a stale or untrusted sp release');
  if (!checkExisting(data, version, integrity)) {
    npm([...args, '--provenance']);
  }
  for (let i = 0; i < 12; i++) {
    const published = await metadata();
    if (
      published['dist-tags'].sp === version &&
      checkExisting(published, version, integrity)
    ) {
      appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        'Published esa-cli@' +
          version +
          ' from ' +
          env.GITHUB_SHA +
          ' with integrity ' +
          integrity +
          '\n'
      );
      return;
    }
    await sleep(5000);
  }
  throw new Error(
    'Cannot verify the sp tag and integrity. Re-run this job with the same artifact.'
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await run(process.argv[2]);
