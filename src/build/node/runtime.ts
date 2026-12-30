import fs from 'node:fs';
import path from 'node:path';

import { getSupportedBuildFrameworks } from '@alicloud-esa/framework-checker';
import {
  buildBackendRuntime,
  buildFcBundle,
  SUPPORTED_FRAMEWORK_SLUGS
} from '@alicloud-esa/framework-checker/backend-runtime';

import { nodeRuntime, type BackendContext } from '../backend.js';

import {
  compileRuntimeModules,
  selectFcJsEntriesForCompilation
} from './compile.js';
import {
  RUNTIME_BOOTSTRAP_FILE,
  RUNTIME_HOOKS_FILE,
  writeRuntimeHooks
} from './runtimeHooks.js';
import {
  findCompiledRuntime,
  isTsProject,
  readRuntimeTsConfig,
  resolveBackendEntry,
  validateRuntimeModule
} from './typescript.js';
import { zipRuntime } from './zip.js';

const supported = new Set<string>(SUPPORTED_FRAMEWORK_SLUGS);
const reserved = new Set([
  'start.mjs',
  'runtime.json',
  RUNTIME_BOOTSTRAP_FILE,
  RUNTIME_HOOKS_FILE
]);

function rejectReserved(files: string[]) {
  const name = files.find((f) => reserved.has(f.toLowerCase()));
  if (name)
    throw new Error(
      'regionFunction.entry cannot use or include reserved runtime file "' +
        name +
        '".'
    );
}

function validateEntry(root: string, entry: string): string {
  const absolute = path.resolve(root, entry);
  const name = path.relative(root, absolute);
  const outside = (rel: string) =>
    rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
  const invalid = () =>
    new Error(
      'regionFunction.entry must resolve to a file inside the project root.'
    );
  if (outside(name)) throw invalid();
  let target: string;
  try {
    target = path.relative(fs.realpathSync(root), fs.realpathSync(absolute));
    if (!fs.statSync(absolute).isFile()) throw invalid();
  } catch {
    throw new Error(
      'regionFunction.entry file "' +
        name +
        '" does not exist after the build or is not a regular file.'
    );
  }
  if (outside(target)) throw invalid();
  rejectReserved([name, target]);
  if (
    path.extname(name) !== path.extname(target) ||
    [name, target].some(
      (f) => !/\.(?:[mc]?[jt]s|tsx)$/.test(f) || /\.d\.[mc]?ts$/.test(f)
    )
  ) {
    throw new Error(
      'regionFunction.entry must point to a JavaScript or TypeScript module with the same extension as its target.'
    );
  }
  return absolute;
}

function compileBackend(
  root: string,
  skip: boolean,
  log: BackendContext['log'],
  configured?: string
) {
  if (skip && !configured) return;
  const source = configured ?? resolveBackendEntry(root);
  if (!source) return;
  validateEntry(root, source);
  if (!/\.(?:[mc]?ts|tsx)$/.test(source)) {
    validateRuntimeModule(fs.realpathSync(source), fs.realpathSync(root));
    return !skip && isTsProject(root) ? { entry: source } : undefined;
  }
  const userOutput = findCompiledRuntime(
    source,
    root,
    readRuntimeTsConfig(root)
  );
  if (userOutput) return { entry: validateEntry(root, userOutput) };
  if (skip)
    throw new Error(
      'regionFunction.entry requires a compiled JavaScript entry for this project. Build the entry and set regionFunction.entry to the emitted file.'
    );
  log('TypeScript entry detected: ' + relative(root, source));
  const compiled = compileRuntimeModules({ rootDir: root, entries: [source] });
  const entry = compiled.outputs.get(fs.realpathSync(source))!;
  log('TypeScript compiled: ' + relative(root, entry));
  return { entry, cleanup: compiled.cleanup };
}

const relative = (root: string, file: string) =>
  path.relative(root, file).split(path.sep).join('/');

function compileHandlers(root: string, files: string[]) {
  const tsFiles = files.filter((file) => /\.[mc]?ts$/.test(file));
  const stems = new Set(tsFiles.map((file) => file.replace(/\.[mc]?ts$/, '')));
  const candidates: string[] = [];
  // Match the checker's extension precedence for handlers with the same stem.
  for (const ext of ['.js', '.mjs', '.cjs']) {
    for (const file of files) {
      if (path.extname(file) !== ext) continue;
      const stem = file.slice(0, -ext.length);
      if (stems.has(stem)) continue;
      candidates.push(file);
      stems.add(stem);
    }
  }
  const jsFiles = selectFcJsEntriesForCompilation(root, candidates);
  const entries = [...tsFiles, ...jsFiles];
  if (!entries.length) return;
  if (!jsFiles.length) {
    const config = readRuntimeTsConfig(root);
    const outputs = tsFiles.map((file) =>
      findCompiledRuntime(file, root, config)
    );
    if (outputs.every(Boolean))
      return {
        compiledEntries: Object.fromEntries(
          tsFiles.map((file, i) => [
            relative(root, file),
            validateEntry(root, outputs[i]!)
          ])
        )
      };
  }
  const compiled = compileRuntimeModules({
    rootDir: root,
    entries,
    preserveJavaScriptResolution: true
  });
  return {
    compiledEntries: Object.fromEntries(
      entries.map((file) => [
        relative(root, file),
        compiled.outputs.get(fs.realpathSync(file))!
      ])
    ),
    cleanup: compiled.cleanup
  };
}

interface TraceOptions {
  conditions: string[];
  efcRuntime: ReturnType<typeof nodeRuntime>;
}

async function traceHandlers(
  rootDir: string,
  outDir: string,
  files: string[],
  trace: TraceOptions,
  log: BackendContext['log']
) {
  log('No backend framework but /api/ has FC handler files');
  const compiled = compileHandlers(rootDir, files);
  const compiledEntries = compiled?.compiledEntries;
  try {
    const result = await buildFcBundle({
      rootDir,
      outDir,
      ...trace,
      compiledEntries,
      port: 3000
    });
    log(
      'fc-bundle finished: ' +
        result.entries.length +
        ' routes, ' +
        result.files.length +
        ' files'
    );
    for (const [index, entry] of result.entries.entries()) {
      const file = compiledEntries?.[entry.relPath.split(path.sep).join('/')];
      if (
        file &&
        result.routes[index]?.file !== './' + relative(rootDir, file)
      ) {
        throw new Error(
          'Unsupported TypeScript configuration: framework-checker does not support compiledEntries'
        );
      }
    }
    for (const file of result.files) {
      if (
        /\.[mc]?js$/.test(file) &&
        !file.split(path.sep).includes('node_modules')
      ) {
        validateRuntimeModule(path.join(outDir, file), outDir);
      }
    }
    return result;
  } finally {
    compiled?.cleanup?.();
  }
}

async function traceBackend(
  rootDir: string,
  outDir: string,
  frameworks: string[],
  trace: TraceOptions,
  log: BackendContext['log'],
  entry?: string
) {
  const frameworkSlug = frameworks.find((f) => supported.has(f)) ?? 'node';
  const skip =
    frameworkSlug === 'nestjs' || frameworks.some((f) => !supported.has(f));
  const configured = entry ? validateEntry(rootDir, entry) : undefined;
  const name =
    getSupportedBuildFrameworks().find((item) => item.slug === frameworkSlug)
      ?.name ?? frameworkSlug;
  log('Detected backend project (framework: ' + name + ')');
  const compiled = compileBackend(rootDir, skip, log, configured);
  try {
    const runtimeEntry = compiled?.entry ?? configured;
    if (configured && runtimeEntry) validateEntry(rootDir, runtimeEntry);
    const result = await buildBackendRuntime({
      rootDir,
      outDir,
      ...trace,
      port: 3000,
      frameworkSlug,
      entry: runtimeEntry ? [runtimeEntry] : undefined,
      ts: !compiled
    });
    log(
      'nft trace finished: ' +
        result.files.length +
        ' files traced, ' +
        result.warnings.length +
        ' warnings'
    );
    if (configured) rejectReserved(result.files);
    return result;
  } finally {
    compiled?.cleanup?.();
  }
}

export async function writeNodeRuntime(
  ctx: BackendContext,
  frameworks: string[],
  entry: string | undefined,
  handlers?: string[]
) {
  // EFC runs on a different Node process from the CLI and the project build.
  // Resolve the same target as conf.jsonc, even on a Node 20 build host.
  const target = nodeRuntime(ctx.config, ctx.requestedNode);
  const conditions = ['node', 'node-addons', 'module-sync'];
  const trace = { conditions, efcRuntime: target };
  ctx.log(
    `EFC trace target=${target} host=${process.version} conditions=${conditions.join(',')}`
  );
  const outDir = await fs.promises.mkdtemp(
    path.join(ctx.workDir, 'node-runtime-')
  );
  try {
    const result = handlers
      ? await traceHandlers(ctx.root, outDir, handlers, trace, ctx.log)
      : await traceBackend(ctx.root, outDir, frameworks, trace, ctx.log, entry);
    for (const warning of result.warnings.slice(0, 5))
      ctx.warnings.push('nft warning: ' + warning.message);
    await writeRuntimeHooks(outDir);
    await zipRuntime(outDir, path.join(ctx.fcDir, 'code.zip'), {
      artifactStats: ctx.artifactStats,
      warnings: ctx.warnings
    });
    ctx.log(
      handlers
        ? 'FC handlers zip created: fc/code.zip'
        : 'Backend zip created: fc/code.zip'
    );
  } finally {
    await fs.promises.rm(outDir, { recursive: true, force: true });
  }
}
