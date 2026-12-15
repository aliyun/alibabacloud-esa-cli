import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import AdmZip from 'adm-zip';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { createArchive } from '../../src/build/archive';
import {
  measureDirectory,
  type ArtifactStats
} from '../../src/build/artifactStats';
import { zipRuntime } from '../../src/build/node/zip';

let root: string;
let out: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'esa-archive-stats-'));
  out = path.join(root, 'out');
  await mkdir(out);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('reports archived assets, routine and existing FC bytes without counting directories or duplicate public files', async () => {
  for (const dir of ['static', 'generated', 'fc'])
    await mkdir(path.join(root, dir));
  await writeFile(path.join(root, 'static/a'), 'first');
  await writeFile(path.join(root, 'generated/a'), 'duplicate');
  await writeFile(path.join(root, 'generated/b'), 'two');
  await writeFile(path.join(root, 'fc/code.zip'), 'bundle');
  await writeFile(path.join(root, 'fc/conf.jsonc'), '{}');
  const artifactStats: ArtifactStats = {};
  await createArchive({
    artifactStats,
    projectRoot: root,
    assetsDirectory: 'static',
    generatedAssetsDir: path.join(root, 'generated'),
    routine: Buffer.from('λ'),
    fc: { directory: path.join(root, 'fc'), generated: false },
    outDir: out,
    zipPath: path.join(out, 'index.zip')
  });
  expect(artifactStats).toEqual({
    assets: { sizeBytes: 8, filesTotal: 2, maxFileSize: 5 },
    routine: { sizeBytes: 2, filesTotal: 1, maxFileSize: 2 },
    fc_zip: { sizeBytes: 6 }
  });
  const zip = new AdmZip(await readFile(path.join(out, 'index.zip')));
  expect(zip.readAsText('assets/a')).toBe('first');
});

it('measures FC source before exclusions and distinguishes an empty directory from missing data', async () => {
  const artifactStats: ArtifactStats = {};
  const source = path.join(root, 'runtime');
  await mkdir(source);
  await measureDirectory(
    artifactStats,
    'isr_cache',
    path.join(root, 'missing')
  );
  expect(artifactStats.isr_cache).toBeUndefined();
  await measureDirectory(artifactStats, 'isr_cache', source);
  expect(artifactStats.isr_cache).toEqual({
    sizeBytes: 0,
    filesTotal: 0,
    maxFileSize: 0
  });
  await writeFile(path.join(source, 'main.js'), 'code');
  await writeFile(path.join(source, 'main.js.map'), 'decoded');
  await symlink('main.js', path.join(source, 'alias'));
  const file = path.join(out, 'code.zip');
  await zipRuntime(source, file, { artifactStats });
  expect(artifactStats.fc_source).toEqual({
    sizeBytes: 11,
    filesTotal: 2,
    maxFileSize: 7
  });
  expect(artifactStats.fc_zip).toEqual({ sizeBytes: (await stat(file)).size });
  expect(new AdmZip(await readFile(file)).getEntry('main.js.map')).toBeNull();
});
