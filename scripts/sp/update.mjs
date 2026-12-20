import { setTimeout as sleep } from 'node:timers/promises';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { lockPath, selectTools, verifyTools } from './tools.mjs';

const repo = 'aliyun/alibabacloud-esa-cli';
const target = 'test/cli-sp-1220';
const sha = /^[0-9a-f]{40}$/;

async function github(path, method = 'GET', body) {
  const response = await fetch(
    'https://api.github.com/repos/' + repo + '/' + path,
    {
      method,
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + process.env.GH_TOKEN,
        'Content-Type': 'application/json'
      },
      body: body && JSON.stringify(body)
    }
  );
  if (!response.ok)
    throw new Error(method + ' ' + path + ': HTTP ' + response.status);
  return response.status === 204 ? null : response.json();
}

const tip = async () => (await github('git/ref/heads/' + target)).object.sha;
const topic = () => 'test/cli-sp-tools-' + process.env.GITHUB_RUN_ID;
const output = (key, value) =>
  appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');

async function readLock(commit) {
  if (!sha.test(commit)) throw new Error('Invalid commit');
  const blob = await github('contents/' + lockPath + '?ref=' + commit);
  return JSON.parse(Buffer.from(blob.content, 'base64'));
}

export function verifyPull(pull, commit, { base, head, branch }) {
  const file = commit.files?.[0];
  if (
    !sha.test(base) ||
    !sha.test(head) ||
    pull.state !== 'open' ||
    pull.draft ||
    pull.user.login !== 'github-actions[bot]' ||
    pull.base.repo.full_name !== repo ||
    pull.base.ref !== target ||
    pull.base.sha !== base ||
    pull.head.repo.full_name !== repo ||
    pull.head.ref !== branch ||
    pull.head.sha !== head ||
    pull.commits !== 1 ||
    pull.changed_files !== 1 ||
    commit.sha !== head ||
    commit.parents.length !== 1 ||
    commit.parents[0].sha !== base ||
    commit.files.length !== 1 ||
    file.filename !== lockPath ||
    file.status !== 'modified'
  )
    throw new Error('Refusing to merge an unexpected PR, commit or diff');
}

async function prepare() {
  const base = await tip();
  const requested = process.env.BASE_SHA;
  if (!sha.test(requested))
    throw new Error('Supply the full reviewed sp base SHA');
  const comparison = await github(
    'compare/' + requested + '...' + base + '?per_page=1'
  );
  if (comparison.merge_base_commit.sha !== requested)
    throw new Error('Base is not part of the integration history');
  const current = await readLock(base);
  const desired = await selectTools(await readLock(requested), current, {
    pcg: process.env.PCG,
    builder: process.env.BUILDER
  });
  await verifyTools(desired);
  if (isDeepStrictEqual(current, desired)) {
    console.log('Already integrated at ' + base + '. No empty PR.');
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      'No changes. Verify the [release for this commit](https://github.com/' +
        repo +
        '/actions/workflows/release-sp.yml?query=branch%3A' +
        target +
        '). If the release failed, rerun its failed job. If dispatch failed, dispatch release-sp.yml explicitly for ' +
        base +
        '.\n'
    );
    return;
  }
  const branch = topic();
  const title =
    'chore: pin PCG ' +
    desired.tools.pcg.version +
    ' and Builder ' +
    desired.tools.builder.version;
  // Only create the bot ref after generating its one-file commit. A retry
  // may reuse that exact commit but may never overwrite an existing ref.
  const tree = await github('git/trees', 'POST', {
    base_tree: (await github('git/commits/' + base)).tree.sha,
    tree: [
      {
        path: lockPath,
        mode: '100644',
        type: 'blob',
        content: JSON.stringify(desired, null, 2) + '\n'
      }
    ]
  });
  const refs = await github('git/matching-refs/heads/' + branch);
  let head = refs.find((ref) => ref.ref === 'refs/heads/' + branch)?.object.sha;
  if (head) {
    const previous = await github('git/commits/' + head);
    if (
      previous.tree.sha !== tree.sha ||
      previous.parents.length !== 1 ||
      previous.parents[0].sha !== base
    )
      throw new Error('Request branch changed; refusing to overwrite it');
  } else {
    head = (
      await github('git/commits', 'POST', {
        message: title,
        tree: tree.sha,
        parents: [base]
      })
    ).sha;
    await github('git/refs', 'POST', {
      ref: 'refs/heads/' + branch,
      sha: head
    });
  }
  const [open] = await github(
    'pulls?state=open&base=' + target + '&head=aliyun:' + branch
  );
  const pull =
    open ??
    (await github('pulls', 'POST', { title, head: branch, base: target }));
  if (!Number.isSafeInteger(pull.number) || !sha.test(head))
    throw new Error('Invalid PR response');
  output('base', base);
  output('head', head);
  output('pr', pull.number);
  console.log(pull.html_url);
}

async function merge() {
  const { PR: number, BASE: base, HEAD_SHA: head } = process.env;
  if (!/^[1-9]\d*$/.test(number) || !sha.test(base) || !sha.test(head))
    throw new Error('Invalid tested PR identity');
  const pull = await github('pulls/' + number);
  let merged = pull.merge_commit_sha;
  if (!pull.merged) {
    const commit = await github('commits/' + head);
    verifyPull(pull, commit, { base, head, branch: topic() });
    if ((await tip()) !== base)
      throw new Error('Integration head changed; recheck the PR');
    // A PR can be retargeted between GET and PUT. Only advance the fixed
    // integration ref, without force. Concurrent descendants fail fast.
    const next = await github('git/commits', 'POST', {
      message: 'Merge pull request #' + number + ' from aliyun/' + topic(),
      tree: commit.commit.tree.sha,
      parents: [base, head]
    });
    const ref = await github('git/refs/heads/' + target, 'PATCH', {
      sha: next.sha,
      force: false
    });
    if (ref.object.sha !== next.sha)
      throw new Error('Unexpected integration ref');
    merged = next.sha;
    for (let i = 0; i < 10; i++) {
      const updated = await github('pulls/' + number);
      if (
        updated.merged &&
        updated.merge_commit_sha === merged &&
        updated.base.ref === target
      )
        break;
      if (i === 9)
        throw new Error('Verify the PR merge before dispatching a release');
      await sleep(2000);
    }
  }
  if (!sha.test(merged) || (await tip()) !== merged)
    throw new Error('A newer integration superseded this merge');
  const result = await github('git/commits/' + merged);
  if (
    !isDeepStrictEqual(
      result.parents.map((p) => p.sha),
      [base, head]
    ) ||
    result.tree.sha !== (await github('git/commits/' + head)).tree.sha
  )
    throw new Error('Merged tree differs from tested tree');
  output('commit', merged);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (
    process.env.GITHUB_REPOSITORY !== repo ||
    process.env.GITHUB_REF !== 'refs/heads/' + target ||
    process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    !/^[1-9]\d*$/.test(process.env.GITHUB_RUN_ID)
  )
    throw new Error('Expected a dispatch on the integration branch');
  if (process.argv[2] === 'prepare') await prepare();
  else if (process.argv[2] === 'merge') await merge();
  else throw new Error('Expected prepare or merge');
}
