import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { build } from 'esbuild';
import { lessLoader } from 'esbuild-plugin-less';

import { NODE_EXTERNALS } from '../commands/common/constant.js';

import type { BuildPlan } from './types.js';

// TestStep also allows these runtime-provided modules.
const externals = [
  ...NODE_EXTERNALS,
  'node:module',
  'node:timers',
  'alibaba:workers'
];

function invalidEntry() {
  return Object.assign(
    new Error(
      'The edge function entry must stay inside the project directory.'
    ),
    {
      code: 'INVALID_ENTRY'
    }
  );
}

function assertInside(root: string, file: string) {
  const relative = path.relative(root, file);
  if (
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative)
  ) {
    throw invalidEntry();
  }
}

async function resolveEntry(projectRoot: string, plan: BuildPlan) {
  const root = await realpath(projectRoot);
  // A single leading slash in a TestStep setting means the project root.
  const entry =
    plan.erEntrySource === 'cli'
      ? plan.erEntry
      : plan.erEntry.replace(/^\//, '');
  if (
    !entry ||
    entry.includes('\0') ||
    (path.win32.isAbsolute(entry) && !path.isAbsolute(entry))
  ) {
    throw invalidEntry();
  }
  const candidate = path.resolve(root, entry);
  assertInside(root, candidate);
  try {
    const file = await realpath(candidate);
    assertInside(root, file);
    if ((await stat(file)).isFile()) return file;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw cause;
  }
  throw Object.assign(new Error(`Function file not found: ${plan.erEntry}`), {
    code: 'ARTIFACTS_NOT_FOUND'
  });
}

// All configuration, including explicit false values, has already been resolved.
export async function compileRoutine(
  projectRoot: string,
  plan: BuildPlan
): Promise<Uint8Array> {
  const entry = await resolveEntry(projectRoot, plan);
  if (plan.skipFunctionBuild) return readFile(entry);
  try {
    const { outputFiles } = await build({
      absWorkingDir: projectRoot,
      entryPoints: [entry],
      outfile: 'routine/index.js',
      write: false,
      logLevel: 'silent',
      bundle: true,
      minify: plan.minify,
      format: 'esm',
      platform: 'browser',
      external: externals,
      loader: { '.client.js': 'text' },
      plugins: [lessLoader()]
    });
    const routine = outputFiles.find((file) => file.path.endsWith('.js'));
    if (!routine) throw new Error('No JavaScript output was generated.');
    return routine.contents;
  } catch (cause) {
    const detail =
      cause instanceof Error
        ? cause.message
        : 'Unable to bundle the entry file.';
    throw Object.assign(new Error(`Function build failed: ${detail}`), {
      code: 'BUILD_FAILED'
    });
  }
}
