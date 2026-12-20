import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const registry = 'https://registry.npmjs.org';
export const lockPath = 'src/build/tools.json';
export const toolNames = { pcg: 'esa-pcg-cli', builder: 'esa-builders' };
export const digest = (bytes) =>
  'sha512-' + createHash('sha512').update(bytes).digest('base64');

// Run before npm ci in the repository-writing job. Inputs can never select
// a registry, package name, URL, dist-tag or a version range.
function exact(version) {
  if (
    typeof version !== 'string' ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
      version
    )
  )
    throw new Error('Expected an exact npm tool version');
  return version;
}

export async function fromRegistry(name, version) {
  const pkg = toolNames[name];
  const url = registry + '/' + pkg;
  const response = await fetch(url + '/' + exact(version), {
    redirect: 'error'
  });
  if (!response.ok) throw new Error('Cannot read ' + pkg + '@' + version);
  const data = await response.json();
  const tarball = url + '/-/' + pkg + '-' + version + '.tgz';
  if (
    data.name !== pkg ||
    data.version !== version ||
    data.dist?.tarball !== tarball
  )
    throw new Error('Unexpected npm package or tarball URL');
  const archive = await fetch(tarball, { redirect: 'error' });
  if (!archive.ok) throw new Error('Cannot download ' + tarball);
  const integrity = digest(Buffer.from(await archive.arrayBuffer()));
  if (data.dist.integrity !== integrity)
    throw new Error('Tool integrity mismatch: ' + pkg);
  return { package: pkg, version, registry, integrity };
}

// Rebase only the requested fields on the latest integrated state.
export async function selectTools(
  base,
  current,
  changes,
  resolve = fromRegistry
) {
  const desired = structuredClone(current);
  if (!Object.keys(toolNames).some((name) => changes[name]))
    throw new Error('Specify pcg or builder');
  for (const name of Object.keys(toolNames)) {
    if (!changes[name]) continue;
    const next = await resolve(name, exact(changes[name]));
    if (
      !isDeepStrictEqual(current.tools[name], base.tools[name]) &&
      !isDeepStrictEqual(next, current.tools[name])
    )
      throw new Error(
        'Concurrent change to ' + name + '; review the current version'
      );
    desired.tools[name] = next;
  }
  return desired;
}

export async function verifyTools(doc, resolve = fromRegistry) {
  const expected = { schemaVersion: 1, tools: {} };
  for (const name of Object.keys(toolNames))
    expected.tools[name] = await resolve(name, doc.tools[name].version);
  if (!isDeepStrictEqual(doc, expected))
    throw new Error('Unexpected tool lock or digest');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await verifyTools(JSON.parse(readFileSync(lockPath, 'utf8')));
