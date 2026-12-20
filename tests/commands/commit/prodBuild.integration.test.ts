import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const tempDirs: string[] = [];

afterEach(() => {
  vi.resetModules();

  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100
    });
  }
});

describe('production ER builds', () => {
  it('bundles a JavaScript entry that imports Less', async () => {
    const projectRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'esa-cli-prod-build-')
    );
    tempDirs.push(projectRoot);

    const sourceDir = path.join(projectRoot, 'src');
    const entryPath = path.join(sourceDir, 'index.js');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(
      path.join(sourceDir, 'styles.less'),
      '@brand-color: #123456;\n.regression { color: @brand-color; }\n'
    );
    fs.writeFileSync(
      entryPath,
      "import './styles.less';\nexport const marker = 'less-entry-built';\n"
    );

    const { runBuild } = await import('../../../src/build/execute.js');
    const { default: AdmZip } = await import('adm-zip');
    const { outDir } = await runBuild({
      root: projectRoot,
      cliOptions: { erEntry: 'src/index.js' }
    });
    const zip = new AdmZip(path.join(outDir, 'index.zip'));
    expect(zip.readAsText('routine/index.js')).toContain('less-entry-built');
    expect(fs.existsSync(path.join(projectRoot, '.dev', 'pub.js'))).toBe(false);
  }, 30000);
});

describe('deployment archives produced by esa build', () => {
  function project(files: Record<string, string>) {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'esa-archive-'))
    );
    tempDirs.push(root);
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    return root;
  }

  it.each(['relative', 'absolute', 'link'])(
    'resolves a %s shared ER entry outside the local handler workspace',
    async (mode) => {
      const checkout = project({
        'shared/edge.js': 'export default "shared-entry";',
        'app/api/index.ts': 'export default () => new Response("hello");'
      });
      const root = path.join(checkout, 'app');
      const entry =
        mode === 'absolute'
          ? path.join(checkout, 'shared/edge.js')
          : mode === 'link'
            ? 'linked.js'
            : '../shared/edge.js';
      if (mode === 'link')
        fs.symlinkSync('../shared/edge.js', path.join(root, entry));
      fs.writeFileSync(path.join(root, 'esa.jsonc'), JSON.stringify({ entry }));
      const { runBuild } = await import('../../../src/build/execute.js');
      const { default: AdmZip } = await import('adm-zip');
      const { outDir } = await runBuild({ root, cliOptions: {} });
      const zip = new AdmZip(path.join(outDir, 'index.zip'));
      expect(zip.readAsText('routine/index.js')).toContain('shared-entry');
      expect(zip.getEntry('fc/code.zip')).toBeTruthy();
    },
    30000
  );

  it('compiles typed handlers and ER, normalizes EFC settings and leaves configuration intact', async () => {
    const config = JSON.stringify({
      framework: null,
      entry: 'edge.ts',
      assets: { directory: 'public' },
      regionFunction: {
        runtime: 'nodejs22',
        instanceType: ' test ',
        minInstances: 0,
        concurrency: 2,
        timeout: 86400,
        idleTimeout: 299
      }
    });
    const root = project({
      'esa.jsonc': config,
      'public/page.html': 'page',
      'public/.env': 'private',
      'edge.ts': 'export default {fetch(){return new Response("edge-marker")}}',
      'api/users/[id].ts':
        'export default function handler(){const value:string="api-marker";return new Response(value)}',
      'api/ignore.test.ts': 'throw new Error("not a handler")'
    });
    const { runBuild } = await import('../../../src/build/execute.js');
    const { default: AdmZip } = await import('adm-zip');
    const { outDir, result } = await runBuild({ root, cliOptions: {} });
    const archive = new AdmZip(path.join(outDir, 'index.zip'));
    expect(archive.readAsText('assets/page.html')).toBe('page');
    expect(archive.getEntry('assets/.env')).toBeNull();
    expect(archive.readAsText('routine/index.js')).toContain('edge-marker');
    const conf = JSON.parse(archive.readAsText('fc/conf.jsonc'));
    expect(conf).toEqual({
      runtime: 'nodejs22',
      entrypoint: ['node', '__efc_runtime-bootstrap.mjs'],
      spec: 'test',
      minInstances: 0,
      concurrency: 2,
      timeout: 86400
    });
    expect(result.warnings.join(' ')).toContain('idleTimeout');
    const runtime = new AdmZip(archive.readFile('fc/code.zip')!);
    expect(runtime.readAsText('start.mjs')).toContain('routes.json');
    const routes = JSON.parse(runtime.readAsText('routes.json'));
    expect(routes).toHaveLength(1);
    expect(routes[0].file).toContain('users');
    expect(runtime.readAsText(routes[0].file.replace(/^\.\//, ''))).toContain(
      'api-marker'
    );
    expect(runtime.getEntry('__efc_runtime-hooks.cjs')).toBeTruthy();
    expect(fs.readFileSync(path.join(root, 'esa.jsonc'), 'utf8')).toBe(config);
  }, 30000);

  it('keeps a source entry out of the runtime config and invalidates the previous archive on failure', async () => {
    const root = project({
      'service.ts': 'const message:string="hello"; console.log(message);',
      'esa.jsonc': JSON.stringify({
        regionFunction: { entry: 'service.ts', runtime: 'v24.22.3' }
      })
    });
    const { runBuild } = await import('../../../src/build/execute.js');
    const { default: AdmZip } = await import('adm-zip');
    const { outDir } = await runBuild({ root, cliOptions: {} });
    const zip = path.join(outDir, 'index.zip');
    const archive = new AdmZip(zip);
    const region = JSON.parse(
      archive.readAsText('fc/esa.jsonc')
    ).regionFunction;
    expect(region.entry).toBeUndefined();
    expect(region.runtime).toBe('nodejs24');
    expect(
      JSON.parse(fs.readFileSync(path.join(root, 'esa.jsonc'), 'utf8'))
        .regionFunction.entry
    ).toBe('service.ts');
    fs.unlinkSync(path.join(root, 'service.ts'));
    await expect(runBuild({ root, cliOptions: {} })).rejects.toThrow(
      /does not exist/
    );
    expect(fs.existsSync(zip)).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(path.join(outDir, 'result.json'), 'utf8'))
        .error.stage
    ).toBe('backend');
  }, 30000);

  it('does not leak a prebuilt FC bundle into public assets and rejects a partial bundle', async () => {
    const root = project({
      'index.html': 'page',
      'fc/code.zip': 'legacy',
      'fc/conf.jsonc': '{}'
    });
    const { runBuild } = await import('../../../src/build/execute.js');
    const { default: AdmZip } = await import('adm-zip');
    const options = {
      root,
      cliOptions: { prebuilt: true, assetsDirectory: '.' }
    };
    const { outDir } = await runBuild(options);
    const zip = new AdmZip(path.join(outDir, 'index.zip'));
    expect(zip.readAsText('fc/code.zip')).toBe('legacy');
    expect(zip.getEntry('assets/fc/code.zip')).toBeNull();
    expect(zip.getEntry('fc/esa.jsonc')).toBeNull();
    fs.unlinkSync(path.join(root, 'fc/conf.jsonc'));
    await expect(runBuild(options)).rejects.toThrow(/fc\/conf.jsonc/);
    expect(fs.existsSync(path.join(outDir, 'index.zip'))).toBe(false);
  });

  it('fails on conflicting handler routes even with valid static assets', async () => {
    const root = project({
      'api/[name].js': 'module.exports = () => {};',
      'api/[id].js': 'module.exports = () => {};',
      'public/index.html': 'page'
    });
    const { runBuild } = await import('../../../src/build/execute.js');
    await expect(
      runBuild({ root, cliOptions: { assetsDirectory: 'public' } })
    ).rejects.toThrow(/conflict|ambiguous/i);
    expect(fs.existsSync(path.join(root, '.esa/build/index.zip'))).toBe(false);
  }, 30000);

  it('reports foreign optional native binaries without dropping files from a multi-platform package', async () => {
    const root = project({ 'runtime/optional.node': 'other architecture' });
    const warnings: string[] = [];
    const { zipRuntime } = await import('../../../src/build/node/zip.js');
    const { default: AdmZip } = await import('adm-zip');
    const file = path.join(root, 'code.zip');
    await zipRuntime(path.join(root, 'runtime'), file, { warnings });
    expect(warnings.join(' ')).toContain('optional.node');
    expect(new AdmZip(file).readAsText('optional.node')).toBe(
      'other architecture'
    );
  });

  it('publishes ISR data separately and protects unrelated cache directories', async () => {
    const root = project({ 'page/cache/index.json': '{"value":1}' });
    const { prepareOutput } = await import('../../../src/build/output.js');
    const source = path.join(root, 'page/cache');
    const output = await prepareOutput(root);
    const cache = path.join(output.dir, 'isr-cache');
    try {
      const isrCacheDir = output.stageCache(source);
      expect(fs.existsSync(cache)).toBe(false);
      fs.writeFileSync(output.tempZip, 'zip');
      const { describeArtifact } = await import('../../../src/build/output.js');
      output.finish(
        {
          schemaVersion: 1,
          status: 'success',
          buildId: 'cache',
          stages: [],
          artifact: await describeArtifact(output.tempZip),
          isrCacheDir
        },
        true
      );
      expect(fs.readFileSync(path.join(cache, 'index.json'), 'utf8')).toBe(
        '{"value":1}'
      );
    } finally {
      output.cleanup();
    }
    const next = await prepareOutput(root);
    try {
      expect(fs.existsSync(cache)).toBe(false);
      fs.mkdirSync(cache);
      fs.writeFileSync(path.join(cache, 'keep'), 'unrelated');
      expect(() => next.stageCache(source)).toThrow(/unrelated/);
    } finally {
      next.cleanup();
    }
    expect(fs.readFileSync(path.join(cache, 'keep'), 'utf8')).toBe('unrelated');
  });

  it('respects EFC permission when a legacy source project needs an inferred install', async () => {
    const root = project({
      'package.json': JSON.stringify({
        dependencies: { express: '5' },
        scripts: { build: 'node build.js' }
      }),
      'server.js': 'console.log(42)'
    });
    const { resolveBuildPlan } = await import('../../../src/build/resolve.js');
    const { authorizePlan } = await import('../../../src/build/backend.js');
    for (const efc of [true, false]) {
      const input = {
        projectRoot: root,
        requestMode: true,
        capabilities: { efc }
      };
      const plan = resolveBuildPlan(input);
      expect(plan.legacyEfcFallback).toBeDefined();
      expect(authorizePlan(input, plan)).toBe(efc);
      expect(plan.install.required).toBe(efc);
      expect(plan.build.command).toBe(efc ? 'npm run build' : '');
    }
  });
});
