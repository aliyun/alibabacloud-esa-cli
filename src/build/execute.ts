import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';

import { version as esbuildVersion } from 'esbuild';

import { createArchive } from './archive.js';
import type { ArtifactStats } from './artifactStats.js';
import {
  authorizePlan,
  checkBackendEntry,
  efcCheckPhase,
  writeFcConfig,
  type BackendResult
} from './backend.js';
import { requestEfc ,
  projectNodeVersion,
  pnpmLayout,
  runProjectCommand
} from './commands.js';
import { scanApi } from './detect.js';
import { BuildInputFiles } from './inputFiles.js';
import { packageLanguage } from './language/index.js';
import { captureMeta, prepareMeta } from './meta/index.js';
import { packageNode } from './node/index.js';
import { describeArtifact, prepareOutput } from './output.js';
import { resolveProjectPlan, type PlanOptions } from './plan.js';
import { createPlanInput, readBuildRequest } from './request.js';
import { unsupportedFrameworkWarning } from './resolve.js';
import { compileRoutine, type RoutineFile } from './routine.js';
import { BuildTools, readToolchain } from './toolchain.js';
import type { BuildPlan, InitBuildDefaults, PlanInput } from './types.js';
import { getVersionOptions } from './versionOptions.js';
import { createWorkspace } from './workspace.js';

type Phase =
  | 'configuration'
  | 'environment'
  | 'workspace'
  | 'install'
  | 'prepare'
  | 'build'
  | 'backend'
  | 'routine'
  | 'package';
interface Stage {
  name: Phase;
  status: 'success' | 'failed' | 'skipped';
  durationMs: number;
  reason?: string;
}

async function routineFiles(
  input: PlanInput,
  plan: BuildPlan,
  warnings: string[],
  sourceBoundary: string
) {
  try {
    return await compileRoutine(input, plan, sourceBoundary);
  } catch (cause) {
    const { code } = cause as NodeJS.ErrnoException;
    if (plan.erEntrySource !== 'default') throw cause;
    if (code === 'ARTIFACTS_NOT_FOUND') return;
    if (
      code !== 'BUILD_FAILED' ||
      !['config', 'console', 'cli'].includes(plan.assetsSource)
    )
      throw cause;
    warnings.push(
      'The inferred edge function could not be compiled. It will be omitted from the deployment archive.'
    );
  }
}

/** Execute one fresh plan. The display JSON from --plan is never an input. */
export async function runBuild({
  root,
  requestPath,
  toolchainPath,
  outDir,
  cliOptions,
  projectConfig,
  initBuildDefaults
}: PlanOptions & {
  projectConfig?: Record<string, unknown>;
  initBuildDefaults?: InitBuildDefaults;
}) {
  const request =
    requestPath === undefined ? undefined : readBuildRequest(requestPath);
  const buildId = request?.buildId ?? randomUUID();
  const input = createPlanInput(request, root, cliOptions);
  // Authenticated commands pass the same settings they used to select the
  // project. Install hooks may modify the checkout while the build is running.
  input.projectConfig = projectConfig;
  const inputs = new BuildInputFiles(requestPath, toolchainPath);
  const output = await prepareOutput(input.projectRoot, outDir, inputs);
  const stages: Stage[] = [];
  const warnings: string[] = [];
  // The Step can roll back to a CLI with the original strict v1 request schema.
  const reporting = new Set(
    request ? process.env.ESA_BUILD_REPORTING?.split(',') : []
  );
  const artifactStats: ArtifactStats | undefined = reporting.has(
    'artifact_stats'
  )
    ? {}
    : undefined;
  const versions = {
    cliNode: process.version,
    projectNode: undefined as string | undefined,
    esbuild: esbuildVersion
  };
  const base = {
    schemaVersion: 1 as const,
    buildId,
    versions,
    stages,
    tools: {} as BuildTools['records'],
    ...(artifactStats && { artifactStats }),
    warnings
  };
  let phase: Phase = 'configuration';
  function skip(name: Phase, reason: string) {
    stages.push({ name, status: 'skipped', durationMs: 0, reason });
  }
  async function step<T>(name: Phase, action: () => T | Promise<T>) {
    phase = name;
    const start = Date.now();
    const stage: Stage = { name, status: 'failed', durationMs: 0 };
    stages.push(stage);
    try {
      const value = await action();
      stage.status = 'success';
      return value;
    } finally {
      stage.durationMs = Date.now() - start;
    }
  }
  let workspace: Awaited<ReturnType<typeof createWorkspace>> | undefined;
  try {
    const { plan, allowed, tools, deferred } = await step(
      'configuration',
      async () => {
        const tools = new BuildTools(readToolchain(toolchainPath).tools);
        base.tools = tools.records;
        const plan = await resolveProjectPlan(input, true);
        const deferred =
          reporting.has('efc_check') &&
          input.capabilities?.efc === undefined &&
          efcCheckPhase(plan) === 'afterInstall';
        return {
          plan,
          allowed: authorizePlan(input, plan, deferred),
          tools,
          deferred
        };
      }
    );
    warnings.push(...plan.warnings);
    const buildApplication =
      !plan.language && plan.needsApplicationBuild && !!plan.build.command;
    if (
      plan.install.required ||
      buildApplication ||
      (allowed && plan.requiresEfc)
    ) {
      versions.projectNode = await step('environment', () =>
        projectNodeVersion(input)
      );
    } else skip('environment', 'no_project_commands');

    workspace = await step('workspace', () =>
      createWorkspace(input, plan, allowed, warnings, output.dir, inputs, tools)
    );
    const { ctx, assetBoundary, workspaceOutput } = workspace;
    ctx.artifactStats = artifactStats;
    if (artifactStats) {
      ctx.reportedDetection = {
        frameworks: plan.frameworks,
        packageManager: plan.packageManager,
        hasPackageJson: plan.hasPackageJson
      };
    }
    ctx.log(
      'Framework detection (all matched): ' +
        (plan.frameworks.join(', ') || 'none')
    );
    const execution = { ...input, projectRoot: ctx.root };
    const meta =
      buildApplication &&
      plan.tasks.includes('meta') &&
      (plan.renderMode === 'server' || plan.framework === 'nuxtjs');
    const nuxtStart =
      meta && plan.framework === 'nuxtjs' ? await captureMeta(ctx) : undefined;
    const dependencyEnv =
      allowed && plan.install.required && plan.tasks.includes('backend')
        ? pnpmLayout(plan, ctx.root, ctx.env)
        : undefined;
    async function command(action: 'install' | 'build', required: boolean) {
      if (!required) {
        if (
          action === 'install' &&
          (!plan.install.command ||
            !lstatSync(path.join(ctx.root, 'package.json'), {
              throwIfNoEntry: false
            }))
        )
          ctx.log(
            'Cannot find package.json or installCommand is empty, skipping installation'
          );
        return skip(
          action,
          plan.prebuilt ? 'prebuilt_content' : 'not_required'
        );
      }
      const selected = plan[action];
      // Only display standard package-manager commands. Custom scripts may contain secrets.
      const display =
        /^(?:npm|pnpm|yarn|bun|cnpm)(?: (?:install|ci|run build|build))?$/.test(
          selected.command
        )
          ? selected.command
          : '[project command]';
      if (action === 'install' && selected.source === 'config')
        ctx.log('Using installCommand in esa.jsonc: ' + display);
      if (action === 'build') ctx.log('Starting build: ' + display);
      console.log(`[esa] ${action} (${selected.source})`);
      await step(action, async () => {
        try {
          await runProjectCommand(execution, plan, action, dependencyEnv);
        } catch (error) {
          if (ctx.requestMode && error instanceof Error)
            error.message =
              (action === 'install' ? 'Install' : 'Build') +
              ' command execution failed: ' +
              error.message;
          throw error;
        }
      });
    }
    await command('install', plan.install.required);
    if (deferred) {
      const needed =
        plan.needsApplicationBuild ||
        (plan.allowStandaloneHandlers && scanApi(ctx.root).handlers);
      ctx.allowed = needed && (await requestEfc());
      checkBackendEntry(plan, ctx.allowed);
    }
    const finishMeta = meta
      ? await step('prepare', () => prepareMeta(ctx, nuxtStart))
      : undefined;
    if (tools.records.pcg) {
      await tools.measure('pcg', 'projectBuild', () =>
        command('build', buildApplication)
      );
    } else await command('build', buildApplication);

    const existing = path.join(ctx.root, 'fc');
    const fcFiles = ['code.zip', 'conf.jsonc']
      .map((name) => path.join(existing, name))
      .filter((file) => lstatSync(file, { throwIfNoEntry: false }));
    // Only local --prebuilt can supply an FC package from the project.
    const prebuilt = !input.requestMode && plan.prebuilt && fcFiles.length > 0;
    const backend = await step('backend', async (): Promise<BackendResult> => {
      let result: BackendResult;
      if (plan.language) result = await packageLanguage(ctx);
      else if (finishMeta) result = await finishMeta();
      else if (prebuilt) return { hasBackend: ctx.allowed };
      else result = { hasBackend: await packageNode(ctx) };
      if (result.hasBackend) await writeFcConfig(ctx, result);
      else if (
        !plan.language &&
        plan.frameworkMode !== 'unsupported' &&
        ctx.config.regionFunction !== undefined
      ) {
        throw Object.assign(
          new Error(
            'regionFunction requires a backend build or an existing FC deployment bundle.'
          ),
          { code: 'ARTIFACTS_NOT_FOUND' }
        );
      }
      return result;
    });
    if (!backend.hasBackend) {
      stages.pop();
      skip(
        'backend',
        !ctx.allowed && plan.requiresEfc ? 'efc_not_allowed' : 'not_required'
      );
    }
    let routine: RoutineFile[] | undefined;
    if (plan.erEntry) {
      routine = await step('routine', () =>
        routineFiles(execution, plan, warnings, assetBoundary)
      );
      if (routine) ctx.log('Build er file successfully: routine/index.js');
      if (!routine) {
        stages.pop();
        skip('routine', 'inferred_entry_unavailable');
      }
    } else skip('routine', 'no_entry');
    // Older init templates only declared a package build script. Their static
    // output can be identified once that script has finished.
    let inferredTemplateAssets: string | undefined;
    if (
      initBuildDefaults?.inferTemplateAssets &&
      !plan.language &&
      !backend.hasBackend &&
      backend.assetsDirectory === undefined &&
      !backend.generatedAssetsDir &&
      (plan.assetsSource === 'default' || plan.assetsSource === 'none')
    ) {
      const candidates = ['dist', 'build', 'out'];
      const planned = plan.assetsDirectory
        .replace(/^\.\//, '')
        .replace(/\/$/, '');
      if (
        planned &&
        lstatSync(path.join(ctx.root, planned), { throwIfNoEntry: false })
      ) {
        if (candidates.includes(planned)) inferredTemplateAssets = planned;
      } else {
        inferredTemplateAssets = candidates.find((directory) =>
          lstatSync(path.join(ctx.root, directory), {
            throwIfNoEntry: false
          })?.isDirectory()
        );
      }
    }
    const result = await step('package', async () => {
      const versionOptions = getVersionOptions(input.projectConfig ?? {});
      output.checkDir();
      const pcgPacked = !!tools.records.pcg && backend.hasBackend;
      await createArchive({
        artifactStats,
        log: ctx.log,
        pcgPacked,
        projectRoot: ctx.root,
        assetBoundary,
        workspaceOutput,
        assetsDirectory:
          backend.assetsDirectory ??
          inferredTemplateAssets ??
          plan.assetsDirectory,
        assetsSource: plan.assetsSource,
        outDir: output.dir,
        zipPath: output.tempZip,
        limits: input.limits,
        routine,
        fc: backend.hasBackend
          ? { directory: prebuilt ? existing : ctx.fcDir, generated: !prebuilt }
          : undefined,
        generatedAssetsDir: backend.generatedAssetsDir,
        inputs,
        ignorePaths: prebuilt ? fcFiles : [],
        excludeFallbackFc:
          plan.frameworkMode === 'unsupported' ||
          (!!plan.language && !backend.hasBackend)
      });
      if (pcgPacked) ctx.log('pcg artifacts packed: index.zip');
      const artifact = await describeArtifact(output.tempZip);
      const isrCacheDir = backend.isrCacheDir
        ? output.stageCache(backend.isrCacheDir)
        : undefined;
      return {
        ...base,
        status: 'success' as const,
        artifact,
        ...(ctx.reportedDetection && {
          buildSummary: {
            ...ctx.reportedDetection,
            isBackendProject: backend.hasBackend && !prebuilt
          }
        }),
        isrCacheDir,
        versionOptions
      };
    });
    output.finish(result, true);
    for (const warning of warnings) {
      if (
        warning === unsupportedFrameworkWarning &&
        reporting.has('unsupported_framework_reported')
      )
        continue;
      console.warn(warning);
    }
    return { outDir: output.dir, result, inferredTemplateAssets };
  } catch (cause) {
    const error = cause as Error & {
      code?: string;
      exitCode?: number;
      signal?: string;
    };
    try {
      output.finish(
        {
          ...base,
          status: 'failed',
          error: {
            stage: phase,
            code: error.code || 'BUILD_FAILED',
            message: error.message,
            exitCode: error.exitCode,
            signal: error.signal
          }
        },
        false
      );
    } catch {
      console.error('Could not write the failed build result.');
    }
    throw cause;
  } finally {
    try {
      await workspace?.ctx.releasePcg?.();
    } finally {
      output.cleanup();
      await workspace?.cleanup();
    }
  }
}
