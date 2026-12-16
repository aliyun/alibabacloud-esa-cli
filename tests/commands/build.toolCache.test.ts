import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireTool } from '../../src/build/toolCache.js';
import {
  installToolAt,
  type NpmToolSpec
} from '../../src/build/toolInstall.js';

vi.mock('../../src/build/toolInstall.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/build/toolInstall.js')>()),
  installToolAt: vi.fn()
}));

const tool = (pkg: string, version: string): NpmToolSpec => ({
  package: pkg,
  version,
  registry: 'https://registry.npmjs.org',
  integrity: 'hash-of-' + pkg + '-' + version
});
const pcg1 = tool('esa-pcg-cli', '1.0.0');
const pcg2 = tool('esa-pcg-cli', '2.0.0');
const builder = tool('esa-builders', '1.0.0');
let home: string;
let root: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'esa-cache-test-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  root = path.join(home, '.esa', 'tools');
  vi.mocked(installToolAt)
    .mockReset()
    .mockImplementation(async (dir, name, spec) => {
      const base = path.join(dir, 'node_modules', spec.package);
      await mkdir(base, { recursive: true });
      const entry = path.join(base, 'cli.js');
      await writeFile(
        path.join(base, 'package.json'),
        JSON.stringify({
          name: spec.package,
          version: spec.version,
          bin: { [name === 'pcg' ? 'pcg' : 'esa-builders']: 'cli.js' }
        })
      );
      await writeFile(entry, spec.version);
      return realpath(entry);
    });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

describe('single-version tool cache', () => {
  it('shares a verified install across simultaneous same-version builds', async () => {
    const leases = await Promise.all(
      [1, 2, 3].map(() => acquireTool('pcg', pcg1))
    );
    expect(installToolAt).toHaveBeenCalledTimes(1);
    expect(leases.filter((lease) => lease.cacheHit)).toHaveLength(2);
    expect(new Set(leases.map((lease) => lease.entry)).size).toBe(1);
    await Promise.all(leases.map((lease) => lease.release()));
  });

  it('keeps the active executable pinned through a version change and a return to the default', async () => {
    const active = await acquireTool('pcg', pcg1);
    const switching = acquireTool('pcg', pcg2);
    await vi.waitFor(() => expect(installToolAt).toHaveBeenCalledTimes(2));
    const independent = await acquireTool('builder', builder);
    expect(await readFile(active.entry, 'utf8')).toBe(pcg1.version);
    await active.release();
    const next = await switching;
    expect(await readFile(next.entry, 'utf8')).toBe(pcg2.version);
    await next.release();
    const restored = await acquireTool('pcg', pcg1);
    expect(restored.cacheHit).toBe(false);
    expect(await readFile(independent.entry, 'utf8')).toBe(builder.version);
    await Promise.all([restored.release(), independent.release()]);
    expect((await readdir(root)).sort()).toEqual([
      '.builder.queue',
      '.pcg.queue',
      'builder',
      'pcg'
    ]);
  });

  it('keeps the previous validated install when the new install fails', async () => {
    await (await acquireTool('pcg', pcg1)).release();
    vi.mocked(installToolAt).mockRejectedValueOnce(
      new Error('integrity mismatch')
    );
    await expect(acquireTool('pcg', pcg2)).rejects.toThrow(
      'integrity mismatch'
    );
    const previous = await acquireTool('pcg', pcg1);
    expect(previous.cacheHit).toBe(true);
    await previous.release();
    expect(await readdir(path.join(root, '.pcg.queue'))).toEqual([]);
    expect((await readdir(root)).sort()).toEqual(['.pcg.queue', 'pcg']);
  });

  it('reinstalls damaged executables and a mismatched runtime', async () => {
    const first = await acquireTool('builder', builder);
    await first.release();
    await writeFile(first.entry, 'damaged');
    const repaired = await acquireTool('builder', builder);
    expect(repaired.cacheHit).toBe(false);
    expect(await readFile(repaired.entry, 'utf8')).toBe(builder.version);
    await repaired.release();
    const receipt = path.join(root, 'builder', 'installed.json');
    const contents = JSON.parse(await readFile(receipt, 'utf8'));
    await writeFile(
      receipt,
      JSON.stringify({ ...contents, runtime: 'another/platform/abi' })
    );
    const rebuilt = await acquireTool('builder', builder);
    expect(rebuilt.cacheHit).toBe(false);
    await rebuilt.release();
    expect(installToolAt).toHaveBeenCalledTimes(3);
  });

  it('recovers an interrupted promotion before reading the cache', async () => {
    await (await acquireTool('pcg', pcg1)).release();
    await rename(path.join(root, 'pcg'), path.join(root, '.pcg.previous'));
    await mkdir(path.join(root, '.pcg.installing-abandoned'));
    // Use a PID outside the OS process range to model an interrupted installer.
    await mkdir(path.join(root, '.pcg.queue', '2147483646.aaaaaaaa.1'));
    const recovered = await acquireTool('pcg', pcg1);
    expect(recovered.cacheHit).toBe(true);
    await recovered.release();
    expect((await readdir(root)).sort()).toEqual(['.pcg.queue', 'pcg']);
    expect(await readdir(path.join(root, '.pcg.queue'))).toEqual([]);
  });
});
