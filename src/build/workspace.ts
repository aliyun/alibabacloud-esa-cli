import {
  constants,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync
} from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { BackendContext } from './backend.js';
import { commandEnvironment } from './commands.js';
import type { BuildInputFiles } from './inputFiles.js';
import type { BuildTools } from './toolchain.js';
import type { BuildPlan, PlanInput } from './types.js';

function within(root: string, file: string) {
  const relative = path.relative(root, file);
  return (
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep)
  );
}

// PCG rewrites package scripts and lockfiles. Give it a writable source tree,
// with sibling workspace packages when the selected project belongs to one.
function workspaceRoot(project: string, request: boolean) {
  for (let dir = project; ; dir = path.dirname(dir)) {
    if (request && !within(realpathSync(process.cwd()), dir)) break;
    if (
      lstatSync(path.join(dir, 'pnpm-workspace.yaml'), {
        throwIfNoEntry: false
      })?.isFile()
    )
      return dir;
    const manifest = path.join(dir, 'package.json');
    if (lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) {
      if (JSON.parse(readFileSync(manifest, 'utf8')).workspaces) return dir;
    }
    if (
      path.dirname(dir) === dir ||
      lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })
    )
      break;
  }
  return project;
}

async function copySource(
  input: PlanInput,
  plan: BuildPlan,
  workDir: string,
  outDir: string,
  inputs: BuildInputFiles
) {
  const source = workspaceRoot(input.projectRoot, !!input.requestMode);
  const dest = path.join(workDir, 'source');
  const exclude = new Set([workDir, outDir]);
  const cleanInstall =
    plan.install.required &&
    /^npm\s+ci(?:\s|$)/.test(plan.install.command.trim());
  await cp(source, dest, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    filter(file) {
      if (file === source) return true;
      const name = path.basename(file);
      if (
        exclude.has(file) ||
        ['.git', '.esa', '.pcg'].includes(name) ||
        (cleanInstall && name === 'node_modules')
      )
        return false;
      const stat = lstatSync(file);
      if (inputs.includes(file, stat)) return false;
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(file);
        if (inputs.includes(path.resolve(path.dirname(file), target)))
          return false;
        if (
          path.isAbsolute(target) ||
          !within(source, path.resolve(path.dirname(file), target))
        )
          throw new Error(
            `A build workspace link points outside the project: ${path.relative(source, file)}`
          );
      }
      return true;
    }
  });
  return path.join(dest, path.relative(source, input.projectRoot));
}

export async function createWorkspace(
  input: PlanInput,
  plan: BuildPlan,
  allowed: boolean,
  warnings: string[],
  outDir: string,
  inputs: BuildInputFiles,
  tools: BuildTools
) {
  const workDir = await mkdtemp(
    path.join(realpathSync(os.tmpdir()), 'esa-build-')
  );
  const cleanup = () =>
    rm(workDir, { recursive: true, force: true, maxRetries: 3 });
  try {
    const sourceRoot = input.projectRoot;
    const isolated =
      (input.requestMode &&
        (plan.install.required || plan.needsApplicationBuild)) ||
      plan.tasks.includes('meta') ||
      (allowed && (plan.requiresEfc || !!plan.language));
    const root = isolated
      ? await copySource(input, plan, workDir, outDir, inputs)
      : sourceRoot;
    if (isolated) {
      for (const [key, source] of [
        ['assetsDirectory', plan.assetsSource],
        ['erEntry', plan.erEntrySource]
      ] as const) {
        const file = plan[key];
        if (
          source === 'cli' &&
          path.isAbsolute(file) &&
          within(sourceRoot, file)
        )
          plan[key] = path.join(root, path.relative(sourceRoot, file));
      }
    }
    const fcDir = path.join(workDir, 'fc');
    await mkdir(fcDir);
    const ctx: BackendContext = {
      log: input.requestMode ? (message) => console.log(message) : () => {},
      root,
      tools,
      workDir,
      fcDir,
      plan,
      allowed,
      warnings,
      requestMode: input.requestMode,
      config: input.projectConfig ?? {},
      requestedNode: input.environment?.nodeVersion,
      env: commandEnvironment(root),
      contentKind: input.contentKind ?? 'source'
    };
    return { ctx, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
