import fs from 'node:fs';
import path from 'node:path';

import {
  ProjectDetector,
  getSupportedBuildFrameworks,
  type DetectedFramework
} from '@alicloud-esa/framework-checker';

const presets = new Set(getSupportedBuildFrameworks().map(({ slug }) => slug));
export const metaFrameworks = new Set([
  'nextjs',
  'astro',
  'nuxtjs',
  'nitro',
  'tanstack-start',
  'solidstart',
  'sveltekit',
  'react-router',
  'remix',
  'vike'
]);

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
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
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

// Read only literal clues. Never import or evaluate a project's config in --plan.
function resolveMeta(
  root: string,
  frameworks: DetectedFramework[],
  manifest: Manifest
) {
  const dedicated = frameworks.find(({ slug }) => metaFrameworks.has(slug));
  if (dedicated) {
    if (dedicated.slug === 'react-router' && dedicated.runtime === 'static') {
      for (const ext of ['ts', 'js', 'mjs', 'cjs']) {
        const file = 'react-router.config.' + ext;
        if (!isFile(root, file)) continue;
        const content = fs.readFileSync(path.join(root, file), 'utf8');
        if (
          /\bssr\s*:\s*true\b/.test(content) &&
          !/\bssr\s*:\s*false\b/.test(content)
        )
          return { ...dedicated, runtime: 'server' as const };
      }
    }
    return dedicated;
  }
  const vite = frameworks.find(({ slug }) => slug === 'vite');
  if (!vite) return;
  if (manifest.dependencies?.vike || manifest.devDependencies?.vike) {
    return { ...vite, name: 'Vike', slug: 'vike', runtime: 'server' as const };
  }
  if (
    vite.runtime === 'server' ||
    ['ts', 'tsx', 'js', 'mjs'].some((ext) =>
      isFile(root, 'src/entry-server.' + ext)
    )
  ) {
    return { ...vite, runtime: 'server' as const };
  }
}

export type ProjectAnalysis = ReturnType<typeof analyzeProject>;

export function analyzeProject(root: string, requested?: string) {
  const detector = new ProjectDetector(root);
  const detected = detector.detectAll();
  const manifest: Manifest = detected.hasPackageJson
    ? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    : {};
  const slug = requested === 'vike' ? 'vite' : requested;
  const preset =
    slug && presets.has(slug)
      ? detector.resolveFramework(slug).framework
      : null;
  if (requested === 'vike' && preset) {
    Object.assign(preset, { slug: 'vike', name: 'Vike', runtime: 'server' });
  }
  // Explicit presets narrow the candidates. Automatic detection keeps combined apps.
  const frameworks = preset ? [preset] : detected.frameworks;
  const meta = resolveMeta(root, frameworks, manifest);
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
      (f) => metaFrameworks.has(f.slug) || backendFrameworks.has(f.slug)
    )
  };
}
const NUXT_GENERATE =
  /^(?:[A-Za-z_]\w*=[\w./,:=@%+-]*[ \t]+)*(?:(?:npx(?:[ \t]+(?:-y|--yes))?|(?:pnpm|yarn)[ \t]+exec|bunx)[ \t]+)?(?:nuxt|nuxi)[ \t]+generate(?=[ \t]|$)/;
const LITERAL_NUXT_ARGS =
  /^(?:[ \t]+(?:[\w./,:=@%+-]+|"[\w ./,:=@%+-]*"|'[\w ./,:=@%+-]*'))*$/;
const NUXT_INFO_FLAG = /[ \t]["']?-(?:[hv]|-(?:help|version))(?=[= \t"']|$)/;
const RUN_SCRIPT =
  /^(?:(?:npm|pnpm|yarn|bun)[ \t]+run|npm[ \t]+run-script)[ \t]+([\w.][\w:.-]*)$/;
const SCRIPT_SHORTCUT =
  /^(?:pnpm|yarn)[ \t]+(build|generate|[\w.][\w.-]*:[\w:.-]+)$/;
const MAX_SCRIPT_ALIASES = 32;

/** Only expand literal script aliases. Do not evaluate shell expressions. */
export function isNuxtStaticBuild(
  command: unknown,
  scripts?: Record<string, unknown> | null
): boolean {
  const visited = new Set<string>();
  while (typeof command === 'string') {
    const value = command.trim();
    const generate = NUXT_GENERATE.exec(value);
    if (generate) {
      const args = value.slice(generate[0].length);
      return LITERAL_NUXT_ARGS.test(args) && !NUXT_INFO_FLAG.test(args);
    }
    const name = (RUN_SCRIPT.exec(value) || SCRIPT_SHORTCUT.exec(value))?.[1];
    if (
      !name ||
      !scripts ||
      visited.has(name) ||
      visited.size === MAX_SCRIPT_ALIASES ||
      !Object.prototype.hasOwnProperty.call(scripts, name)
    ) {
      return false;
    }
    visited.add(name);
    command = scripts[name];
  }
  return false;
}
