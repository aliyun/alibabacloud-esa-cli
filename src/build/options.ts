import type { ArgumentsCamelCase, Argv } from 'yargs';

import t from '../i18n/index.js';

import type { BuildOptions } from './types.js';

// Do not set defaults here. Missing flags must not mask project settings.
export function projectBuildOptions(args: Argv) {
  return args
    .positional('entry', {
      type: 'string',
      describe: t('build_entry').d('Edge function entry file')
    })
    .option('root', {
      type: 'string',
      requiresArg: true,
      describe: t('build_root').d('Project directory')
    })
    .option('framework', {
      type: 'string',
      requiresArg: true,
      describe: t('build_framework').d('Framework preset')
    })
    .option('install-command', {
      type: 'string',
      requiresArg: true,
      describe: t('build_install_command').d('Dependency installation command')
    })
    .option('build-command', {
      type: 'string',
      requiresArg: true,
      describe: t('build_command').d('Application build command')
    })
    .option('assets', {
      alias: 'a',
      type: 'string',
      requiresArg: true,
      describe: t('build_assets').d('Static assets directory')
    })
    .option('backend-entry', {
      type: 'string',
      requiresArg: true,
      describe: t('build_backend_entry').d('Node.js backend entry file')
    })
    .option('minify', {
      alias: 'm',
      type: 'boolean',
      describe: t('build_minify').d('Minify the edge function')
    })
    .option('bundle', {
      type: 'boolean',
      describe: t('build_bundle').d(
        'Bundle the edge function (use --no-bundle to skip)'
      )
    })
    .option('prebuilt', {
      type: 'boolean',
      describe: t('build_prebuilt').d(
        'Use existing static assets and skip application installation and build'
      )
    });
}

// yargs returns arrays for repeated string options. Reject them before resolving
// a project directory or using a flag as an install/build command.
export function checkSingleOptions(
  argv: ArgumentsCamelCase,
  repeatable?: string
) {
  for (const [key, value] of Object.entries(argv)) {
    if (key !== '_' && key !== repeatable && Array.isArray(value)) {
      throw new Error(`Specify ${key} only once.`);
    }
  }
}

export function buildOverrides(argv: ArgumentsCamelCase): BuildOptions {
  const values = {
    framework: argv.framework,
    installCommand: argv.installCommand,
    buildCommand: argv.buildCommand,
    assetsDirectory: argv.assets,
    erEntry: argv.entry,
    backendEntry: argv.backendEntry,
    minify: argv.minify,
    prebuilt: argv.prebuilt,
    skipFunctionBuild: argv.bundle === undefined ? undefined : !argv.bundle
  };
  return Object.fromEntries(
    Object.entries(values).filter(([, v]) => v !== undefined)
  );
}
