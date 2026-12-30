import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import AdmZip from 'adm-zip';
import { expect, it, vi } from 'vitest';

import { type BackendContext, writeFcConfig } from '../../src/build/backend';
import { writeNodeRuntime } from '../../src/build/node/runtime';

it.each([
  ['backend', 'v24.22.3', 'nodejs24'],
  ['handler', undefined, 'nodejs22'],
  ['handler', 'nodejs26', 'nodejs26']
])(
  'traces the %s for %s using the configured EFC runtime',
  async (kind, runtime, target) => {
    const workDir = mkdtempSync(join(tmpdir(), 'esa-efc-'));
    const root = join(workDir, 'app');
    const fcDir = join(workDir, 'fc');
    const pkg = join(root, 'node_modules', 'conditional');
    const handler = kind === 'handler';
    const entry = join(root, handler ? 'api/test.cjs' : 'server.cjs');
    try {
      mkdirSync(pkg, { recursive: true });
      mkdirSync(join(root, 'api'));
      mkdirSync(fcDir);
      writeFileSync(join(root, 'package.json'), '{"main":"server.cjs"}');
      writeFileSync(entry, "module.exports = require('conditional')");
      // Match the array-shaped conditional exports used by Express dependencies.
      writeFileSync(
        join(pkg, 'package.json'),
        JSON.stringify({
          name: 'conditional',
          exports: {
            '.': [{ 'module-sync': './require.mjs', default: './index.js' }]
          }
        })
      );
      writeFileSync(
        join(pkg, 'require.mjs'),
        "export { default } from './index.js'"
      );
      writeFileSync(join(pkg, 'index.js'), 'module.exports = () => {}');
      const log = vi.fn();
      const ctx = {
        root,
        workDir,
        fcDir,
        log,
        warnings: [],
        config: { regionFunction: { runtime } },
        requestedNode: '22.x'
      } as unknown as BackendContext;
      await writeNodeRuntime(
        ctx,
        ['express'],
        handler ? undefined : entry,
        handler ? [entry] : undefined
      );
      expect(await writeFcConfig(ctx)).toBe(target);
      const zip = new AdmZip(join(fcDir, 'code.zip'));
      for (const name of ['require.mjs', 'index.js', 'package.json']) {
        expect(zip.getEntry('node_modules/conditional/' + name)).toBeTruthy();
      }
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('EFC trace target=' + target)
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
);
