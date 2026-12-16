import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const ghArgs = ['api', '--hostname', 'github.com', '--paginate', '--slurp'];
const repo = process.env.GITHUB_REPOSITORY;
const pr = process.env.PR_NUMBER;
const head = process.env.PR_HEAD_SHA;
const merge = process.env.GITHUB_SHA;
const platforms = JSON.parse(process.env.EXPECTED_PLATFORMS);
const title = `PR #${pr} platforms ${merge}`;
const deadline = Date.now() + 120 * 60_000;
const transient =
  /HTTP (408|429|5\d\d)\b|rate limit|timed? ?out|connection (reset|refused)|dial tcp|\bEOF\b|error connecting|can't assign requested address/i;
const succeeded = (entry) =>
  entry?.status === 'completed' && entry.conclusion === 'success';

function remaining() {
  const ms = deadline - Date.now();
  assert(ms > 0, `Timed out after 120 minutes waiting for ${title}`);
  return ms;
}

async function list(endpoint, key) {
  const url = `repos/${repo}/actions/${endpoint}&per_page=100`;
  for (;;) {
    const timeout = Math.min(60_000, remaining());
    try {
      const options = { timeout, maxBuffer: 32 * 1024 * 1024 };
      const { stdout } = await execute('gh', [...ghArgs, url], options);
      const pages = JSON.parse(stdout);
      assert(
        Array.isArray(pages) &&
          pages.every((page) => Array.isArray(page?.[key])),
        `Invalid GitHub ${key} list`
      );
      return pages.flatMap((page) => page[key]);
    } catch (error) {
      if (!error.killed && !transient.test(error.stderr ?? '')) {
        const reason =
          error.stderr?.match(/HTTP \d{3}/)?.[0] ?? error.code ?? error.name;
        throw new Error(`gh api ${endpoint} failed (${reason})`);
      }
      console.log('Retrying a transient GitHub Actions API error');
      await sleep(Math.min(60_000, remaining()));
    }
  }
}

async function latestRun() {
  // New workflows in a PR may not be registered by filename on the default branch.
  const query = `runs?event=pull_request&head_sha=${head}`;
  const runs = await list(query, 'workflow_runs');
  const targetPR = (link) =>
    link.number === Number(pr) && link.head?.sha === head;
  const matching = runs.filter(
    (run) =>
      run.path === '.github/workflows/pr-platforms.yml' &&
      run.event === 'pull_request' &&
      run.head_sha === head &&
      run.display_title === title &&
      (!run.pull_requests?.length || run.pull_requests.some(targetPR))
  );
  return matching.sort(
    (a, b) => b.id - a.id || b.run_attempt - a.run_attempt
  )[0];
}

function requirePlatform(os, run, jobs) {
  // A failed-jobs rerun can carry forward a successful platform from an earlier attempt.
  const name = `Platform (${os})`;
  const matches = jobs.filter(
    (job) =>
      job.name === name &&
      job.run_id === run.id &&
      job.head_sha === head &&
      Number.isInteger(job.run_attempt) &&
      job.run_attempt >= 1 &&
      job.run_attempt <= run.run_attempt
  );
  matches.sort((a, b) => b.run_attempt - a.run_attempt);
  const [job, previous] = matches;
  assert(job, `Missing ${name} in run ${run.id}`);
  assert.notEqual(job.run_attempt, previous?.run_attempt, `Duplicate ${name}`);
  assert(job.labels?.includes(os), `${name} was not assigned to ${os}`);
  assert(succeeded(job), `${name} is ${job.conclusion ?? job.status}`);
}

async function waitForPlatforms() {
  assert(
    process.env.GH_TOKEN &&
      /^[\w.-]+\/[\w.-]+$/.test(repo ?? '') &&
      /^[1-9]\d*$/.test(pr ?? '') &&
      [head, merge].every((sha) => /^[0-9a-f]{40}$/.test(sha ?? '')),
    'Missing or invalid GitHub repository, token, PR number or SHA'
  );
  for (;;) {
    const run = await latestRun();
    if (run?.status === 'completed') {
      const link = `https://github.com/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`;
      assert(succeeded(run), `Platform workflow ${run.conclusion}: ${link}`);
      const jobs = await list(`runs/${run.id}/jobs?filter=all`, 'jobs');
      for (const os of platforms) requirePlatform(os, run, jobs);
      // An additional run or attempt may have started while we read the jobs.
      const current = await latestRun();
      if (
        current?.id === run.id &&
        current.run_attempt === run.run_attempt &&
        succeeded(current)
      ) {
        console.log(`Passed: ${platforms.join(', ')}. ${link}`);
        return;
      }
    }
    console.log(
      `Waiting for ${title}: ${run?.status ?? 'no matching run yet'}`
    );
    await sleep(Math.min(30_000, remaining()));
  }
}

assert(
  Array.isArray(platforms) &&
    (platforms.length === 0 ||
      (platforms.length === 1 && platforms[0] === 'windows-latest')),
  'Expected [] or ["windows-latest"] for PR platform checks'
);
if (platforms.length) await waitForPlatforms();
