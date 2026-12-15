import { promises as fs } from 'node:fs';
import path from 'node:path';

import AdmZip from 'adm-zip';

import type { ArtifactStats } from './artifactStats.js';
import { checkFcFiles } from './backend.js';
import type { BuildInputFiles } from './inputFiles.js';
import type { ConfigSource, PlanInput } from './types.js';

interface ArchiveOptions {
  artifactStats?: ArtifactStats;
  log?: (message: string) => void;
  pcgPacked?: boolean;
  projectRoot: string;
  assetsDirectory: string;
  assetsSource?: ConfigSource;
  outDir: string;
  zipPath: string;
  routine?: Uint8Array;
  fc?: { directory: string; generated: boolean };
  generatedAssetsDir?: string;
  limits?: PlanInput['limits'];
  ignorePaths?: string[];
  inputs?: BuildInputFiles;
}

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function contains(root: string, filename: string) {
  const relative = path.relative(root, filename);
  return (
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  );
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

async function collectAssets(
  options: ArchiveOptions,
  zip: AdmZip,
  stats = { fileCount: 0, maxFileSize: 0, sizeBytes: 0 }
) {
  const {
    projectRoot,
    assetsDirectory,
    assetsSource,
    limits,
    outDir,
    ignorePaths = []
  } = options;
  if (!assetsDirectory) {
    options.log?.('Assets directory not set, skipping');
    return stats;
  }

  // In TestStep a configured "/dist" is relative to the selected project.
  const directory =
    assetsSource === 'cli'
      ? assetsDirectory
      : assetsDirectory.replace(/^\//, '');
  const root = await fs.realpath(projectRoot);
  const output = await fs.realpath(outDir);
  const excluded = new Set(
    await Promise.all(ignorePaths.map((file) => fs.realpath(file)))
  );
  const invalidPath = () =>
    failure(
      'INVALID_ASSET_PATH',
      'The assets path must stay inside the project and outside the build output.'
    );
  const excludedPath = (file: string) =>
    contains(output, file) ||
    excluded.has(file) ||
    path.relative(root, file).split(path.sep).some(privateName);
  const start = path.resolve(root, directory);
  if (
    directory.includes('\0') ||
    (path.win32.isAbsolute(directory) && !path.isAbsolute(directory)) ||
    !contains(root, start)
  )
    throw invalidPath();
  let source: string;
  try {
    source = await fs.realpath(start);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    if (assetsSource === 'default') return stats;
    throw failure(
      'ARTIFACTS_NOT_FOUND',
      `Assets directory not found: ${assetsDirectory}.`
    );
  }
  if (!contains(root, source) || excludedPath(source) || excludedPath(start))
    throw invalidPath();
  if (!(await fs.stat(source)).isDirectory()) {
    throw failure(
      'ARTIFACTS_NOT_FOUND',
      `Expected an assets directory: ${assetsDirectory}.`
    );
  }

  options.log?.('Copying assets directory: ' + assetsDirectory);

  // A prebuilt FC bundle below the assets root must never be public.
  const [code, conf, config] = await Promise.all(
    ['code.zip', 'conf.jsonc', 'esa.jsonc'].map(async (name) => {
      try {
        return await fs.realpath(path.join(source, 'fc', name));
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
      if (privateName(entry.name)) continue;
      if (entry.name.includes('\\')) throw invalidPath();
      const name = prefix + '/' + entry.name;
      let file = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          file = await fs.realpath(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        if (contains(output, file) || excluded.has(file)) continue;
        if (!contains(root, file)) throw invalidPath();
      }
      if (excludedPath(file)) continue;
      const stat = await fs.stat(file);
      if (options.inputs?.includes(file, stat)) continue;
      if (stat.isDirectory()) {
        zip.addFile(name + '/', Buffer.alloc(0), '', stat.mode & 0o777);
        await walk(file, name);
      } else if (stat.isFile()) {
        if (zip.getEntry(name)) continue;
        stats.fileCount++;
        if (
          limits?.maxAssetFiles !== undefined &&
          stats.fileCount > limits.maxAssetFiles
        ) {
          throw failure(
            'QUOTA_EXCEEDED',
            `Total file count exceeds limit: ${stats.fileCount} > ${limits.maxAssetFiles}`
          );
        }
        const checkSize = (bytes: number) => {
          if (
            limits?.maxSingleAssetBytes !== undefined &&
            bytes > limits.maxSingleAssetBytes
          ) {
            throw failure(
              'QUOTA_EXCEEDED',
              `Max file size exceeds limit: ${bytes} > ${limits.maxSingleAssetBytes}, file name: ${name.slice('assets/'.length)}`
            );
          }
        };
        checkSize(stat.size);
        const content = await fs.readFile(file);
        checkSize(content.length);
        stats.maxFileSize = Math.max(stats.maxFileSize, content.length);
        stats.sizeBytes += content.length;
        zip.addFile(name, content, '', stat.mode & 0o777);
      }
    }
    parents.delete(folder);
  }
  await walk(source, 'assets');
  return stats;
}

/** The caller owns a fresh staging path and publishes the ZIP after success. */
export async function createArchive(options: ArchiveOptions) {
  const { routine, zipPath, limits } = options;
  const zip = new AdmZip();
  zip.addFile('routine/', Buffer.alloc(0));
  zip.addFile('assets/', Buffer.alloc(0));
  if (options.artifactStats) {
    const size = routine?.byteLength ?? 0;
    options.artifactStats.routine = {
      sizeBytes: size,
      filesTotal: routine === undefined ? 0 : 1,
      maxFileSize: size
    };
  }
  const stats = await collectAssets(options, zip);
  if (options.generatedAssetsDir) {
    if (options.pcgPacked)
      options.log?.('Copying pcg assets/ to artifactsAssetsDir.');
    // Keep explicit project files on a collision with generated public assets.
    await collectAssets(
      {
        ...options,
        projectRoot: options.generatedAssetsDir,
        assetsDirectory: '.',
        assetsSource: 'default',
        ignorePaths: []
      },
      zip,
      stats
    );
  }
  if (options.artifactStats) {
    options.artifactStats.assets = {
      sizeBytes: stats.sizeBytes,
      filesTotal: stats.fileCount,
      maxFileSize: stats.maxFileSize
    };
  }
  if (options.fc) {
    const { directory, generated } = options.fc;
    if (!(await fs.lstat(directory)).isDirectory())
      throw failure('INVALID_ASSET_PATH', 'Invalid EFC artifact directory.');
    const files = await checkFcFiles(directory, generated);
    zip.addFile('fc/', Buffer.alloc(0));
    for (const file of files) {
      const content = await fs.readFile(path.join(directory, file));
      zip.addFile('fc/' + file, content);
      if (file === 'code.zip' && options.artifactStats)
        options.artifactStats.fc_zip = { sizeBytes: content.length };
    }
  }
  if (routine !== undefined)
    zip.addFile('routine/index.js', Buffer.from(routine));
  else if (!stats.fileCount && !options.fc?.generated) {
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
