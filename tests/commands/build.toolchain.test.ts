import {
  mkdirSync,
  realpathSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { runBuild } from '../../src/build/execute';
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

  it.each([
    ['git', 'go', 'go.work', '1.22.12'],
    ['upload', 'python', '.python-version', '3.12'],
    ['local', 'python', '.python-version', '3.12'],
    ['local', 'go', 'go.mod', '1.22.12']
  ])(
    'supplies the repository version file for %s %s builds',
    async (sourceOrigin, language, versionFile, version) => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'esa-builder-')));
      const repo = join(base, 'repo space');
      const root = join(repo, 'apps', 'service');
      const entry = join(base, 'builder.cjs');
      const outDir = join(base, 'result');
      const requestPath = join(base, 'input.json');
      const local = sourceOrigin === 'local';
      try {
        mkdirSync(root, { recursive: true });
        mkdirSync(join(repo, '.git'));
        writeFileSync(join(repo, versionFile), version);
        writeFileSync(join(repo, 'unrelated.txt'), 'not a builder input');
        writeFileSync(
          join(root, 'esa.jsonc'),
          JSON.stringify({ framework: language })
        );
        writeFileSync(join(root, language === 'go' ? 'main.go' : 'app.py'), '');
        writeFileSync(
          requestPath,
          JSON.stringify({
            schemaVersion: 1,
            buildId: 'language',
            projectDir: 'apps/service',
            sourceOrigin,
            contentKind: 'source',
            capabilities: { efc: true }
          })
        );
        writeFileSync(
          entry,
          `
        const fs = require('node:fs'), path = require('node:path');
        const arg = flag => process.argv[process.argv.indexOf(flag) + 1];
        const repo = arg('--repo-root'), dir = arg('--dir');
        const language = ${JSON.stringify(language)}, source = ${JSON.stringify(versionFile)};
        const version = fs.readFileSync(path.join(repo,source),'utf8');
        fs.writeFileSync(path.join(__dirname,'seen.json'), JSON.stringify({
          repo, dir, version, unrelated:fs.existsSync(path.join(repo,'unrelated.txt'))
        }));
        fs.mkdirSync(arg('--out'),{recursive:true});
        fs.writeFileSync(arg('--result'),JSON.stringify({ok:true,selected:true,result:{
          language, mode:'framework', fc:{runtime:'custom',entrypoint:['server']},
          meta:{[language]:version, [language+'Source']:source, other:'omit'}
        }}));
      `
        );
        vi.spyOn(process, 'cwd').mockReturnValue(repo);
        vi.stubEnv('ESA_BUILD_REPORTING', 'artifact_stats');
        vi.spyOn(BuildTools.prototype, 'acquire').mockResolvedValue({
          entry,
          cacheHit: true,
          installDurationMs: 0,
          verificationDurationMs: 0,
          release: async () => {}
        });
        await runBuild({
          root,
          outDir,
          requestPath: local ? undefined : requestPath,
          cliOptions: {}
        });
        const seen = JSON.parse(readFileSync(join(base, 'seen.json'), 'utf8'));
        expect(seen.dir).toBe(join(seen.repo, 'apps', 'service'));
        expect(seen.version).toBe(version);
        if (local) {
          expect(seen.repo).not.toBe(repo);
          expect(seen.unrelated).toBe(false);
        } else {
          expect(seen.repo).toBe(repo);
          const result = JSON.parse(
            readFileSync(join(outDir, 'result.json'), 'utf8')
          );
          expect(result.buildSummary).toMatchObject({
            language,
            languageMode: 'framework',
            languageVersion: version,
            languageVersionSource: versionFile
          });
          expect(result.buildSummary).not.toHaveProperty('other');
        }
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        rmSync(base, { recursive: true, force: true });
      }
    }
  );
});
