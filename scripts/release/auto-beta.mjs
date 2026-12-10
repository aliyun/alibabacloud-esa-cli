import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  compareVersions,
  parseReleaseVersion,
  publishedSource
} from './guards.mjs';
import { readBetaState, suggestBeta } from './suggest-beta.mjs';

const repo = 'aliyun/alibabacloud-esa-cli';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const pages = (path, query) =>
  execFileSync(
    'gh',
    ['api', '--paginate', `repos/${repo}/${path}?per_page=100`, '--jq', query],
    { encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024 }
  )
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

function mergedPull(pulls, sha) {
  return pulls.find(
    (pr) =>
      pr.merged_at &&
      pr.base?.ref === 'master' &&
      pr.base.repo?.full_name === repo &&
      pr.merge_commit_sha === sha &&
      Number.isSafeInteger(pr.number) &&
      pr.number > 0
  );
}

function skipReason(files, commit, runGit) {
  if (!files.length || files.length >= 3000)
    throw new Error(
      'Cannot verify the full PR file list. Review this release manually.'
    );
  const paths = files.flatMap((file) => [
    file.filename,
    ...(file.previous_filename ? [file.previous_filename] : [])
  ]);
  const code = paths.filter(
    (path) => !path.startsWith('docs/') && !/\.md$/i.test(path)
  );
  if (!code.length) return 'docs';
  if (
    paths.some((path) => path.startsWith('docs/releases/')) &&
    code.includes('package.json') &&
    code.every((path) => ['package.json', 'package-lock.json'].includes(path))
  ) {
    const version = (ref) =>
      JSON.parse(runGit('show', `${ref}:package.json`)).version;
    const target = version(commit);
    if (
      target !== version(`${commit}^1`) &&
      paths.includes(`docs/releases/${target}.md`)
    )
      return 'Release metadata PR. Use the manual Release workflow.';
  }
}

// A successful npm upload can precede the tag and GitHub Release. In that
// interval, only the original job may finish publishing its saved artifact.
async function checkContinuity({ first, version, beta, tags, readSource }) {
  if (parseReleaseVersion(first).type !== 'beta')
    throw new Error('Set AUTO_BETA_FIRST_VERSION to the confirmed first beta.');
  if (!tags.has(`v${first}`)) {
    if (version !== first)
      throw new Error(
        'The first beta differs from the approved version. Check npm and the original run before proceeding.'
      );
    return;
  }
  if (!beta || compareVersions(beta, first) < 0 || !tags.has(`v${beta}`))
    throw new Error(
      'Missing published beta tag. Recover the original release before advancing.'
    );
  const { manifest, distTagVersion } = await readSource(beta);
  if (distTagVersion !== beta || manifest.sha !== tags.get(`v${beta}`))
    throw new Error(
      'The previous beta manifest, tag and npm channel must agree.'
    );
}

export async function planBeta({
  sha,
  mode,
  first,
  readPages = pages,
  runGit = git,
  readState = readBetaState,
  readSource = publishedSource
}) {
  if (
    !['verify', 'publish'].includes(mode) ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    runGit('rev-parse', 'HEAD') !== sha
  )
    throw new Error('Invalid automatic beta mode or checkout.');
  if (runGit('rev-parse', 'origin/master') !== sha)
    return {
      summary: 'A newer commit is on master. Skipping the older CI run.'
    };
  const lookup = (commit) =>
    mergedPull(
      readPages(
        `commits/${commit}/pulls`,
        '.[] | {number,merged_at,merge_commit_sha,base:{ref:.base.ref,repo:{full_name:.base.repo.full_name}}}'
      ),
      commit
    );
  const reasonFor = (pr) =>
    skipReason(
      readPages(
        `pulls/${pr.number}/files`,
        '.[] | {filename,previous_filename}'
      ),
      pr.merge_commit_sha,
      runGit
    );
  const pr = lookup(sha);
  if (!pr) return { summary: 'No PR merged into master at the tested commit.' };
  const reason = reasonFor(pr);
  let pending = '';
  if (reason === 'docs') {
    // A docs merge can supersede a code merge while its CI or release is
    // running. Carry that change forward, but only from a merged PR that
    // already had this workflow and has not been included in a beta.
    const code = runGit(
      'log',
      '-1',
      '--first-parent',
      '--format=%H',
      sha,
      '--',
      '.',
      ':(exclude,icase)*.md',
      ':(exclude)docs/**'
    );
    if (
      code &&
      code !== sha &&
      runGit('ls-tree', '--name-only', code, 'scripts/release/auto-beta.mjs') &&
      !runGit('tag', '--contains', code, '--merged', sha, '--list', 'v*-beta.*')
    ) {
      const previous = lookup(code);
      if (previous && !reasonFor(previous))
        pending = ` Includes unreleased PR #${previous.number}.`;
    }
    if (!pending)
      return { summary: `PR #${pr.number}: Only documentation changed.` };
  } else if (reason) return { summary: `PR #${pr.number}: ${reason}` };
  const { registry, master, entries } = await readState();
  const result = suggestBeta('auto', registry, master, entries, {
    advisory: false
  });
  if (!result.version) return result;
  const tags = new Map(
    runGit(
      'for-each-ref',
      '--format=%(refname:strip=2) %(objectname) %(*objectname)',
      'refs/tags/v*-beta.*'
    )
      .split('\n')
      .filter(Boolean)
      .map((row) => {
        const [name, object, peeled] = row.split(' ');
        return [name, peeled || object];
      })
  );
  if (mode === 'publish') {
    await checkContinuity({
      first,
      version: result.version,
      beta: registry['dist-tags'].beta,
      tags,
      readSource
    });
  }
  for (const commit of tags.values())
    if (commit === sha)
      return {
        summary:
          'This commit already has a beta tag. Skipping duplicate release.'
      };
  return {
    version: result.version,
    summary:
      `PR #${pr.number} at \`${sha}\` · ${mode === 'verify' ? 'Verification only. No upload or tag.' : 'Automatic beta release.'}${pending}\n\n` +
      result.summary
  };
}

async function run() {
  const env = process.env;
  const ci = JSON.parse(
    readFileSync(env.GITHUB_EVENT_PATH, 'utf8')
  ).workflow_run;
  if (
    env.GITHUB_REPOSITORY !== repo ||
    env.GITHUB_EVENT_NAME !== 'workflow_run' ||
    env.GITHUB_REF !== 'refs/heads/master' ||
    ci?.head_sha !== env.GITHUB_SHA ||
    ci.head_branch !== 'master' ||
    ci.head_repository?.full_name !== repo ||
    ci.event !== 'push' ||
    ci.conclusion !== 'success' ||
    ci.path !== '.github/workflows/main.yml'
  )
    throw new Error(
      'Expected successful master push CI for this exact commit.'
    );
  const { version, summary } = await planBeta({
    sha: ci.head_sha,
    mode: env.AUTO_BETA_MODE,
    first: env.AUTO_BETA_FIRST_VERSION
  });
  console.log(summary);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  if (version)
    appendFileSync(
      env.GITHUB_OUTPUT,
      `version=${version}\nmode=${env.AUTO_BETA_MODE}\n`
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await run();
