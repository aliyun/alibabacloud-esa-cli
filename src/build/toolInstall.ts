import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import semver from 'semver';

import { commandEnvironment, runTool } from './commands.js';
import { inside } from './meta/paths.js';

export type ToolName = 'pcg' | 'builder';
export interface NpmToolSpec {
  package: string;
  version: string;
  registry: string;
  integrity: string;
}

// Trust package names in code, even when reading the bundled version pins.
export const toolPackages = Object.freeze<Record<ToolName, string>>({
  builder: 'esa-builders',
  pcg: 'esa-pcg-cli'
});
const bins = { builder: 'esa-builders', pcg: 'pcg' };

export async function fileIntegrity(file: string) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return 'sha512-' + hash.digest('base64');
}

export async function installedToolEntry(
  directory: string,
  name: ToolName,
  spec: NpmToolSpec
) {
  const root = await realpath(directory);
  const base = path.join(root, 'node_modules', toolPackages[name]);
  const manifest = path.join(base, 'package.json');
  if (
    (await realpath(base)) !== base ||
    !inside(base, await realpath(manifest))
  ) {
    throw new Error('Tool package must be installed inside its own directory.');
  }
  const pkg = JSON.parse(await readFile(manifest, 'utf8'));
  const bin = pkg.bin?.[bins[name]];
  if (
    pkg.name !== toolPackages[name] ||
    pkg.version !== spec.version ||
    typeof bin !== 'string' ||
    !bin ||
    path.isAbsolute(bin)
  ) {
    throw new Error(
      'Invalid installed package or missing bin for ' + spec.package
    );
  }
  const entry = await realpath(path.resolve(base, bin));
  if (!inside(base, entry) || !(await stat(entry)).isFile()) {
    throw new Error('Invalid executable for ' + spec.package);
  }
  return entry;
}

export async function withVerifiedTarball<T>(
  spec: NpmToolSpec,
  use: (tarball: string) => Promise<T>,
  temporaryRoot = os.tmpdir()
) {
  if (
    !Object.values(toolPackages).includes(spec.package) ||
    !semver.valid(spec.version) ||
    !/^[0-9]/.test(spec.version)
  ) {
    throw new Error('Invalid pinned tool package or version.');
  }
  const identity = spec.package + '@' + spec.version;
  const directory = await mkdtemp(path.join(temporaryRoot, 'esa-tool-pack-'));
  const tarball = path.join(
    directory,
    spec.package + '-' + spec.version + '.tgz'
  );
  const env = commandEnvironment(directory);
  try {
    await runTool(
      'npm',
      [
        'pack',
        identity,
        '--pack-destination',
        directory,
        '--silent',
        '--registry',
        spec.registry,
        '--ignore-scripts',
        '--prefer-offline'
      ],
      directory,
      env
    );
    if ((await fileIntegrity(tarball)) !== spec.integrity) {
      throw new Error('Tarball integrity mismatch for ' + identity);
    }
    return await use(tarball);
  } catch (cause) {
    const error = cause as Error & {
      exitCode?: number;
      signal?: NodeJS.Signals;
    };
    throw Object.assign(
      new Error('Cannot install ' + identity + ': ' + error.message),
      {
        code: 'INSTALL_FAILED',
        exitCode: error.exitCode,
        signal: error.signal
      }
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Install into a new, caller-owned directory outside the project. */
export async function installToolAt(
  directory: string,
  name: ToolName,
  spec: NpmToolSpec
) {
  if (spec.package !== toolPackages[name])
    throw new Error('Unexpected tool package.');
  await writeFile(path.join(directory, 'package.json'), '{"private":true}\n', {
    mode: 0o600,
    flag: 'wx'
  });
  return withVerifiedTarball(
    spec,
    async (tarball) => {
      await runTool(
        'npm',
        [
          'install',
          tarball,
          '--prefix',
          directory,
          '--global=false',
          '--no-save',
          '--package-lock=false',
          '--registry',
          spec.registry,
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--prefer-offline'
        ],
        directory,
        commandEnvironment(directory)
      );
      return installedToolEntry(directory, name, spec);
    },
    directory
  );
}
