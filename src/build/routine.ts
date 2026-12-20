import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { build } from 'esbuild';
import { lessLoader } from 'esbuild-plugin-less';

import { NODE_EXTERNALS } from '../commands/common/constant.js';

import { within } from './assetPaths.js';
import type { BuildPlan, PlanInput } from './types.js';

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
      'The edge function entry must stay inside the source repository or extracted upload directory.'
    ),
    {
      code: 'INVALID_ENTRY'
    }
  );
}

async function resolveEntry(
  projectRoot: string,
  plan: BuildPlan,
  boundary?: string
) {
  const root = await realpath(projectRoot);
  // Only cloud configuration treats a leading slash as project-relative.
  const entry =
    boundary && plan.erEntrySource !== 'cli'
      ? plan.erEntry.replace(/^\//, '')
      : plan.erEntry;
  if (
    !entry ||
    entry.includes('\0') ||
    (path.win32.isAbsolute(entry) && !path.isAbsolute(entry))
  ) {
    throw invalidEntry();
  }
  const candidate = path.resolve(root, entry);
  if (boundary && !within(boundary, candidate)) throw invalidEntry();
  try {
    const file = await realpath(candidate);
    if (boundary && !within(boundary, file)) throw invalidEntry();
    if ((await stat(file)).isFile()) return file;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw cause;
  }
  throw Object.assign(new Error(`Function file not found: ${plan.erEntry}`), {
    code: 'ARTIFACTS_NOT_FOUND'
  });
}

export interface RoutineFile {
  name: string;
  contents: Uint8Array;
}

// All configuration, including explicit false values, has already been resolved.
export async function compileRoutine(
  { projectRoot, requestMode }: Pick<PlanInput, 'projectRoot' | 'requestMode'>,
  plan: BuildPlan,
  sourceBoundary?: string
): Promise<RoutineFile[]> {
  const entry = await resolveEntry(
    projectRoot,
    plan,
    requestMode ? (sourceBoundary ?? (await realpath(projectRoot))) : undefined
  );
  if (plan.skipFunctionBuild)
    return [{ name: 'index.js', contents: await readFile(entry) }];
  const outputDir = path.resolve(projectRoot, 'routine');
  try {
    const { outputFiles } = await build({
      absWorkingDir: projectRoot,
      entryPoints: [entry],
      outfile: path.join(outputDir, 'index.js'),
      write: false,
      logLevel: 'silent',
      bundle: true,
      minify: plan.minify,
      format: 'esm',
      platform: 'browser',
      external: externals,
      // Local SSR templates inline browser scripts. Cloud builds use JS modules.
      loader: requestMode ? undefined : { '.client.js': 'text' },
      plugins: [lessLoader()]
    });
    const files = outputFiles.map(({ path: filename, contents }) => {
      if (!within(outputDir, filename)) throw invalidEntry();
      const name = path.relative(outputDir, filename).split(path.sep).join('/');
      return { name, contents };
    });
    if (!files.some((file) => file.name === 'index.js'))
      throw new Error('No JavaScript output was generated.');
    return files;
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
