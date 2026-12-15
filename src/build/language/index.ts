import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { BackendContext, BackendResult } from '../backend.js';
import { runTool } from '../commands.js';
import { zipRuntime } from '../node/zip.js';

import { createStartScript } from './start.js';

const START_SCRIPT = '.esa-start.sh';

interface BuilderResponse {
  ok: boolean;
  selected?: boolean;
  result?: {
    fc: { entrypoint: string[]; env?: Record<string, string> };
    staticDir?: string;
    warnings?: { code: string; message: string }[];
  };
  error?: { code: string; message: string };
}

function failure(code: string, message: string, cause?: unknown) {
  const exitCode = (cause as { exitCode?: number } | undefined)?.exitCode;
  return Object.assign(new Error(message), { code, exitCode });
}

function builderConfig({ plan, config }: BackendContext) {
  const explicit = (source: string) =>
    ['cli', 'config', 'console'].includes(source);
  const region = config.regionFunction as Record<string, unknown> | undefined;
  const concurrency = region?.concurrency;
  return {
    ...(explicit(plan.install.source) && {
      installCommand: plan.install.command
    }),
    ...(explicit(plan.build.source) && { buildCommand: plan.build.command }),
    ...(typeof concurrency === 'number' &&
      Number.isInteger(concurrency) &&
      concurrency > 0 && { concurrency })
  };
}

// Run the pinned public builder in a separate package root. Neither its npm
// install nor its Python venv should modify the user's checkout.
async function invoke(ctx: BackendContext, dir: string, buildDir: string) {
  const tool = await ctx.tools.acquire('builder');
  try {
    return await ctx.tools.measure('builder', 'build', () =>
      runBuilder(ctx, dir, buildDir, tool.entry)
    );
  } finally {
    await tool.release();
  }
}

async function runBuilder(
  ctx: BackendContext,
  dir: string,
  buildDir: string,
  entry: string
) {
  const framework = ctx.plan.language?.framework;
  const configPath = path.join(dir, 'configuration.json');
  const resultPath = path.join(dir, 'result.json');
  const cacheDir =
    ctx.env.FLOW_RUNNER_TOOL_CACHE_DIR || path.join(os.homedir(), '.cache');
  await writeFile(configPath, JSON.stringify(builderConfig(ctx)), {
    mode: 0o600
  });
  const args = [
    entry,
    'build',
    '--dir',
    ctx.root,
    '--out',
    buildDir,
    '--result',
    resultPath,
    '--port',
    '3000',
    '--config',
    configPath,
    '--cache-dir',
    path.join(cacheDir, 'esa-builders'),
    ...(ctx.plan.frameworks.length
      ? ['--frameworks', ctx.plan.frameworks.join(',')]
      : []),
    ...(framework === undefined ? [] : ['--framework', framework ?? 'null'])
  ];
  // Django's collected assets are written under os.tmpdir(). Keep them in
  // this build's work directory until the parent finishes assembling assets.
  const tmp = path.join(dir, 'tmp');
  await mkdir(tmp);
  let commandError: unknown;
  try {
    await runTool('node', args, ctx.root, {
      ...ctx.env,
      // Keep cross-compiled interpreters out of the user's PATH and registry.
      UV_PYTHON_INSTALL_BIN: '0',
      UV_PYTHON_INSTALL_REGISTRY: '0',
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp
    });
  } catch (error) {
    commandError = error;
  }
  let response: BuilderResponse;
  try {
    response = JSON.parse(await readFile(resultPath, 'utf8'));
  } catch {
    throw failure(
      'STEP_BUILD_FAILED',
      'esa-builders did not produce a readable result.',
      commandError
    );
  }
  if (response?.ok === false) {
    const code = response.error?.code || 'UNKNOWN';
    const install = [
      'TOOLCHAIN_INSTALL_FAILED',
      'DEPENDENCY_INSTALL_FAILED'
    ].includes(code);
    throw failure(
      install ? 'INSTALL_FAILED' : 'BUILD_FAILED',
      'Python/Go build failed [' +
        code +
        ']: ' +
        (response.error?.message || 'unknown error'),
      commandError
    );
  }
  if (
    commandError ||
    response?.ok !== true ||
    typeof response.selected !== 'boolean' ||
    (response.selected && !response.result)
  ) {
    throw failure(
      'STEP_BUILD_FAILED',
      'Inconsistent esa-builders result.',
      commandError
    );
  }
  return response.selected ? response.result : undefined;
}

export async function packageLanguage(
  ctx: BackendContext
): Promise<BackendResult> {
  if (!ctx.allowed) return { hasBackend: false };
  const dir = path.join(ctx.workDir, 'language');
  await mkdir(dir);
  // The builder reads regionFunction.root, entrypoint and file globs from
  // esa.jsonc. Convert a local legacy config only in the isolated copy.
  const snapshot = path.join(ctx.root, 'esa.jsonc');
  if (
    !ctx.requestMode &&
    !existsSync(snapshot) &&
    existsSync(path.join(ctx.root, 'esa.toml'))
  ) {
    await writeFile(snapshot, JSON.stringify(ctx.config), {
      flag: 'wx',
      mode: 0o600
    });
  }
  const buildDir = path.join(dir, 'fc-build');
  const result = await invoke(ctx, dir, buildDir);
  if (!result) return { hasBackend: false };
  const entry = result.fc?.entrypoint;
  if (
    !Array.isArray(entry) ||
    !entry.every((item) => typeof item === 'string') ||
    !entry[0]?.trim()
  ) {
    throw failure('STEP_BUILD_FAILED', 'Invalid esa-builders entrypoint.');
  }
  for (const warning of result.warnings ?? []) {
    ctx.warnings.push(warning.code + ': ' + warning.message);
  }
  try {
    await writeFile(
      path.join(buildDir, START_SCRIPT),
      createStartScript(result.fc.env),
      { flag: 'wx', mode: 0o644 }
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw failure(
      'BUILD_FAILED',
      '"' +
        START_SCRIPT +
        '" is reserved by the platform; rename the file in your project.'
    );
  }
  await zipRuntime(buildDir, path.join(ctx.fcDir, 'code.zip'), {
    artifactStats: ctx.artifactStats,
    includeSourceMaps: true
  });
  let generatedAssetsDir: string | undefined;
  if (result.staticDir && existsSync(result.staticDir)) {
    generatedAssetsDir = await realpath(result.staticDir);
    const relative = path.relative(
      await realpath(path.join(dir, 'tmp')),
      generatedAssetsDir
    );
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative)
    ) {
      throw failure(
        'STEP_BUILD_FAILED',
        'Invalid static directory returned by esa-builders.'
      );
    }
  }
  return {
    hasBackend: true,
    // Python carries its interpreter, Go carries its executable. Both use
    // the Node carrier image rather than the Node.js startup wrapper.
    runtime: 'nodejs26',
    entrypoint: ['sh', START_SCRIPT, ...entry],
    generatedAssetsDir
  };
}
