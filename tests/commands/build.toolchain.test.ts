import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BuildTools, readToolchain } from '../../src/build/toolchain';

describe('internal build toolchain', () => {
  it('uses the checked-in pins for both tools without sharing mutable state', () => {
    const file = new URL('../../src/build/tools.json', import.meta.url);
    const pins = JSON.parse(readFileSync(file, 'utf8'));
    const first = readToolchain();
    expect(first).toStrictEqual(pins);
    expect(first.tools.pcg.package).toBe('esa-pcg-cli');
    expect(first.tools.builder.package).toBe('esa-builders');
    first.tools.pcg.version = 'modified';
    expect(readToolchain()).toStrictEqual(pins);
  });

  it.each([
    ['builder package in the PCG slot', { package: 'esa-builders' }],
    ['pnpm package synonym', { package: 'npm:esa-pcg-cli' }],
    ['package range', { version: '^0.2.1' }],
    ['floating tag', { version: 'beta' }],
    ['version prefix', { version: 'v1.2.3' }],
    ['registry userinfo', { registry: 'https://user@registry.npmjs.org' }],
    ['registry path', { registry: 'https://registry.npmjs.org/other' }],
    ['unknown origin', { registry: 'https://other.example' }],
    ['short digest', { integrity: 'sha512-AAAA' }],
    ['extra field', { unknown: false }]
  ])('rejects %s before invoking a tool', (_, override) => {
    const dir = mkdtempSync(join(tmpdir(), 'esa-toolchain-test-'));
    try {
      const spec = structuredClone(readToolchain());
      Object.assign(spec.tools.pcg, override);
      writeFileSync(join(dir, 'tools.json'), JSON.stringify(spec));
      expect(() => readToolchain(join(dir, 'tools.json'))).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a failed project command separately from PCG prepare and package', async () => {
    const specs = readToolchain().tools;
    // Exercise a fixed input even when the default tool version changes.
    const fixtureVersion = '1.0.0-test.1';
    specs.pcg.version = fixtureVersion;
    const tools = new BuildTools(specs);
    await tools.measure('pcg', 'install', async () => undefined);
    await tools.measure('pcg', 'prepare', async () => undefined);
    await expect(
      tools.measure('pcg', 'projectBuild', async () => {
        throw new Error('application failed');
      })
    ).rejects.toThrow('application failed');
    expect(tools.records.builder).toBeUndefined();
    expect(tools.records.pcg).toMatchObject({
      targetVersion: fixtureVersion,
      actualVersion: fixtureVersion,
      status: 'failed',
      failedStage: 'projectBuild',
      stages: [
        { name: 'install' },
        { name: 'prepare' },
        { name: 'projectBuild', status: 'failed' }
      ]
    });
  });
});
