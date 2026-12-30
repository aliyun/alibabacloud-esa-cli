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
    fc: { runtime: string; entrypoint: string[]; env?: Record<string, string> };
    language: 'python' | 'go';
    mode: 'framework' | 'functions';
    meta?: Record<string, string>;
    routes?: { route: string; file: string }[];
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
    '--repo-root',
    ctx.repoRoot,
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
  let commandError: unknown;
  try {
    await runTool('node', args, ctx.root, ctx.env);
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
    response?.ok !== true ||
    (commandError && !response.selected) ||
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
  const { language, mode, meta } = result;
  const version = meta?.[language];
  const versionSource = meta?.[language + 'Source'];
  const label = language === 'go' ? 'Go' : 'Python';
  const versionInfo = version
    ? `, ${label} ${version} (from ${versionSource ?? 'unknown'})`
    : '';
  const entryInfo = meta?.entrypoint ? `, entry ${meta.entrypoint}` : '';
  ctx.log(`esa-builders: ${language} ${mode} mode${versionInfo}${entryInfo}`);
  for (const route of result.routes ?? [])
    ctx.log(`  route: ${route.route} → ${route.file}`);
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
  const generatedAssetsDir =
    result.staticDir && existsSync(result.staticDir)
      ? await realpath(result.staticDir)
      : undefined;
  return {
    hasBackend: true,
    languageSummary: {
      language,
      languageMode: mode,
      languageVersion: version,
      languageVersionSource: versionSource
    },
    runtime: result.fc.runtime,
    entrypoint: ['sh', START_SCRIPT, ...entry],
    generatedAssetsDir
  };
}
