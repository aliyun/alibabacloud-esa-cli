import { lstat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { ArtifactStats } from './artifactStats.js';
import { pnpmLauncher } from './commands.js';
import type { BuildTools } from './toolchain.js';
import type { BuildPlan, PlanInput } from './types.js';

export interface BackendContext {
  artifactStats?: ArtifactStats;
  reportedDetection?: Pick<
    BuildPlan,
    'frameworks' | 'packageManager' | 'hasPackageJson'
  >;
  log: (message: string) => void;
  tools: BuildTools;
  releasePcg?: () => Promise<void>;
  requestMode?: boolean;
  root: string;
  repoRoot: string;
  workDir: string;
  fcDir: string;
  contentKind: NonNullable<PlanInput['contentKind']>;
  plan: BuildPlan;
  config: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  requestedNode?: string;
  allowed: boolean;
  warnings: string[];
}

export interface BackendResult {
  hasBackend: boolean;
  languageSummary?: {
    language: 'go' | 'python';
    languageMode: 'framework' | 'functions';
    languageVersion?: string;
    languageVersionSource?: string;
  };
  assetsDirectory?: string;
  generatedAssetsDir?: string;
  isrCacheDir?: string;
  runtime?: string;
  entrypoint?: string[];
}

function regionConfig(config: BackendContext['config']) {
  const value = config.regionFunction;
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('regionFunction must be a non-null, non-array object.');
  }
  return value as Record<string, unknown>;
}

// These are the server's runtime aliases, separate from the CLI host and the
// project compiler. Keep the version aliases aligned with TestStep/runtime.ts.
const runtimes = {
  nodejs22: 'v22.23.5',
  nodejs24: 'v24.22.3',
  nodejs26: 'v26.13.1'
};
export function nodeRuntime(
  config: BackendContext['config'],
  requestedNode?: string
): keyof typeof runtimes {
  const { runtime } = regionConfig(config);
  if (runtime === undefined) {
    if (requestedNode === '22.x') return 'nodejs22';
    if (requestedNode === '24.x') return 'nodejs24';
    return 'nodejs26';
  }
  const value = typeof runtime === 'string' ? runtime.trim() : '';
  for (const key of Object.keys(runtimes) as (keyof typeof runtimes)[]) {
    if (key === value || runtimes[key] === value) return key;
  }
  throw new Error(
    'EFC only supports Node.js 22, 24, and 26 LTS. Set regionFunction.runtime to nodejs22, nodejs24, or nodejs26.'
  );
}

// The cloud step prepares package managers from --plan before running build.
// The legacy worker only asks early when authorization changes what to install.
// Other projects can create handlers during installation.
export function efcCheckPhase(plan: BuildPlan) {
  if (plan.frameworkMode === 'unsupported') return 'none';
  if (
    plan.language ||
    plan.legacyEfcFallback ||
    (plan.needsApplicationBuild &&
      plan.frameworkMode !== 'legacy' &&
      plan.build.kind === 'none') ||
    (plan.needsApplicationBuild &&
      plan.install.required &&
      plan.tasks.includes('backend') &&
      pnpmLauncher(plan))
  )
    return 'beforeInstall';
  if (
    plan.needsApplicationBuild ||
    (plan.allowStandaloneHandlers &&
      (plan.requiresEfc || plan.install.required))
  )
    return 'afterInstall';
  return 'none';
}

// Resolve permission-dependent commands the same way on both invocations.
export function resolveEfcCommands(input: PlanInput, plan: BuildPlan) {
  // Only direct local builds can generate a preview without platform input.
  const allowed =
    plan.frameworkMode !== 'unsupported' &&
    (input.requestMode ? input.capabilities?.efc === true : true);
  if (plan.language) return allowed;
  const fallback = plan.legacyEfcFallback;
  if (
    fallback ||
    (plan.needsApplicationBuild &&
      plan.frameworkMode !== 'legacy' &&
      plan.build.kind === 'none')
  ) {
    if (!allowed) {
      plan.needsApplicationBuild = !!(fallback && plan.install.required);
      plan.install.required =
        plan.needsApplicationBuild || !!plan.install.requiredByEr;
    } else if (fallback) {
      if (fallback.install)
        plan.install = {
          command: fallback.install,
          source: 'default',
          required: true
        };
      plan.build = fallback.build;
    }
  }
  return allowed;
}

export function authorizePlan(
  input: PlanInput,
  plan: BuildPlan,
  deferred = false
) {
  const allowed = resolveEfcCommands(input, plan);
  if (plan.language) return allowed;
  if (plan.frameworkMode !== 'unsupported')
    nodeRuntime(input.projectConfig ?? {}, input.environment?.nodeVersion);
  if (!deferred) checkBackendEntry(plan, allowed);
  return allowed;
}

export function checkBackendEntry(plan: BuildPlan, allowed: boolean) {
  if (
    !allowed &&
    (plan.backendEntrySource === 'config' || plan.backendEntrySource === 'cli')
  ) {
    throw new Error('regionFunction.entry requires EFC deployment permission.');
  }
}

export async function checkFcFiles(directory: string, generated: boolean) {
  const files = ['code.zip', 'conf.jsonc'];
  const configPath = path.join(directory, 'esa.jsonc');
  if (generated || (await lstat(configPath).catch(() => undefined)))
    files.push('esa.jsonc');
  for (const name of files) {
    const file = await lstat(path.join(directory, name)).catch(() => undefined);
    if (!file?.isFile() || !file.size)
      throw Object.assign(
        new Error(`EFC artifact must be a non-empty regular file: fc/${name}`),
        { code: 'ARTIFACTS_NOT_FOUND' }
      );
  }
  return files;
}

export async function writeFcConfig(
  ctx: BackendContext,
  options: Pick<BackendResult, 'entrypoint' | 'runtime'> = {}
) {
  const config = { ...regionConfig(ctx.config) };
  delete config.entry;
  const runtime = options.runtime ?? nodeRuntime(ctx.config, ctx.requestedNode);
  const entrypoint = options.entrypoint ?? [
    'node',
    '__efc_runtime-bootstrap.mjs'
  ];
  if (
    !Array.isArray(entrypoint) ||
    !entrypoint.every((x) => typeof x === 'string') ||
    !entrypoint[0]?.trim()
  ) {
    throw new Error('Invalid EFC entrypoint.');
  }
  const conf: Record<string, unknown> = { runtime, entrypoint };
  if (typeof config.instanceType === 'string' && config.instanceType.trim())
    conf.spec = config.instanceType.trim();
  else if (config.instanceType !== undefined)
    ctx.warnings.push(
      'Ignoring regionFunction.instanceType: expected a non-empty string.'
    );
  const settings = {
    minInstances: [0, Infinity],
    concurrency: [1, Infinity],
    timeout: [1, 86400],
    idleTimeout: [300, 3600]
  };
  for (const [key, [min, max]] of Object.entries(settings)) {
    const value = config[key];
    if (value === undefined) continue;
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= min &&
      value <= max
    )
      conf[key] = value;
    else ctx.warnings.push(`Ignoring invalid regionFunction.${key}.`);
  }
  const regionFunction: Record<string, unknown> = {
    ...config,
    runtime,
    entrypoint,
    instanceType: conf.spec
  };
  for (const key of Object.keys(settings)) regionFunction[key] = conf[key];
  const write = (name: string, value: object) =>
    writeFile(
      path.join(ctx.fcDir, name),
      JSON.stringify(value, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 }
    );
  await write('conf.jsonc', conf);
  ctx.log('Backend conf.jsonc created: fc/conf.jsonc');
  await write('esa.jsonc', { ...ctx.config, regionFunction });
  return runtime;
}
