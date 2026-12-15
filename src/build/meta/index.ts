import fs from 'node:fs/promises';
import path from 'node:path';

import { measureDirectory } from '../artifactStats.js';
import type { BackendContext, BackendResult } from '../backend.js';
import { runTool } from '../commands.js';
import { isNuxtStaticBuild } from '../detect.js';
import { writeRuntimeHooks } from '../node/runtimeHooks.js';
import { zipRuntime } from '../node/zip.js';

import { captureMeta, nuxtAssets, type NuxtBuildStart } from './nuxt.js';
import { info, outputPath } from './paths.js';

export { captureMeta };

const pcgOutput = '.pcg/output';
const supported = new Set([
  'nextjs',
  'astro',
  'nuxtjs',
  'nitro',
  'tanstack-start',
  'solidstart',
  'sveltekit',
  'react-router',
  'remix',
  'vike',
  'vite'
]);

async function preparePcg(ctx: BackendContext, framework: string) {
  if (!supported.has(framework))
    throw new Error('Unsupported PCG framework: ' + framework);
  await outputPath(ctx.root, pcgOutput);
  ctx.log('Detected meta-framework (' + framework + '), using pcg build path.');
  const tool = await ctx.tools.acquire('pcg');
  ctx.releasePcg = tool.release;
  const pcg = (phase: 'prepare' | 'package') =>
    ctx.tools.measure('pcg', phase, () =>
      runTool(
        'node',
        [
          tool.entry,
          phase,
          '--framework',
          framework === 'nuxtjs' ? 'nuxt' : framework,
          '--dir',
          '.',
          ...(phase === 'package' ? ['--out-dir', pcgOutput] : [])
        ],
        ctx.root,
        ctx.env
      )
    );
  const { build } = ctx.plan;
  const automatic = build.source === 'default';
  const special =
    automatic && build.kind === 'script' && build.script !== 'build'
      ? build.script
      : undefined;
  const native = automatic && build.kind === 'native';
  if (!special && !native) {
    await pcg('prepare');
  } else {
    // Prepare wraps scripts.build. Preserve lifecycle hooks on the actual
    // selected script, and let its body keep invoking the original build.
    const manifest = path.join(ctx.root, 'package.json');
    const original = await fs.readFile(manifest, 'utf8');
    const pkg = JSON.parse(original);
    const scripts = { ...pkg.scripts };
    pkg.scripts = {
      ...scripts,
      build: special ? scripts[special] : build.command
    };
    try {
      await fs.writeFile(manifest, JSON.stringify(pkg, null, 2) + '\n');
      await pcg('prepare');
      if (special) {
        const prepared = JSON.parse(await fs.readFile(manifest, 'utf8'));
        prepared.scripts = { ...scripts, [special]: prepared.scripts.build };
        await fs.writeFile(manifest, JSON.stringify(prepared, null, 2) + '\n');
      } else {
        ctx.plan.build = { ...build, command: 'node .pcg/build.cjs' };
      }
    } catch (error) {
      await fs.writeFile(manifest, original);
      throw error;
    }
  }
  return async (): Promise<BackendResult> => {
    // Package checks the receipt of this invocation. Never fall back to an
    // existing output directory when it fails, or rerun the user's build.
    await pcg('package');
    const source = await outputPath(ctx.root, path.join(pcgOutput, 'fc'));
    const start = await outputPath(ctx.root, path.join(source, 'start.mjs'));
    if (!(await info(start))?.isFile()) {
      throw Object.assign(new Error('Missing PCG output fc/start.mjs.'), {
        code: 'ARTIFACTS_NOT_FOUND'
      });
    }
    await writeRuntimeHooks(source);
    ctx.log('Packing pcg fc/ into code.zip.');
    await zipRuntime(source, path.join(ctx.fcDir, 'code.zip'), {
      artifactStats: ctx.artifactStats,
      warnings: ctx.warnings
    });
    const assets = await outputPath(ctx.root, path.join(pcgOutput, 'assets'));
    const cache = await outputPath(ctx.root, path.join(pcgOutput, 'isr-cache'));
    await measureDirectory(ctx.artifactStats, 'isr_cache', cache);
    const hasAssets = (await info(assets))?.isDirectory();
    const files = await fs
      .readdir(cache)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
    return {
      hasBackend: true,
      generatedAssetsDir: hasAssets ? assets : undefined,
      assetsDirectory: '',
      isrCacheDir: files.length ? cache : undefined
    };
  };
}

/** Called after dependency installation. The caller runs the main command
 * exactly once between prepareMeta and its returned packaging callback. */
export async function prepareMeta(
  ctx: BackendContext,
  start?: NuxtBuildStart
): Promise<() => Promise<BackendResult>> {
  const { framework, renderMode, build } = ctx.plan;
  const nuxt = framework === 'nuxtjs';
  const nuxtStart = start ?? (nuxt ? await captureMeta(ctx) : undefined);
  let prepare =
    ctx.allowed && renderMode === 'server' && !!framework && !!build.command;
  if (prepare && nuxt) {
    const manifest = JSON.parse(
      await fs.readFile(path.join(ctx.root, 'package.json'), 'utf8')
    );
    prepare = !isNuxtStaticBuild(build.command, manifest.scripts);
  }
  const pack =
    prepare && framework ? await preparePcg(ctx, framework) : undefined;
  return async () => {
    if (nuxtStart) {
      const assets = await nuxtAssets(ctx, nuxtStart, !!pack);
      if (assets !== undefined) return { hasBackend: false, ...assets };
    }
    return pack ? pack() : { hasBackend: false };
  };
}
