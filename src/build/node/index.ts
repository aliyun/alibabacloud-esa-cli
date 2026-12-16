import { promises as fs } from 'node:fs';
import path from 'node:path';

import { ProjectDetector } from '@alicloud-esa/framework-checker';

import type { BackendContext } from '../backend.js';
import { metaFrameworks } from '../detect.js';

async function handlerFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(folder: string) {
    let children;
    try {
      children = await fs.readdir(folder, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw error;
    }
    for (const file of children) {
      if (file.name.startsWith('.') || file.name === 'node_modules') continue;
      const name = path.join(folder, file.name);
      if (file.isDirectory()) await visit(name);
      else if (
        file.isFile() &&
        /\.[mc]?[jt]s$/.test(file.name) &&
        !/\.(?:test|spec)\.[mc]?[jt]s$|\.d\.[mc]?ts$/.test(file.name)
      ) {
        files.push(name);
      }
    }
  }
  await visit(dir);
  return files;
}

function shouldRecheck(ctx: BackendContext): boolean {
  const { plan } = ctx;
  return (
    ctx.contentKind === 'source' &&
    plan.frameworkMode === 'legacy' &&
    !plan.legacyEfcFallback &&
    plan.allowStandaloneHandlers &&
    plan.needsApplicationBuild &&
    ((!!plan.build.command && plan.build.source !== 'default') ||
      (plan.install.required && plan.install.source !== 'default'))
  );
}

/**
 * Use the installation-time snapshot except for legacy sources whose explicit
 * command created a backend. Handler files can also appear during a build.
 */
export async function packageNode(ctx: BackendContext): Promise<boolean> {
  const { plan } = ctx;
  if (
    !ctx.allowed ||
    plan.prebuilt ||
    plan.frameworkMode === 'unsupported' ||
    plan.language ||
    plan.tasks.includes('meta')
  )
    return false;

  const root = await fs.realpath(ctx.root);
  let frameworks = plan.frameworks;
  let backend = plan.tasks.includes('backend');
  const entry =
    plan.backendEntrySource === 'config' || plan.backendEntrySource === 'cli'
      ? plan.backendEntry
      : undefined;
  if (!backend && shouldRecheck(ctx)) {
    const detection = new ProjectDetector(root).detectAll();
    const detected = detection.frameworks;
    const hasMeta = detected.some(
      (f) =>
        metaFrameworks.has(f.slug) ||
        (f.slug === 'vite' && f.runtime === 'server')
    );
    if (!hasMeta) {
      frameworks = detected.map((f) => f.slug);
      const { SUPPORTED_FRAMEWORK_SLUGS } =
        await import('@alicloud-esa/framework-checker/backend-runtime');
      backend = frameworks.some((slug) =>
        (SUPPORTED_FRAMEWORK_SLUGS as readonly string[]).includes(slug)
      );
      if (backend && ctx.reportedDetection) {
        ctx.reportedDetection.frameworks = frameworks;
        ctx.reportedDetection.packageManager = detection.packageManager.name;
        ctx.reportedDetection.hasPackageJson = detection.hasPackageJson;
      }
    }
  }
  if (entry && !backend) {
    throw new Error(
      'regionFunction.entry requires a source project using the Node.js backend framework build path.'
    );
  }
  const files =
    !backend && plan.allowStandaloneHandlers
      ? await handlerFiles(path.join(root, 'api'))
      : [];
  if (!backend && !files.length) return false;

  // Keep the compiler and dependency tracer off the ordinary static path.
  const { writeNodeRuntime } = await import('./runtime.js');
  await writeNodeRuntime({ ...ctx, root }, frameworks, entry, files);
  return true;
}
