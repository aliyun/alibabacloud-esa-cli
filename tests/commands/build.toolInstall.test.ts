import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runTool } from '../../src/build/commands.js';
import {
  installedToolEntry,
  installToolAt,
  withVerifiedTarball
} from '../../src/build/toolInstall.js';

vi.mock('../../src/build/commands.js', () => ({
  runTool: vi.fn(),
  commandEnvironment: () => ({})
}));

const bytes = Buffer.from('the registry tarball');
const spec = {
  package: 'esa-builders',
  version: '0.0.1-beta.3',
  registry: 'https://registry.npmjs.org',
  integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64')
};
let root: string;
let packed: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'esa-install-test-'));
  vi.mocked(runTool)
    .mockReset()
    .mockImplementation(async (_cmd, args, cwd) => {
      if (args[0] === 'pack') {
        expect(args).toContain(spec.package + '@' + spec.version);
        expect(args).toContain(spec.registry);
        packed = path.join(cwd, spec.package + '-' + spec.version + '.tgz');
        await writeFile(packed, bytes);
      }
    });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('pinned tool installer', () => {
  it('hands verified bytes to the chosen installer and removes the temporary tarball', async () => {
    const installed = await withVerifiedTarball(spec, (filename) =>
      readFile(filename)
    );
    expect(installed).toEqual(bytes);
    await expect(readFile(packed)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a checksum mismatch before invoking npm install', async () => {
    await expect(
      installToolAt(root, 'builder', { ...spec, integrity: 'wrong' })
    ).rejects.toMatchObject({
      code: 'INSTALL_FAILED',
      message: expect.stringContaining('integrity mismatch')
    });
    expect(runTool).toHaveBeenCalledTimes(1);
    await expect(readFile(packed)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a package version mismatch and bin paths outside its package', async () => {
    const base = path.join(root, 'node_modules', spec.package);
    await mkdir(base, { recursive: true });
    const manifest = path.join(base, 'package.json');
    const pkg = {
      name: spec.package,
      version: '0.0.1',
      bin: { 'esa-builders': 'cli.js' }
    };
    await writeFile(manifest, JSON.stringify(pkg));
    await expect(installedToolEntry(root, 'builder', spec)).rejects.toThrow(
      'Invalid installed package'
    );
    await writeFile(path.join(root, 'outside.js'), 'outside');
    await writeFile(
      manifest,
      JSON.stringify({
        ...pkg,
        version: spec.version,
        bin: { 'esa-builders': '../../outside.js' }
      })
    );
    await expect(installedToolEntry(root, 'builder', spec)).rejects.toThrow(
      'Invalid executable'
    );
  });
});
