import { promises as fs } from 'node:fs';
import path from 'node:path';

import AdmZip from 'adm-zip';

import type { ArtifactStats } from './artifactStats.js';
import { assetLocation, invalidAssetPath, within } from './assetPaths.js';
import { checkFcFiles } from './backend.js';
import type { BuildInputFiles } from './inputFiles.js';
import type { RoutineFile } from './routine.js';
import type { ConfigSource, PlanInput } from './types.js';

interface ArchiveOptions {
  artifactStats?: ArtifactStats;
  log?: (message: string) => void;
  pcgPacked?: boolean;
  projectRoot: string;
  assetBoundary?: string;
  workspaceOutput?: string;
  assetsDirectory: string;
  assetsSource?: ConfigSource;
  outDir: string;
  zipPath: string;
  routine?: RoutineFile[];
  fc?: { directory: string; generated: boolean };
  generatedAssetsDir?: string;
  limits?: PlanInput['limits'];
  ignorePaths?: string[];
  excludeFallbackFc?: boolean;
  inputs?: BuildInputFiles;
}

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

// Match the cloud builder's exclusions. A local root may also contain CLI
// settings, credentials and previous runs that must not become public assets.
const ignored = new Set([
  '.git',
  'node_modules',
  'esa.jsonc',
  'esa.toml',
  '.esa',
  '.pcg',
  '.esa-builders-tmp',
  '.esa-builders',
  '.ssh',
  '.aws',
  '.aliyun',
  '.npmrc',
  '.yarnrc.yml',
  '.netrc',
  '.pypirc'
]);
function privateName(name: string) {
  return (
    ignored.has(name.toLowerCase()) ||
    /^(?:\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519))$|\.(?:pem|key|p12|pfx)$/i.test(
      name
    )
  );
}

type AssetFiles = Map<string, { file: string; mode: number; size: number }>;

async function collectAssets(
  options: ArchiveOptions,
  zip: AdmZip,
  files: AssetFiles,
  sourceKind: 'project' | 'generated'
) {
  const {
    projectRoot,
    assetsDirectory,
    assetsSource,
    outDir,
    ignorePaths = []
  } = options;
  if (!assetsDirectory) {
    options.log?.('Assets directory not set, skipping');
    return;
  }

  const project = await fs.realpath(projectRoot);
  const boundary = options.assetBoundary ?? project;
  if (!within(boundary, project)) throw invalidAssetPath();
  const { root, start } = assetLocation(
    project,
    boundary,
    assetsDirectory,
    assetsSource
  );
  const output = await fs.realpath(outDir);
  const excluded = new Set(
    await Promise.all(ignorePaths.map((file) => fs.realpath(file)))
  );
  const inOutput = (file: string) =>
    within(output, file) ||
    (options.workspaceOutput && within(options.workspaceOutput, file));
  // PCG, Builder and Nuxt already selected the files for their public directories.
  const excludeName = (name: string) =>
    sourceKind === 'project' && privateName(name);
  const excludedPath = (file: string) =>
    inOutput(file) ||
    excluded.has(file) ||
    path.relative(root, file).split(path.sep).some(excludeName);
  if (excludedPath(start)) throw invalidAssetPath();
  let source: string;
  try {
    source = await fs.realpath(start);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') throw invalidAssetPath();
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    if (assetsSource === 'default') return;
    throw failure(
      'ARTIFACTS_NOT_FOUND',
      `Assets directory not found: ${assetsDirectory}.`
    );
  }
  if (!within(root, source) || excludedPath(source)) throw invalidAssetPath();
  if (!(await fs.stat(source)).isDirectory()) {
    throw failure(
      'ARTIFACTS_NOT_FOUND',
      `Expected an assets directory: ${assetsDirectory}.`
    );
  }

  options.log?.('Copying assets directory: ' + assetsDirectory);

  // The cloud builder excludes previous FC output only on its static fallback.
  if (options.excludeFallbackFc) {
    for (const base of new Set([project, source])) {
      const [code, conf, config] = await Promise.all(
        ['code.zip', 'conf.jsonc', 'esa.jsonc'].map(async (name) => {
          try {
            return await fs.realpath(path.join(base, 'fc', name));
          } catch (error) {
            if (
              ['ENOENT', 'ENOTDIR'].includes(
                (error as NodeJS.ErrnoException).code ?? ''
              )
            )
              return;
            throw error;
          }
        })
      );
      if (code && (conf || config)) {
        excluded.add(code);
        if (conf) excluded.add(conf);
        if (config) excluded.add(config);
      }
    }
  }

  // Use the ancestry of the current branch, not a global set. Two links to
  // the same public folder are two distinct URL paths and count separately.
  const parents = new Set<string>();
  async function walk(folder: string, prefix: string) {
    if (parents.has(folder))
      throw failure(
        'INVALID_ASSET_PATH',
        'Circular symbolic link in assets directory.'
      );
    parents.add(folder);
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (excludeName(entry.name)) continue;
      if (entry.name.includes('\\')) throw invalidAssetPath();
      const name = prefix + '/' + entry.name;
      let file = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          file = await fs.realpath(file);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') continue;
          if (code === 'ELOOP') throw invalidAssetPath();
          throw error;
        }
        if (inOutput(file) || excluded.has(file)) continue;
        if (!within(root, file)) throw invalidAssetPath();
      }
      if (excludedPath(file)) continue;
      const stat = await fs.stat(file);
      if (options.inputs?.includes(file, stat)) continue;
      if (stat.isDirectory()) {
        zip.addFile(name + '/', Buffer.alloc(0), '', stat.mode & 0o777);
        await walk(file, name);
      } else if (stat.isFile() && !files.has(name)) {
        files.set(name, { file, mode: stat.mode & 0o777, size: stat.size });
      }
    }
    parents.delete(folder);
  }
  await walk(source, 'assets');
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + 'B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(2) + 'KB';
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(2) + 'MB';
  return (bytes / 1024 ** 3).toFixed(2) + 'GB';
}

// The cloud builder measures the merged assets tree, ignoring these names
// for quota and reporting even when the files came from a generated directory.
const quotaIgnored = new Set(['.git', 'node_modules', 'esa.jsonc']);
function checkAssetQuota(
  files: AssetFiles,
  { limits, artifactStats }: ArchiveOptions
) {
  let fileCount = 0;
  let sizeBytes = 0;
  let maxFileSize = 0;
  let maxFileName = '';
  for (const [name, { size }] of files) {
    if (name.split('/').some((part) => quotaIgnored.has(part))) continue;
    fileCount++;
    sizeBytes += size;
    if (size > maxFileSize) {
      maxFileSize = size;
      maxFileName = name.slice('assets/'.length);
    }
  }
  if (artifactStats)
    artifactStats.assets = { sizeBytes, filesTotal: fileCount, maxFileSize };
  if (limits?.maxAssetFiles !== undefined && fileCount > limits.maxAssetFiles)
    throw failure(
      'QUOTA_EXCEEDED',
      `Total file count exceeds limit: ${fileCount} > ${limits.maxAssetFiles}`
    );
  if (
    limits?.maxSingleAssetBytes !== undefined &&
    maxFileSize > limits.maxSingleAssetBytes
  )
    throw failure(
      'QUOTA_EXCEEDED',
      `Max file size exceeds limit: ${formatBytes(maxFileSize)} > ${formatBytes(limits.maxSingleAssetBytes)}, file name: ${maxFileName}`
    );
  return { fileCount, sizeBytes, maxFileSize };
}

/** The caller owns a fresh staging path and publishes the ZIP after success. */
export async function createArchive(options: ArchiveOptions) {
  const { routine = [], zipPath, limits } = options;
  const zip = new AdmZip();
  zip.addFile('routine/', Buffer.alloc(0));
  zip.addFile('assets/', Buffer.alloc(0));
  if (options.artifactStats) {
    const sizes = routine.map((file) => file.contents.byteLength);
    options.artifactStats.routine = {
      sizeBytes: sizes.reduce((total, size) => total + size, 0),
      filesTotal: sizes.length,
      maxFileSize: Math.max(0, ...sizes)
    };
  }
  const files: AssetFiles = new Map();
  await collectAssets(options, zip, files, 'project');
  if (options.generatedAssetsDir) {
    if (options.pcgPacked)
      options.log?.('Copying pcg assets/ to artifactsAssetsDir.');
    // Keep explicit project files on a collision with generated public assets.
    await collectAssets(
      {
        ...options,
        projectRoot: options.generatedAssetsDir,
        assetBoundary: undefined,
        workspaceOutput: undefined,
        assetsDirectory: '.',
        assetsSource: 'default',
        excludeFallbackFc: false,
        ignorePaths: []
      },
      zip,
      files,
      'generated'
    );
  }
  // Check all names and sizes before allocating buffers for oversized assets.
  let stats = checkAssetQuota(files, options);
  let resized = false;
  for (const [name, asset] of files) {
    const content = await fs.readFile(asset.file);
    if (content.length !== asset.size) {
      asset.size = content.length;
      resized = true;
    }
    zip.addFile(name, content, '', asset.mode);
  }
  if (resized) stats = checkAssetQuota(files, options);
  if (options.fc) {
    const { directory, generated } = options.fc;
    if (!(await fs.lstat(directory)).isDirectory())
      throw failure('INVALID_ASSET_PATH', 'Invalid EFC artifact directory.');
    const fcFiles = await checkFcFiles(directory, generated);
    zip.addFile('fc/', Buffer.alloc(0));
    for (const file of fcFiles) {
      const content = await fs.readFile(path.join(directory, file));
      zip.addFile('fc/' + file, content);
      if (file === 'code.zip' && options.artifactStats)
        options.artifactStats.fc_zip = { sizeBytes: content.length };
    }
  }
  for (const { name, contents } of routine)
    zip.addFile('routine/' + name, Buffer.from(contents));
  if (!routine.length && !files.size && !options.fc?.generated) {
    throw failure(
      'ARTIFACTS_NOT_FOUND',
      'Both assets and function js file are not found.'
    );
  }
  const bytes = zip.toBuffer();
  if (limits?.maxZipBytes !== undefined && bytes.length > limits.maxZipBytes) {
    throw failure(
      'QUOTA_EXCEEDED',
      `Max zip size exceeds limit: ${bytes.length} > ${limits.maxZipBytes}`
    );
  }
  await fs.writeFile(zipPath, bytes, { flag: 'wx', mode: 0o600 });
  return { ...stats, bytes: bytes.length };
}
