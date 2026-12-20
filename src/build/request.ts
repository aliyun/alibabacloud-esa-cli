import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { getRoot } from '../utils/fileUtils/base.js';

import type { BuildOptions, PlanInput } from './types.js';

export interface BuildRequest {
  schemaVersion: 1;
  buildId: string;
  projectDir: string;
  sourceOrigin: NonNullable<PlanInput['sourceOrigin']>;
  contentKind: NonNullable<PlanInput['contentKind']>;
  console?: Pick<
    BuildOptions,
    | 'framework'
    | 'buildCommand'
    | 'installCommand'
    | 'assetsDirectory'
    | 'erEntry'
  >;
  detectedDefaults?: Pick<BuildOptions, 'assetsDirectory' | 'entry'>;
  environment?: PlanInput['environment'];
  capabilities?: PlanInput['capabilities'];
  limits?: PlanInput['limits'];
}

type FieldType = 'string' | 'boolean' | 'count' | 'bytes' | 'framework';
const sections = {
  console: {
    framework: 'framework',
    installCommand: 'string',
    buildCommand: 'string',
    assetsDirectory: 'string',
    erEntry: 'string'
  },
  detectedDefaults: {
    entry: 'string',
    assetsDirectory: 'string'
  },
  environment: { nodeVersion: 'string', platform: 'string', arch: 'string' },
  capabilities: { efc: 'boolean' },
  limits: {
    maxAssetFiles: 'count',
    maxSingleAssetBytes: 'bytes',
    maxZipBytes: 'bytes'
  }
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validField(type: FieldType, value: unknown): boolean {
  if (type === 'count')
    return Number.isSafeInteger(value) && Number(value) >= 0;
  // The cloud API specifies MiB and GiB. A fractional quota can convert
  // to a non-integer byte limit, which is compared directly to the file size.
  if (type === 'bytes')
    return (
      typeof value === 'number' &&
      value >= 0 &&
      value <= Number.MAX_SAFE_INTEGER
    );
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'framework' && value === null) return true;
  return typeof value === 'string' && !value.includes('\0');
}

// Reject misspelled settings instead of silently falling back to a default.
export function readBuildRequest(filename: string): BuildRequest {
  const raw = readFileSync(filename, 'utf8');
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON in --request file.');
  }
  if (!isRecord(data) || data.schemaVersion !== 1) {
    throw new Error('Expected a build request with schemaVersion 1.');
  }
  for (const key of ['buildId', 'projectDir'] as const) {
    const value = data[key];
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
      throw new Error(`Invalid build request field: ${key}`);
    }
  }
  if (
    data.sourceOrigin !== 'git' &&
    data.sourceOrigin !== 'upload' &&
    data.sourceOrigin !== 'local'
  ) {
    throw new Error('Expected sourceOrigin to be git, upload or local.');
  }
  if (
    data.contentKind !== 'source' &&
    data.contentKind !== 'assets' &&
    data.contentKind !== 'er'
  ) {
    throw new Error('Expected contentKind to be source, assets or er.');
  }
  for (const key of Object.keys(data)) {
    if (
      [
        'schemaVersion',
        'buildId',
        'projectDir',
        'sourceOrigin',
        'contentKind'
      ].includes(key)
    )
      continue;
    if (
      !Object.prototype.hasOwnProperty.call(sections, key) ||
      !isRecord(data[key])
    ) {
      throw new Error(`Invalid build request field: ${key}`);
    }
    const fields: Record<string, FieldType> =
      sections[key as keyof typeof sections];
    for (const [name, value] of Object.entries(data[key])) {
      if (
        !Object.prototype.hasOwnProperty.call(fields, name) ||
        !validField(fields[name], value)
      ) {
        throw new Error(`Invalid build request field: ${key}.${name}`);
      }
    }
  }
  return data as unknown as BuildRequest;
}

function withinWorkspace(workspace: string, target: string) {
  const relative = path.relative(workspace, target);
  if (
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      'The requested project must stay within the working directory.'
    );
  }
}

export function createPlanInput(
  request: BuildRequest | undefined,
  root: string | undefined,
  cliOptions: BuildOptions
): PlanInput {
  const workspace = realpathSync(process.cwd());
  if (request && path.win32.isAbsolute(request.projectDir)) {
    throw new Error('projectDir must be relative to the working directory.');
  }
  const target = path.resolve(
    workspace,
    root ?? request?.projectDir ?? getRoot()
  );
  if (request) withinWorkspace(workspace, target);
  const projectRoot = realpathSync(target);
  if (!statSync(projectRoot).isDirectory())
    throw new Error('Project root must be a directory.');
  if (request) {
    withinWorkspace(workspace, projectRoot);
    for (const file of ['esa.jsonc', 'package.json']) {
      try {
        withinWorkspace(workspace, realpathSync(path.join(projectRoot, file)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  return {
    projectRoot,
    cliOptions,
    requestMode: !!request,
    sourceOrigin: request?.sourceOrigin ?? 'local',
    contentKind: request?.contentKind ?? 'source',
    consoleOptions: request?.console,
    detectedDefaults: request?.detectedDefaults,
    environment: request?.environment,
    capabilities: request?.capabilities,
    limits: request?.limits
  };
}
