import { readFileSync } from 'node:fs';

import semver from 'semver';

import { acquireTool } from './toolCache.js';
import type { NpmToolSpec, ToolName } from './toolInstall.js';

export interface Toolchain {
  schemaVersion: 1;
  tools: Record<ToolName, NpmToolSpec>;
}

const registry = 'https://registry.npmjs.org';
const defaults: Toolchain = {
  schemaVersion: 1,
  tools: {
    pcg: {
      package: 'esa-pcg-cli',
      version: '0.2.1-beta.11',
      registry,
      integrity:
        'sha512-GumutEIBOPXrhmb1eG+ZtJLpWWRp/yoM4T9yX2NbkltqhCRiBt2f0B+GPlqMyCoZq0P3ehFN4YKBa8VEWwy9Bg=='
    },
    builder: {
      package: 'esa-builders',
      version: '0.0.1-beta.3',
      registry,
      integrity:
        'sha512-iLM2sYoI/9t9T3yM3cL5EWihOgos/2UHFunz4UNz9HVszjmN4fHvgTnkxclJDBB63ZlwWEUKuf8i/FtedyMfAQ=='
    }
  }
};

function fields(
  value: unknown,
  keys: string[]
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

export function readToolchain(filename?: string): Toolchain {
  if (filename === undefined) return defaults;
  const raw = readFileSync(filename, 'utf8');
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON in --toolchain file.');
  }
  if (
    !fields(data, ['schemaVersion', 'tools']) ||
    data.schemaVersion !== 1 ||
    !fields(data.tools, ['pcg', 'builder'])
  ) {
    throw new Error('Expected a complete toolchain with schemaVersion 1.');
  }
  for (const name of ['pcg', 'builder'] as const) {
    const spec = data.tools[name];
    if (
      !fields(spec, ['package', 'version', 'registry', 'integrity']) ||
      spec.package !== defaults.tools[name].package
    ) {
      throw new Error('Invalid tool descriptor for ' + name);
    }
    const version =
      typeof spec.version === 'string' && semver.parse(spec.version);
    if (
      !version ||
      spec.version !==
        version.version +
          (version.build.length ? '+' + version.build.join('.') : '')
    ) {
      throw new Error('Expected an exact npm version for ' + name);
    }
    if (spec.registry !== registry && spec.registry !== registry + '/') {
      throw new Error('Untrusted npm registry for ' + name);
    }
    spec.registry = registry;
    if (
      typeof spec.integrity !== 'string' ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(spec.integrity) ||
      Buffer.from(spec.integrity.slice(7), 'base64').toString('base64') !==
        spec.integrity.slice(7)
    ) {
      throw new Error('Invalid SHA-512 integrity for ' + name);
    }
  }
  return data as unknown as Toolchain;
}

type ToolStage = 'install' | 'prepare' | 'projectBuild' | 'build' | 'package';
export interface ToolRecord {
  package: string;
  targetVersion: string;
  integrity: string;
  actualVersion?: string;
  cacheHit?: boolean;
  verificationDurationMs?: number;
  installDurationMs: number;
  executionDurationMs: number;
  stages: {
    name: ToolStage;
    durationMs: number;
    status: 'success' | 'failed';
  }[];
  status: 'success' | 'failed';
  failedStage?: ToolStage;
}

export class BuildTools {
  readonly records: Partial<Record<ToolName, ToolRecord>> = {};
  constructor(readonly specs: Toolchain['tools']) {}

  async acquire(name: ToolName) {
    const lease = await this.measure(name, 'install', () =>
      acquireTool(name, this.specs[name])
    );
    const record = this.records[name]!;
    record.cacheHit = lease.cacheHit;
    record.installDurationMs = lease.installDurationMs;
    record.verificationDurationMs = lease.verificationDurationMs;
    return lease;
  }

  async measure<T>(
    name: ToolName,
    stage: ToolStage,
    action: () => Promise<T>
  ): Promise<T> {
    const spec = this.specs[name];
    const record = (this.records[name] ??= {
      package: spec.package,
      targetVersion: spec.version,
      integrity: spec.integrity,
      installDurationMs: 0,
      executionDurationMs: 0,
      stages: [],
      status: 'success'
    } as ToolRecord);
    const start = Date.now();
    let status: ToolRecord['status'] = 'failed';
    try {
      const result = await action();
      status = 'success';
      if (stage === 'install') {
        record.actualVersion = spec.version;
        record.cacheHit = false;
      }
      return result;
    } catch (error) {
      record.status = 'failed';
      record.failedStage = stage;
      throw error;
    } finally {
      const durationMs = Date.now() - start;
      if (stage === 'install') record.installDurationMs += durationMs;
      else record.executionDurationMs += durationMs;
      record.stages.push({ name: stage, durationMs, status });
    }
  }
}
