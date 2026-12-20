import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { readProjectConfig } from '../config/read.js';
import t from '../i18n/index.js';
import logger from '../libs/logger.js';
import { promptParameter } from '../utils/prompt.js';

import { efcCheckPhase, resolveEfcCommands } from './backend.js';
import { BuildInputFiles } from './inputFiles.js';
import { createPlanInput, readBuildRequest } from './request.js';
import { resolveBuildPlan } from './resolve.js';
import { readToolchain } from './toolchain.js';
import type { BuildOptions, BuildPlan, PlanInput } from './types.js';

export interface PlanOptions {
  root?: string;
  requestPath?: string;
  toolchainPath?: string;
  outDir?: string;
  cliOptions: BuildOptions;
}

function previousSources(input: PlanInput) {
  if (!Object.keys(input.cliOptions ?? {}).length) return {};
  let previous: BuildPlan | undefined;
  try {
    previous = resolveBuildPlan({ ...input, cliOptions: {} });
  } catch {
    // An explicit override can repair an invalid preset.
  }
  const config = input.projectConfig ?? {};
  const sources: Record<string, string | undefined> = {
    framework:
      previous?.frameworkSource ??
      (Object.prototype.hasOwnProperty.call(config, 'framework')
        ? 'config'
        : 'console'),
    installCommand: previous?.install.source,
    buildCommand: previous?.build.source,
    assetsDirectory: previous?.assetsSource,
    erEntry: previous?.erEntrySource,
    backendEntry: previous?.backendEntrySource
  };
  return Object.fromEntries(
    Object.keys(input.cliOptions ?? {}).map((field) => [
      field,
      sources[field] ??
        (Object.prototype.hasOwnProperty.call(config, field)
          ? 'config'
          : 'default')
    ])
  );
}

// The display plan is never used to execute commands. Omit an entire sensitive
// command (including any fallback) rather than guessing where a value ends.
function redact(key: string, value: unknown) {
  if (
    typeof value === 'string' &&
    ['command', 'install', 'script'].includes(key) &&
    /:\/\/[^\s/]+@|(?:token|passwd|password|authorization|secret|credentials?|cookie|api[-_]?key|access[-_]?key(?:[-_]?(?:id|secret))?|private[-_]?key|_auth|bearer)["']?(?:\s|=|:)/i.test(
      value
    )
  ) {
    return '[redacted]';
  }
  return value;
}

function savePlan(dir: string, text: string, inputs: BuildInputFiles) {
  const destination = path.resolve(dir, 'plan.json');
  inputs.protect(destination);
  mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.plan-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    renameSync(temp, destination);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function resolveProjectPlan(input: PlanInput, executing = false) {
  // Load once inside the configuration stage so a parse error also invalidates
  // the previous result and is reported to the caller.
  input.projectConfig ??= readProjectConfig(
    input.projectRoot,
    input.requestMode
  );
  logger.projectName =
    typeof input.projectConfig.name === 'string'
      ? input.projectConfig.name
      : 'Outside';
  let plan = resolveBuildPlan(input);
  const interactive =
    !input.requestMode && process.stdin.isTTY && process.stdout.isTTY;
  if (!input.requestMode && plan.conflicts.length) {
    const message = t('build_choose_framework').d(
      'Choose a framework with --framework'
    );
    if (!interactive) {
      throw new Error(`${message}: ${plan.conflicts.join(', ')}`);
    }
    const framework = (await promptParameter<string>({
      type: 'select',
      question: message,
      choices: plan.conflicts
    })) as string;
    input.cliOptions = { ...input.cliOptions, framework };
    plan = resolveBuildPlan(input);
  }
  if (executing && interactive && !plan.tasks.length) {
    const { completeBuildConfig } = await import('../config/init.js');
    plan = await completeBuildConfig(input);
  }
  if (!input.requestMode && !plan.tasks.length) {
    throw new Error(
      t('build_no_tasks').d(
        'No build tasks detected. Specify an entry file, --assets or --framework, or run esa config init.'
      )
    );
  }
  return plan;
}

export async function printBuildPlan({
  root,
  requestPath,
  toolchainPath,
  outDir,
  cliOptions
}: PlanOptions) {
  const request =
    requestPath === undefined ? undefined : readBuildRequest(requestPath);
  const input = createPlanInput(request, root, cliOptions);
  const { tools } = readToolchain(toolchainPath);
  const plan = await resolveProjectPlan(input);
  const efcCheck =
    input.requestMode && input.capabilities?.efc === undefined
      ? efcCheckPhase(plan)
      : undefined;
  const allowed = !input.requestMode || resolveEfcCommands(input, plan);
  const projectDir =
    path.relative(process.cwd(), input.projectRoot).split(path.sep).join('/') ||
    '.';
  const display = {
    schemaVersion: 1,
    buildId: request?.buildId ?? randomUUID(),
    projectDir,
    installRoot: projectDir,
    sourceOrigin: input.sourceOrigin,
    contentKind: input.contentKind,
    ...plan,
    efcCheck,
    tools: {
      ...(allowed && plan.language && { builder: tools.builder }),
      ...(allowed &&
        plan.tasks.includes('meta') &&
        plan.renderMode === 'server' &&
        plan.requiresEfc &&
        plan.needsApplicationBuild &&
        plan.build.command && {
          pcg: tools.pcg
        })
    },
    overrides: {
      ...(root !== undefined && request && { projectDir: 'request' }),
      ...previousSources(input)
    }
  };
  const text = JSON.stringify(display, redact, 2) + '\n';
  if (outDir !== undefined)
    savePlan(outDir, text, new BuildInputFiles(requestPath, toolchainPath));
  process.stdout.write(text);
}
