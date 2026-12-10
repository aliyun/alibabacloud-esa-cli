import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { compareVersions, parseReleaseVersion } from './guards.mjs';

// Each entry records both an occupied version and where it was found.
export function suggestBeta(
  mode,
  registry,
  master,
  entries,
  { advisory = true } = {}
) {
  const { latest, beta } = registry['dist-tags'];
  const published = Object.keys(registry.versions);
  if (
    parseReleaseVersion(latest).type !== 'stable' ||
    !published.includes(latest)
  )
    throw new Error('npm latest must point to a published stable version');
  if (
    beta !== undefined &&
    (parseReleaseVersion(beta).type !== 'beta' || !published.includes(beta))
  )
    throw new Error('npm beta must point to a published X.Y.Z-beta.N');
  parseReleaseVersion(master);

  // A conflicting target requires a maintainer to choose another release line.
  function needsDecision(reason) {
    if (mode !== 'auto') throw new Error(reason);
    return {
      summary: [
        '## Beta target needs review',
        '',
        reason,
        '',
        'Review pending releases, then run **Prepare beta** manually with the intended bump.',
        'No version was reserved or published.',
        ''
      ].join('\n')
    };
  }

  let target;
  const bump =
    mode === 'auto'
      ? beta && compareVersions(beta, latest) > 0
        ? 'continue'
        : 'patch'
      : mode;
  const continueBeta = bump === 'continue';
  if (continueBeta) {
    if (!beta || compareVersions(beta, latest) <= 0)
      return needsDecision(
        'No active npm beta above latest. Choose patch, minor or major.'
      );
    target = parseReleaseVersion(beta).baseVersion;
  } else {
    if (!['patch', 'minor', 'major'].includes(bump))
      throw new Error('Choose continue, patch, minor or major');
    target = semver.inc(latest, bump);
  }

  const occupied = [
    ...published.map((version) => ({ version, source: 'npm' })),
    { version: master, source: 'master package.json' },
    ...entries
  ];
  const stable = occupied.find((entry) => entry.version === target);
  if (stable)
    return needsDecision(
      `Stable target ${target} already exists in ${stable.source}. Check the pending or published release before choosing a target.`
    );

  const prefix = `${target}-beta.`;
  let highest = -1n;
  let sources = new Set();
  for (const { version, source } of occupied) {
    if (!version.startsWith(prefix)) continue;
    const suffix = version.slice(prefix.length);
    if (!/^(0|[1-9]\d*)$/.test(suffix) || semver.valid(version) !== version)
      continue;
    const number = BigInt(suffix);
    if (number > highest) {
      highest = number;
      sources = new Set();
    }
    if (number === highest) sources.add(source);
  }

  const version = prefix + (highest < 0n ? 1n : highest + 1n);
  for (const baseline of [latest, beta, master].filter(Boolean)) {
    if (compareVersions(version, baseline) <= 0)
      return needsDecision(
        `Suggested ${version} must be newer than ${baseline}. Choose another target.`
      );
  }
  const basis =
    highest < 0n
      ? `No beta number is occupied for ${target}. Start at 1.`
      : `Highest occupied beta: \`${prefix}${highest}\` (${[...sources].join(', ')}). Add 1.`;
  const summary = [
    `## Suggested beta: \`${version}\``,
    '',
    `- npm latest: \`${latest}\`. npm beta: \`${beta ?? 'unset'}\`. master package: \`${master}\`.`,
    `- Target: \`${target}\` (${continueBeta ? 'continue the current npm beta' : `${bump} bump from npm latest`}).`,
    `- ${basis}`,
    '- Checked npm versions, master, prepare/release branches, open same-repository PRs to master and version tags.',
    ...(advisory
      ? [
          '- Advisory only. No version was reserved or published by Prepare beta.'
        ]
      : []),
    ''
  ].join('\n');
  return { version, summary };
}

export async function readBetaState() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error('Set GITHUB_REPOSITORY to the owner/repository');
  const api = (path, ...args) =>
    execFileSync('gh', ['api', `repos/${repo}/${path}`, ...args], {
      encoding: 'utf8',
      timeout: 60000
    });
  const list = (path, query) =>
    api(`${path}?per_page=100`, '--paginate', '--jq', query)
      .trimEnd()
      .split('\n')
      .filter(Boolean);
  const packageVersion = (ref) =>
    JSON.parse(
      api(
        `contents/package.json?ref=${encodeURIComponent(ref)}`,
        '-H',
        'Accept: application/vnd.github.raw+json'
      )
    ).version;

  const response = await fetch('https://registry.npmjs.org/esa-cli', {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok)
    throw new Error(`npm registry returned HTTP ${response.status}`);
  const registry = await response.json();
  const master = packageVersion('master');
  const entries = [];
  for (const name of list('branches', '.[].name')) {
    if (/^(prepare|release)\//.test(name))
      entries.push({
        version: name.slice(name.indexOf('/') + 1),
        source: 'prepare/release branch'
      });
  }
  for (const name of list('tags', '.[].name')) {
    if (name.startsWith('v'))
      entries.push({ version: name.slice(1), source: 'Git tag' });
  }
  for (const row of list(
    'pulls',
    '.[] | select(.head.repo.full_name == .base.repo.full_name and .base.ref == "master") | [.number, .head.ref, .head.sha] | @tsv'
  )) {
    const [number, branch, sha] = row.split('\t');
    const source = `PR #${number}`;
    if (/^(prepare|release)\//.test(branch))
      entries.push({ version: branch.slice(branch.indexOf('/') + 1), source });
    const version = packageVersion(sha);
    if (typeof version === 'string' && version !== master)
      entries.push({ version, source });
  }

  return { registry, master, entries };
}

async function run() {
  const { registry, master, entries } = await readBetaState();
  const { summary } = suggestBeta(process.argv[2], registry, master, entries);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await run();
