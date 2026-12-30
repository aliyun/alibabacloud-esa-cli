import fs from 'node:fs';
import path from 'node:path';

import {
  ProjectDetector,
  getSupportedBuildFrameworks,
  type DetectionOptions
} from '@alicloud-esa/framework-checker';

const presets = new Set(getSupportedBuildFrameworks().map(({ slug }) => slug));

// Keep the planning path independent of the backend-runtime dependency tracer.
const backendFrameworks = new Set([
  'express',
  'koa',
  'fastify',
  'hono',
  'h3',
  'elysia',
  'nestjs',
  'midway',
  'egg',
  'node'
]);
export const languageFrameworks = new Set([
  'fastapi',
  'flask',
  'django',
  'fasthtml',
  'python',
  'go'
]);

interface Manifest {
  main?: string;
  scripts?: Record<string, string>;
  engines?: { node?: string };
  devEngines?: { runtime?: { name?: string; version?: string } };
}

function isFile(root: string, file: string) {
  return fs
    .statSync(path.join(root, file), { throwIfNoEntry: false })
    ?.isFile();
}

function getBackendEntry(root: string, manifest: Manifest) {
  if (typeof manifest.main === 'string') {
    const relative = path.relative(root, path.resolve(root, manifest.main));
    if (
      !relative.startsWith('..' + path.sep) &&
      !path.isAbsolute(relative) &&
      isFile(root, relative)
    ) {
      return relative.split(path.sep).join('/');
    }
  }
  for (const name of ['server', 'index', 'app', 'main']) {
    for (const ext of ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts']) {
      for (const dir of ['', 'src/']) {
        const file = dir + name + '.' + ext;
        if (isFile(root, file)) return file;
      }
    }
  }
}

// The checker scans the entire api tree. Dependencies participate in
// detection but are not independent inputs to TypeScript precompilation.
export function scanApi(root: string, compilationInputs?: string[]) {
  let handlers = false;
  let language = false;
  function visit(dir: string, languageAllowed: boolean, dependency = false) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      const name = item.name;
      if (name.startsWith('.')) continue;
      const eligible =
        languageAllowed && !name.startsWith('_') && name !== 'node_modules';
      if (item.isDirectory()) {
        visit(
          path.join(dir, name),
          eligible,
          dependency || name === 'node_modules'
        );
      } else if (item.isFile()) {
        if (
          /\.[mc]?[jt]s$/.test(name) &&
          !/\.(?:test|spec)\.[mc]?[jt]s$|\.d\.[mc]?ts$/.test(name)
        ) {
          handlers = true;
          if (!dependency) compilationInputs?.push(path.join(dir, name));
        }
        if (eligible && /\.(?:py|go)$/.test(name) && !name.endsWith('_test.go'))
          language = true;
      }
      if (handlers && language && !compilationInputs) return;
    }
  }
  visit(path.join(root, 'api'), true);
  return { handlers, language };
}

export type ProjectAnalysis = ReturnType<typeof analyzeProject>;

export function analyzeProject(
  root: string,
  requested?: string,
  buildCommand?: string
) {
  const detector = new ProjectDetector(root);
  const options: DetectionOptions | undefined = buildCommand
    ? { buildCommand }
    : undefined;
  // A selected preset excludes unrelated matches in a combined application.
  const selected =
    requested && presets.has(requested)
      ? detector.resolveFramework(requested, options)
      : undefined;
  const preset = selected?.framework;
  const detected =
    preset && selected
      ? { ...selected, frameworks: [preset] }
      : detector.detectAll(options);
  const { frameworks } = detected;
  const manifest: Manifest = detected.hasPackageJson
    ? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    : {};
  const meta = frameworks.find((f) => f.isMetaFramework);
  const backend = frameworks.find((f) => backendFrameworks.has(f.slug));
  const api = scanApi(root);
  const dev = manifest.devEngines?.runtime;
  const node = (dev?.name === 'node' && dev.version) || manifest.engines?.node;
  return {
    frameworks,
    preset,
    meta,
    backend,
    api,
    hasPackageJson: detected.hasPackageJson,
    packageManager: detected.packageManager,
    scripts: manifest.scripts || {},
    nodeVersionRequirement:
      typeof node === 'string' && node.trim() ? node : undefined,
    backendEntry: backend ? getBackendEntry(root, manifest) : undefined,
    localBackends: frameworks.filter((f) => backendFrameworks.has(f.slug)),
    localPresets: frameworks.filter(
      (f) =>
        presets.has(f.slug) &&
        !backendFrameworks.has(f.slug) &&
        !languageFrameworks.has(f.slug)
    ),
    hasServerFramework: frameworks.some(
      (f) => f.isMetaFramework || backendFrameworks.has(f.slug)
    )
  };
}
