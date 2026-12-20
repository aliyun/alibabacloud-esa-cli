import { statSync } from 'node:fs';
import path from 'node:path';

import semver from 'semver';

import {
  analyzeProject,
  isNuxtStaticBuild,
  languageFrameworks,
  type ProjectAnalysis
} from './detect.js';
import type {
  BuildCommand,
  BuildPlan,
  ConfigSource,
  PlanInput
} from './types.js';

export const unsupportedFrameworkWarning =
  'Unsupported framework preset. EFC is skipped. Static assets and Edge Functions remain available.';

const nodeVersions = [
  'v24.13.0',
  'v22.16.0',
  'v20.19.4',
  'v18.20.8',
  'v16.20.2',
  'v14.21.3',
  'v12.22.12',
  'v26.7.0'
];
const defaultNode = 'v26.7.0';

function targetNode(input: PlanInput, requirement?: string) {
  const requested =
    input.environment?.nodeVersion ??
    (input.requestMode ? defaultNode : process.version);
  const current =
    nodeVersions.find(
      (v) =>
        semver.major(v) + '.x' === requested ||
        (!input.requestMode && String(semver.major(v)) === requested)
    ) ?? (input.requestMode ? defaultNode : requested);
  if (!requirement || semver.satisfies(current, requirement)) return current;
  if (semver.valid(requirement) && !/[^\d.-]/.test(requirement))
    return 'v' + semver.valid(requirement);
  return (
    nodeVersions.find((v) => semver.satisfies(v, requirement)) ?? defaultNode
  );
}

function text(
  cli?: unknown,
  config?: unknown,
  control?: unknown,
  fallback?: unknown,
  preserveWhitespace = false
): [string, ConfigSource] {
  for (const [key, value] of Object.entries({
    cli,
    config,
    console: control,
    default: fallback
  })) {
    if (
      typeof value === 'string' &&
      (preserveWhitespace ? value : value.trim())
    )
      return [value, key as ConfigSource];
  }
  return ['', 'none'];
}

function setting(value: unknown) {
  return typeof value === 'string' ? (value.trim() ? value : '') : undefined;
}

function command(
  value: string | null = '',
  source: ConfigSource = 'none',
  kind: BuildCommand['kind'] = 'custom',
  script?: string
): BuildCommand {
  return {
    command: value ?? '',
    source,
    kind: value ? kind : 'none',
    ...(script && { script })
  };
}

function automaticBuild(
  project: ProjectAnalysis,
  mode: BuildPlan['frameworkMode']
) {
  const hasScript = (name: string) => !!setting(project.scripts[name]);
  if (mode === 'others' || mode === 'unsupported') {
    if (!hasScript('build')) return command();
    const name = ['vercel-build', 'now-build', 'build'].find(hasScript)!;
    return command(
      project.packageManager.name + ' run ' + name,
      'default',
      'script',
      name
    );
  }
  const selected = project.preset ?? project.localPresets[0];
  if (mode !== 'preset' || !selected) return command();
  const { slug, settings } = selected;
  const script = settings.consoleBuildCommand?.match(
    /^(?:npm|pnpm|yarn|bun)\s+run\s+([\w:-]+)$/
  )?.[1];
  if (script && hasScript(script))
    return command(settings.consoleBuildCommand, 'default', 'script', script);
  const native =
    slug === 'eleventy' && settings.buildCommand === 'npx @11ty/eleventy'
      ? 'eleventy'
      : settings.buildCommand;
  return setting(native) ? command(native, 'default', 'native') : command();
}

function languagePlan(
  project: ProjectAnalysis,
  requested: string,
  functionsMode: boolean
): BuildPlan['language'] {
  if (requested)
    return languageFrameworks.has(requested)
      ? { framework: requested }
      : undefined;
  if (
    project.api.handlers ||
    project.hasServerFramework ||
    (!functionsMode && project.hasPackageJson)
  )
    return;
  const detected =
    !functionsMode &&
    project.frameworks.some((item) => languageFrameworks.has(item.slug));
  if (detected || project.api.language)
    return functionsMode ? { framework: null } : {};
}

function nested(value: unknown, field: string) {
  if (value && typeof value === 'object')
    return (value as Record<string, unknown>)[field];
}

// Preset selection, empties and fallback commands intentionally follow TestStep.
// Keep the snapshot read-only. No project scripts or plugins are run here.
export function resolveBuildPlan(input: PlanInput): BuildPlan {
  const {
    cliOptions: cli = {},
    consoleOptions: control = {},
    detectedDefaults: defaults = {},
    contentKind = 'source'
  } = input;
  const config = input.projectConfig ?? {};
  if (config.framework != null && typeof config.framework !== 'string') {
    throw new Error(
      'Unsupported framework. Select a supported framework or Others.'
    );
  }
  const [framework, requestedSource] = text(
    cli.framework,
    config.framework,
    control.framework
  );
  const requested = framework.trim();
  const project = analyzeProject(input.projectRoot, requested);
  const { frameworks, hasPackageJson, scripts, packageManager: pm } = project;
  // An explicit ER path is looked up literally, including a whitespace-only name.
  const [erEntry, erEntrySource] = text(
    cli.erEntry ?? cli.entry,
    config.entry,
    control.erEntry,
    defaults.entry,
    true
  );
  const assetArgs = [
    cli.assetsDirectory,
    nested(config.assets, 'directory'),
    control.assetsDirectory
  ] as const;
  // An empty setting inherits the next source. A whitespace-only path must
  // not silently select a different deployment directory.
  for (const [index, value] of assetArgs.entries()) {
    if (typeof value !== 'string' || value === '') continue;
    if (!value.trim()) {
      const field = [
        '--assets',
        'esa.jsonc assets.directory',
        'ESA console AssetsDirectory'
      ][index];
      throw new Error(
        `${field} cannot contain only whitespace. Specify a directory or remove this setting.`
      );
    }
    break;
  }
  const configuredEntry =
    cli.backendEntry !== undefined
      ? cli.backendEntry
      : nested(config.regionFunction, 'entry');
  const prebuilt = !!cli.prebuilt;
  const source = contentKind === 'source' && !prebuilt;
  const language = source
    ? languagePlan(project, requested, config.framework === null)
    : undefined;
  const conflicts: string[] = [];
  const warnings: string[] = [];
  const skipped: string[] = [];
  // Local inference must not narrow combined projects to a single frontend preset.
  const inferLocal =
    !input.requestMode &&
    source &&
    !language &&
    !requested &&
    config.framework !== null &&
    !erEntry &&
    !text(...assetArgs)[0] &&
    config.installCommand === undefined &&
    config.buildCommand === undefined;
  if (inferLocal) {
    for (const group of [project.localPresets, project.localBackends]) {
      if (group.length > 1) conflicts.push(...group.map((item) => item.slug));
    }
  }
  const local =
    inferLocal && !conflicts.length ? project.localPresets[0] : undefined;
  let mode: BuildPlan['frameworkMode'];
  if (local || (language && requested) || project.preset) mode = 'preset';
  else if (!requested) mode = 'legacy';
  else if (requested === 'Others') mode = 'others';
  else {
    mode = 'unsupported';
    warnings.push(unsupportedFrameworkWarning);
  }
  const generic = mode === 'others' || mode === 'unsupported';
  const legacy = mode === 'legacy';
  const legacyUpload =
    legacy && input.sourceOrigin === 'upload' && source && hasPackageJson;
  const upload = legacyUpload ? frameworks[0] : undefined;
  const skipUploadBuild =
    legacyUpload &&
    setting(config.buildCommand) === '' &&
    !setting(control.buildCommand);
  const skipBuild = skipUploadBuild || setting(cli.buildCommand) === '';
  function explicit(field: 'installCommand' | 'buildCommand') {
    if (prebuilt) return command();
    const option = setting(cli[field]);
    if (option !== undefined) return command(option, 'cli');
    const file = setting(config[field]);
    const consoleValue = setting(control[field]);
    const keepEmpty =
      language ||
      (field === 'buildCommand' ? generic || skipUploadBuild : legacy);
    if (file || (file === '' && keepEmpty)) return command(file, 'config');
    if (
      language &&
      consoleValue &&
      /^\s*(?:npx|npm|pnpm|yarn|bun|cnpm)(?:\s|$)/.test(consoleValue)
    ) {
      warnings.push(
        'Ignoring console ' +
          field +
          ' for Python/Go because it invokes a Node package manager.'
      );
    } else if (
      consoleValue ||
      (consoleValue === '' && generic && field === 'buildCommand')
    ) {
      return command(consoleValue, 'console');
    }
    return command();
  }
  let build = explicit('buildCommand');
  if (source && !language && build.source === 'none') {
    const uploadBuild = upload?.settings.consoleBuildCommand;
    build =
      setting(config.buildCommand) === undefined && setting(uploadBuild)
        ? command(uploadBuild, 'default')
        : automaticBuild(project, mode);
  }
  const canBuild = source || !!build.command;
  const detectRuntime = canBuild && !generic && !language;
  const meta = detectRuntime ? project.meta : undefined;
  const backend = detectRuntime && !meta ? project.backend : undefined;
  const localEntry =
    !input.requestMode &&
    source &&
    configuredEntry !== undefined &&
    detectRuntime &&
    !meta;
  const hasBackend = !!backend || localEntry;
  const selected = project.preset ?? local ?? upload;
  let install = explicit('installCommand');
  if (
    !prebuilt &&
    !language &&
    install.source === 'none' &&
    hasPackageJson &&
    (!legacy || (legacyUpload && (!backend || build.command)))
  ) {
    install = command(
      selected?.settings.installCommand || pm.installCommand,
      'default'
    );
  }
  const legacyCommands = !!(build.command || install.command);
  const script = setting(scripts.build)
    ? command(pm.name + ' run build', 'default', 'script', 'build')
    : command();
  const fallbackMeta =
    legacy &&
    !build.command &&
    !skipBuild &&
    meta?.runtime === 'server' &&
    !(meta.slug === 'nuxtjs' && isNuxtStaticBuild(script.command, scripts));
  const fallback =
    fallbackMeta ||
    (legacy &&
      !legacyCommands &&
      (!!backend || (localEntry && hasPackageJson)));
  const allowStandaloneHandlers =
    !prebuilt &&
    !language &&
    mode !== 'unsupported' &&
    !meta &&
    !hasBackend &&
    (!legacy || canBuild);
  const tasks: BuildPlan['tasks'] = [];
  if (prebuilt || contentKind === 'assets') tasks.push('assets');
  if (contentKind === 'er') tasks.push('er');
  if (language) tasks.push('language');
  else if (build.command || fallbackMeta) {
    tasks.push('application');
    if (meta) tasks.push('meta');
  }
  if (hasBackend) tasks.push('backend');
  if (canBuild && project.api.handlers && allowStandaloneHandlers)
    tasks.push('handlers');
  // TestStep records both the upload kind and the resolved ER entry. These
  // markers describe one ER artifact, even when both appear in the request.
  if (erEntry && (input.requestMode || !tasks.includes('er'))) tasks.push('er');
  const needsApplicationBuild =
    !!language ||
    localEntry ||
    (canBuild &&
      (legacy
        ? legacyCommands || fallback
        : tasks.some((t) => t !== 'assets' && t !== 'er')));
  const requiredByEr =
    !language &&
    !legacy &&
    tasks.includes('er') &&
    hasPackageJson &&
    !!install.command &&
    install.source !== 'default';
  if (!needsApplicationBuild && install.source === 'default')
    install = command();
  const native = fallbackMeta ? meta.settings.buildCommand : undefined;
  const legacyEfcFallback = fallback
    ? {
        build: skipBuild
          ? build
          : !script.command && setting(native)
            ? command(native, 'default', 'native')
            : script,
        install: install.source === 'none' ? pm.installCommand : ''
      }
    : undefined;
  const inferAssets =
    !language &&
    (mode === 'preset' ||
      (source &&
        (generic || legacyCommands) &&
        (!tasks.includes('er') || !!meta || !!backend)));
  const assetFramework = generic
    ? frameworks.find(
        (item) => item.runtime === 'static' && item.assetsDirectory
      )
    : (local ?? frameworks[0]);
  const localIndex =
    !input.requestMode &&
    !hasPackageJson &&
    !language &&
    !hasBackend &&
    !erEntry &&
    statSync(path.join(input.projectRoot, 'index.html'), {
      throwIfNoEntry: false
    })?.isFile();
  const [assetsDirectory, assetsSource] = text(
    ...assetArgs,
    defaults.assetsDirectory ||
      upload?.assetsDirectory ||
      ((inferAssets || prebuilt) && assetFramework?.assetsDirectory) ||
      (localIndex && '.')
  );
  if (prebuilt && !assetsDirectory) {
    throw new Error(
      'Specify an existing static directory with --assets when using --prebuilt.'
    );
  }
  if (!input.requestMode && assetsDirectory && !tasks.includes('assets'))
    tasks.push('assets');
  const [backendEntry, backendEntrySource] = text(
    cli.backendEntry,
    configuredEntry,
    undefined,
    backend && project.backendEntry
  );
  if (configuredEntry !== undefined && !language) {
    const file =
      typeof configuredEntry === 'string' ? configuredEntry.trim() : '';
    if (
      !file ||
      path.win32.isAbsolute(file) ||
      /^[a-z]:/i.test(file) ||
      path.win32.normalize(file).split('\\')[0] === '..'
    ) {
      throw new Error(
        'regionFunction.entry must be a non-empty file path relative to the project root.'
      );
    }
    if (
      !source ||
      !needsApplicationBuild ||
      mode === 'unsupported' ||
      tasks.includes('meta')
    ) {
      throw new Error('regionFunction.entry requires a backend source build.');
    }
    if (input.capabilities?.efc === false)
      throw new Error(
        'regionFunction.entry requires EFC deployment permission.'
      );
  }
  const staticNuxt =
    meta?.slug === 'nuxtjs' &&
    isNuxtStaticBuild(build.command || script.command, scripts);
  const requiresEfc = !!(
    backend ||
    language ||
    (allowStandaloneHandlers && project.api.handlers) ||
    configuredEntry !== undefined ||
    (tasks.includes('meta') && meta?.runtime === 'server' && !staticNuxt)
  );
  const allowed = input.capabilities?.efc;
  if (allowed === false && requiresEfc) {
    skipped.push('efc_not_allowed');
  } else if (legacyEfcFallback && !input.requestMode) {
    // Cloud planning and execution both resolve these after checking EFC access.
    if (legacyEfcFallback.install)
      install = command(legacyEfcFallback.install, 'default');
    build = legacyEfcFallback.build;
  }
  if (prebuilt) skipped.push('prebuilt_content');
  if (!tasks.length && !needsApplicationBuild && !assetsDirectory)
    skipped.push('no_build_tasks');
  const primary = meta ?? backend ?? local ?? frameworks[0];
  return {
    frameworkMode: mode,
    framework: meta?.slug || requested || local?.slug || primary?.slug,
    frameworkSource:
      requestedSource !== 'none'
        ? requestedSource
        : primary
          ? 'default'
          : 'none',
    frameworks: frameworks.map((item) => item.slug),
    hasPackageJson,
    renderMode: localEntry ? 'server' : primary?.runtime,
    packageManager: pm.name,
    nodeVersion: targetNode(
      input,
      language ? undefined : project.nodeVersionRequirement
    ),
    nodeVersionRequirement: language
      ? undefined
      : project.nodeVersionRequirement,
    tasks,
    build,
    install: {
      command: install.command,
      source: install.source,
      requiredByEr,
      required:
        !language &&
        (needsApplicationBuild || requiredByEr) &&
        hasPackageJson &&
        !!install.command
    },
    needsApplicationBuild,
    allowStandaloneHandlers,
    legacyEfcFallback,
    language,
    requiresEfc,
    assetsDirectory,
    assetsSource,
    erEntry,
    erEntrySource,
    backendEntry: backendEntry?.trim() || undefined,
    backendEntrySource,
    minify:
      cli.minify ??
      (config.minify === true ||
        (config.minify === undefined && !!input.requestMode)),
    skipFunctionBuild:
      cli.skipFunctionBuild ?? config.skipFunctionBuild === true,
    prebuilt,
    warnings,
    skipped,
    conflicts
  };
}
