import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import semver from 'semver';

import type { BackendContext } from '../backend.js';

import { info, inside, outputPath } from './paths.js';

export interface NuxtBuildStart {
  time: number;
  files: Map<string, string | undefined>;
}

interface Output {
  dir: string;
  publicDir: string;
  serverDir: string;
  baseURL: string;
}

function explicitAssets(ctx: BackendContext) {
  const { assetsDirectory, assetsSource } = ctx.plan;
  if (!assetsDirectory || !['cli', 'config', 'console'].includes(assetsSource))
    return;
  return path.resolve(
    ctx.root,
    assetsSource === 'cli'
      ? assetsDirectory
      : assetsDirectory.replace(/^\//, '')
  );
}

async function revision(file: string) {
  const stat = await info(file);
  if (!stat?.isFile()) return;
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

export async function captureMeta(
  ctx: BackendContext
): Promise<NuxtBuildStart | undefined> {
  if (ctx.plan.framework !== 'nuxtjs') return;
  const root = await fs.realpath(ctx.root);
  const files = new Map<string, string | undefined>();
  const output = path.join(root, '.output');
  const candidates = ['nitro.json', 'public/index.html', 'public/200.html'].map(
    (f) => path.join(output, f)
  );
  const assets = explicitAssets(ctx);
  if (
    assets &&
    path.basename(assets) === 'public' &&
    inside(ctx.root, assets)
  ) {
    candidates.push(
      path.join(
        root,
        path.relative(ctx.root, path.dirname(assets)),
        'nitro.json'
      )
    );
  }
  for (const file of candidates) files.set(file, await revision(file));
  return { time: Date.now(), files };
}

async function fresh(file: string, start: NuxtBuildStart) {
  const stat = await info(file);
  if (!stat?.isFile()) return false;
  // Custom paths are unknown before Nuxt loads its production config.
  return start.files.has(file)
    ? start.files.get(file) !== (await revision(file))
    : stat.ctimeMs >= start.time;
}

const loadConfig = `
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const cwd=process.cwd();
const project=createRequire(path.join(cwd,'package.json'));
const nuxt=createRequire(project.resolve('nuxt/package.json'));
let kit;
try { kit=nuxt.resolve('@nuxt/kit'); } catch { kit=project.resolve('@nuxt/kit'); }
const { loadNuxtConfig }=await import(pathToFileURL(kit).href);
const config=await loadNuxtConfig({cwd,envName:'production',overrides:{dev:false}});
process.send({baseURL:config.app?.baseURL??'/',output:config.nitro?.output??{}});
process.disconnect();
`;

interface NuxtConfig {
  baseURL: string;
  output: Partial<Omit<Output, 'baseURL'>>;
}

// Nuxt config is executable project code. Only load it after a real build, in
// its own process with the project's Node version and filtered environment.
function readConfig(ctx: BackendContext): Promise<NuxtConfig> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['--input-type=module', '-e', loadConfig], {
      cwd: ctx.root,
      env: { ...ctx.env, NODE_ENV: 'production', NUXT_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc']
    });
    let message: NuxtConfig | undefined;
    child.once('message', (value: NuxtConfig) => {
      message = value;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0 || !message?.output) {
        reject(
          new Error(`Nuxt configuration loading failed (${signal || code}).`)
        );
      } else resolve(message);
    });
  });
}

async function directories(
  ctx: BackendContext,
  start: NuxtBuildStart
): Promise<Output> {
  const { baseURL, output } = await readConfig(ctx);
  const resolve = (dir: string) => outputPath(ctx.root, dir);
  let dir = await resolve(output.dir ?? '.output');
  const assets = explicitAssets(ctx);
  if (assets && !output.publicDir && path.basename(assets) === 'public') {
    // The shell command can set a different output directory than the one
    // seen while reloading Nuxt's config. Never choose between two fresh builds.
    const declared = await resolve(path.dirname(assets));
    if (
      declared !== dir &&
      (await fresh(path.join(declared, 'nitro.json'), start))
    ) {
      if (await fresh(path.join(dir, 'nitro.json'), start))
        throw new Error(
          'Ambiguous Nuxt output: multiple fresh nitro.json files.'
        );
      dir = declared;
    }
  }
  return {
    dir,
    baseURL,
    publicDir: await resolve(output.publicDir ?? path.join(dir, 'public')),
    serverDir: await resolve(output.serverDir ?? path.join(dir, 'server'))
  };
}

async function identity(output: Output, start: NuxtBuildStart) {
  const file = path.join(output.dir, 'nitro.json');
  const metadata = await fs
    .readFile(file, 'utf8')
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
  if (metadata !== undefined) {
    let preset: unknown;
    try {
      preset = JSON.parse(metadata)?.preset;
    } catch {
      throw new Error('Invalid Nuxt nitro.json.');
    }
    if (typeof preset !== 'string' || !preset)
      throw new Error('Missing Nuxt preset in nitro.json.');
    if (preset !== 'static') return 'server';
    if (!(await fresh(file, start))) return;
    if (!(await info(output.publicDir))?.isDirectory()) {
      throw Object.assign(
        new Error('Nuxt public output directory not found.'),
        { code: 'ARTIFACTS_NOT_FOUND' }
      );
    }
    return 'static';
  }
  if ((await info(path.join(output.serverDir, 'index.mjs')))?.isFile())
    return 'server';
  if (
    (await fresh(path.join(output.publicDir, 'index.html'), start)) ||
    (await fresh(path.join(output.publicDir, '200.html'), start))
  )
    return 'static';
}

// With no EFC permission only independent static files or an explicit ER
// outside Nitro's output can be delivered. Never ship SSR public/ by itself.
async function independent(ctx: BackendContext, output: Output) {
  const roots = [output.dir, output.publicDir, output.serverDir];
  const assets = explicitAssets(ctx);
  const physical = assets && (await fs.realpath(assets).catch(() => undefined));
  const { erEntry, erEntrySource } = ctx.plan;
  const er =
    erEntry &&
    erEntrySource !== 'default' &&
    (await fs
      .realpath(
        path.resolve(
          ctx.root,
          erEntrySource === 'cli' ? erEntry : erEntry.replace(/^\//, '')
        )
      )
      .catch(() => undefined));
  const hasER =
    er && (await info(er))?.isFile() && roots.every((dir) => !inside(dir, er));
  if (physical && !roots.some((dir) => inside(dir, physical))) {
    if (
      roots.some((dir) => inside(physical, dir)) ||
      !(await info(physical))?.isDirectory()
    )
      return;
    if (
      hasER ||
      (await info(path.join(physical, 'index.html')))?.isFile() ||
      (await info(path.join(physical, '200.html')))?.isFile()
    )
      return ctx.plan.assetsDirectory;
  } else if (hasER && (!assets || physical)) return '';
}

async function nuxtMajor(ctx: BackendContext) {
  try {
    const req = createRequire(path.join(ctx.root, 'package.json'));
    const pkg = JSON.parse(
      await fs.readFile(req.resolve('nuxt/package.json'), 'utf8')
    );
    const version =
      typeof pkg.version === 'string' ? semver.parse(pkg.version) : null;
    if (version && !version.prerelease.length) return version.major;
  } catch (cause) {
    if (
      !['MODULE_NOT_FOUND', 'ENOENT'].includes(
        (cause as NodeJS.ErrnoException).code ?? ''
      )
    )
      throw cause;
  }
}

export async function nuxtAssets(
  ctx: BackendContext,
  start: NuxtBuildStart,
  prepared: boolean
) {
  const major = await nuxtMajor(ctx);
  if (major === 2 && explicitAssets(ctx))
    return prepared ? undefined : { assetsDirectory: ctx.plan.assetsDirectory };
  const output =
    major === 3 || major === 4 ? await directories(ctx, start) : undefined;
  const kind = output && (await identity(output, start));
  if (kind !== 'static' || !output) {
    if (prepared) return;
    const independentAssets =
      !ctx.allowed && output ? await independent(ctx, output) : undefined;
    if (independentAssets !== undefined)
      return { assetsDirectory: independentAssets };
    throw new Error(
      kind === 'server'
        ? 'Nuxt server output requires PCG preparation before the build.'
        : 'Nuxt output could not be identified. Please check the Nuxt output configuration.'
    );
  }
  if (explicitAssets(ctx)) return { assetsDirectory: ctx.plan.assetsDirectory };
  const { baseURL, publicDir } = output;
  const prefix =
    typeof baseURL === 'string'
      ? baseURL.replace(/^\//, '').replace(/\/$/, '')
      : '';
  if (
    typeof baseURL !== 'string' ||
    !baseURL.startsWith('/') ||
    /[\\\0?#]/.test(baseURL) ||
    (baseURL !== '/' &&
      prefix.split('/').some((part) => !part || part === '.' || part === '..'))
  ) {
    throw new Error('Unsafe Nuxt app.baseURL.');
  }
  let generatedAssetsDir = publicDir;
  if (prefix) {
    generatedAssetsDir = await fs.mkdtemp(
      path.join(ctx.workDir, 'nuxt-public-')
    );
    await fs.cp(publicDir, path.join(generatedAssetsDir, prefix), {
      recursive: true
    });
  }
  return { assetsDirectory: '', generatedAssetsDir };
}
