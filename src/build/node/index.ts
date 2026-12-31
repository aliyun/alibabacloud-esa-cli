import { promises as fs } from 'node:fs';

import {
  frameworkDefinitions,
  ProjectDetector
} from '@alicloud-esa/framework-checker';

import type { BackendContext } from '../backend.js';
import { scanApi } from '../detect.js';

function shouldRecheck(ctx: BackendContext): boolean {
  const { plan } = ctx;
  return (
    ctx.contentKind === 'source' &&
    plan.frameworkMode === 'legacy' &&
    !plan.legacyEfcFallback &&
    // An install-only static meta-framework has no build task. Its initial
    // detection still takes precedence over files produced by installation.
    !frameworkDefinitions.some(
      (fw) => fw.isMetaFramework && plan.frameworks.includes(fw.slug)
    ) &&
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
    (plan.tasks.includes('meta') && plan.renderMode !== 'static')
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
    const hasMeta = detected.some((f) => f.isMetaFramework);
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
  let files: string[] | undefined;
  if (!backend) {
    if (!plan.allowStandaloneHandlers) return false;
    files = [];
    if (!scanApi(root, files).handlers) return false;
  }

  // Keep the compiler and dependency tracer off the ordinary static path.
  const { writeNodeRuntime } = await import('./runtime.js');
  await writeNodeRuntime({ ...ctx, root }, frameworks, entry, files);
  return true;
}
