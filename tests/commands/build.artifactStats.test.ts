import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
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
import { resolveBuildPlan } from '../../src/build/resolve';
import { compileRoutine } from '../../src/build/routine';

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
    routine: [{ name: 'index.js', contents: Buffer.from('λ') }],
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

it('honors a whitespace ER path before console or detected fallback entries', async () => {
  const input = {
    projectRoot: root,
    requestMode: true,
    projectConfig: { entry: '   ' },
    consoleOptions: { erEntry: 'console.js' },
    detectedDefaults: { entry: 'default.js' }
  };
  const plan = resolveBuildPlan(input);
  expect(plan).toMatchObject({ erEntry: '   ', erEntrySource: 'config' });
  await expect(compileRoutine(input, plan)).rejects.toMatchObject({
    code: 'ARTIFACTS_NOT_FOUND'
  });
});

it.each([
  { requestMode: false, mode: 'local CLI', inlineSource: true },
  { requestMode: true, mode: 'cloud', inlineSource: false }
])('preserves .client.js behavior for $mode builds', async ({
  requestMode,
  inlineSource
}) => {
  const input = {
    projectRoot: root,
    requestMode,
    projectConfig: { entry: 'edge.js' }
  };
  const source = "export default 'browser-only';";
  await writeFile(path.join(root, 'app.client.js'), source);
  await writeFile(
    path.join(root, 'edge.js'),
    "import client from './app.client.js'; export default client;"
  );
  const [file] = await compileRoutine(input, resolveBuildPlan(input));
  const js = Buffer.from(file.contents).toString();
  expect(js).toContain('browser-only');
  expect(js.includes(source)).toBe(inlineSource);
});

it.each([false, true])(
  'bounds cloud ER entries by checkout or extraction root (skip=%s)',
  async (skipFunctionBuild) => {
    const checkout = path.join(await realpath(root), 'checkout');
    const projectRoot = path.join(checkout, 'apps/web');
    await mkdir(projectRoot, { recursive: true });
    await mkdir(path.join(checkout, 'packages'));
    await writeFile(
      path.join(checkout, 'packages/edge.js'),
      'export default 42;'
    );
    await writeFile(path.join(root, 'outside.js'), 'export default 123;');
    await symlink(
      '../../packages/edge.js',
      path.join(projectRoot, 'shared.js')
    );
    await symlink('../../../outside.js', path.join(projectRoot, 'escape.js'));
    const compile = (entry: string, boundary = checkout) => {
      const input = {
        projectRoot,
        requestMode: true,
        projectConfig: { entry, skipFunctionBuild }
      };
      return compileRoutine(input, resolveBuildPlan(input), boundary);
    };
    for (const entry of ['../../packages/edge.js', '/shared.js']) {
      const [file] = await compile(entry);
      expect(Buffer.from(file.contents).toString()).toContain('42');
      await expect(compile(entry, projectRoot)).rejects.toMatchObject({
        code: 'INVALID_ENTRY'
      });
    }
    for (const entry of ['../../../outside.js', 'escape.js']) {
      await expect(compile(entry)).rejects.toMatchObject({
        code: 'INVALID_ENTRY'
      });
    }
  }
);

it('archives and measures all outputs emitted by the ER compiler', async () => {
  await writeFile(
    path.join(root, 'edge.js'),
    "import './style.css'; export const value = 1;"
  );
  await writeFile(path.join(root, 'style.css'), 'body { color: red; }');
  const input = {
    projectRoot: root,
    projectConfig: { entry: 'edge.js' },
    requestMode: true
  };
  const plan = resolveBuildPlan(input);
  const artifactStats: ArtifactStats = {};
  const zipPath = path.join(out, 'index.zip');
  await createArchive({
    artifactStats,
    projectRoot: root,
    assetsDirectory: '',
    routine: await compileRoutine(input, plan),
    outDir: out,
    zipPath
  });
  const zip = new AdmZip(await readFile(zipPath));
  const js = zip.readFile('routine/index.js')!;
  const css = zip.readFile('routine/index.css')!;
  expect(js.toString()).toContain('value');
  expect(css.toString()).toContain('color:red');
  expect(artifactStats.routine).toEqual({
    sizeBytes: js.length + css.length,
    filesTotal: 2,
    maxFileSize: Math.max(js.length, css.length)
  });
});

it('ships generated names unchanged and applies cloud quotas to the merged assets', async () => {
  const generatedAssetsDir = path.join(root, 'generated');
  await mkdir(path.join(generatedAssetsDir, 'node_modules/pkg'), {
    recursive: true
  });
  await writeFile(
    path.join(generatedAssetsDir, 'node_modules/pkg/index.js'),
    'dependency'
  );
  await writeFile(path.join(generatedAssetsDir, 'esa.jsonc'), 'config');
  await writeFile(path.join(generatedAssetsDir, 'a'), 'overridden');
  await writeFile(path.join(generatedAssetsDir, 'b'), 'hello');
  await mkdir(path.join(root, 'static'));
  await writeFile(path.join(root, 'static/a'), 'abc');
  await writeFile(path.join(root, 'static/c'), 'c');
  await writeFile(path.join(root, 'static/esa.jsonc'), 'hidden');
  const artifactStats: ArtifactStats = {};
  const zipPath = path.join(out, 'index.zip');
  const archive = (maxAssetFiles: number, maxSingleAssetBytes: number) =>
    createArchive({
      projectRoot: root,
      assetsDirectory: 'static',
      generatedAssetsDir,
      limits: { maxAssetFiles, maxSingleAssetBytes },
      artifactStats,
      outDir: out,
      zipPath
    });
  await expect(archive(1, 1)).rejects.toMatchObject({
    code: 'QUOTA_EXCEEDED',
    message: 'Total file count exceeds limit: 3 > 1'
  });
  expect(artifactStats.assets).toEqual({
    sizeBytes: 9,
    filesTotal: 3,
    maxFileSize: 5
  });
  await expect(archive(3, 1)).rejects.toMatchObject({
    code: 'QUOTA_EXCEEDED',
    message: 'Max file size exceeds limit: 5B > 1B, file name: b'
  });
  await archive(3, 5);
  const zip = new AdmZip(await readFile(zipPath));
  expect(zip.readAsText('assets/a')).toBe('abc');
  expect(zip.readAsText('assets/esa.jsonc')).toBe('config');
  expect(zip.readAsText('assets/node_modules/pkg/index.js')).toBe('dependency');
});

it('checks the selected directory, its links and the final file count within the source tree', async () => {
  const boundary = path.join(await realpath(root), 'checkout');
  const projectRoot = path.join(boundary, 'app');
  const shared = path.join(boundary, 'shared');
  await mkdir(projectRoot, { recursive: true });
  await mkdir(path.join(shared, 'empty'), { recursive: true });
  const zipPath = path.join(out, 'index.zip');
  const archive = (assetsDirectory: string) =>
    createArchive({
      projectRoot,
      assetBoundary: boundary,
      assetsSource: 'config',
      assetsDirectory,
      outDir: out,
      zipPath
    });

  await expect(archive('../shared')).rejects.toMatchObject({
    code: 'ARTIFACTS_NOT_FOUND'
  });
  await writeFile(path.join(shared, 'zero'), '');
  await expect(archive('../shared')).resolves.toMatchObject({ fileCount: 1 });
  await rm(zipPath);
  await mkdir(path.join(root, 'private'));
  await writeFile(path.join(root, 'private/key.txt'), 'fixture');
  await symlink('../../private', path.join(projectRoot, 'outside'));
  await expect(archive('outside')).rejects.toMatchObject({
    code: 'INVALID_ASSET_PATH'
  });
  const link = path.join(shared, 'alias');
  for (const target of [
    '../../private/key.txt',
    '../../private',
    '.',
    'alias'
  ]) {
    await symlink(target, link);
    await expect(archive('../shared')).rejects.toMatchObject({
      code: 'INVALID_ASSET_PATH'
    });
    await rm(link);
  }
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
