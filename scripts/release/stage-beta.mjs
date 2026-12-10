import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// This runs before npm ci on every release runner. Only the stable and beta
// formats used by this repository are valid, with stable above its betas.
function versionParts(value) {
  const match =
    typeof value === 'string' &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/.exec(
      value
    );
  if (!match || value.length > 256)
    throw new Error('Expected x.y.z or x.y.z-beta.N');
  const parts = match.slice(1, 4).map(Number);
  if (!parts.every(Number.isSafeInteger))
    throw new Error('Invalid version number');
  return [...parts, match[4] === undefined ? Infinity : BigInt(match[4])];
}

const sha = process.env.GITHUB_SHA;
if (
  !/^[0-9a-f]{40}$/.test(sha ?? '') ||
  execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !==
    sha
)
  throw new Error('The checkout must match the verified commit');

const version = process.argv[2];
const next = versionParts(version);
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const current = versionParts(pkg.version);
const difference = next.findIndex((part, i) => part !== current[i]);
if (
  next[3] === Infinity ||
  difference === -1 ||
  next[difference] < current[difference]
)
  throw new Error('Choose a beta version newer than package.json');
if (
  [pkg, lock, lock.packages?.['']].some(
    (entry) => entry?.name !== 'esa-cli' || entry.version !== pkg.version
  )
)
  throw new Error('Package name and version must match the lockfile');

mkdirSync('docs/releases', { recursive: true });
writeFileSync(
  `docs/releases/${version}.md`,
  `# esa-cli ${version}

This beta includes the changes merged into master through [${sha.slice(0, 12)}](https://github.com/aliyun/alibabacloud-esa-cli/commit/${sha}).

Try this preview with \`npm exec --yes --package=esa-cli@${version} -- esa --version\`.
Use the stable release for production.
`,
  { flag: 'wx' }
);
pkg.version = lock.version = lock.packages[''].version = version;
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\n');
console.log(`Staged esa-cli@${version} from ${sha}`);
