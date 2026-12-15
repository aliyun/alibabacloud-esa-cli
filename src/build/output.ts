import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';

import { BuildInputFiles } from './inputFiles.js';

export async function describeArtifact(filename: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return {
    path: 'index.zip',
    bytes: statSync(filename).size,
    sha256: hash.digest('hex')
  };
}

function regularFile(filename: string) {
  const stat = lstatSync(filename, { throwIfNoEntry: false });
  if (stat && !stat.isFile())
    throw new Error(`Expected a regular file: ${filename}`);
  return stat;
}

// Only invalidate a previous build's own files. The caller may point --out-dir
// at an existing directory containing unrelated files.
async function clearPrevious(
  resultPath: string,
  zipPath: string,
  inputs: BuildInputFiles
) {
  const result = regularFile(resultPath);
  const zip = regularFile(zipPath);
  if (!result && !zip) return;
  const conflict = new Error(
    'The output directory contains unrelated result.json or index.zip files. Choose another --out-dir.'
  );
  if (!result) throw conflict;
  let previous;
  try {
    previous = JSON.parse(readFileSync(resultPath, 'utf8'));
  } catch {
    throw conflict;
  }
  if (
    previous?.schemaVersion !== 1 ||
    typeof previous.buildId !== 'string' ||
    !['success', 'failed'].includes(previous.status) ||
    !Array.isArray(previous.stages)
  )
    throw conflict;
  const cache = path.join(path.dirname(resultPath), 'isr-cache');
  const removeCache =
    previous.status === 'success' &&
    previous.isrCacheDir === 'isr-cache' &&
    lstatSync(cache, { throwIfNoEntry: false });
  if (removeCache && (!removeCache.isDirectory() || inputs.under(cache)))
    throw conflict;
  if (zip) {
    if (
      previous.status !== 'success' ||
      previous.artifact?.path !== 'index.zip' ||
      previous.artifact.sha256 !== (await describeArtifact(zipPath)).sha256
    )
      throw conflict;
    rmSync(zipPath);
  }
  if (removeCache) rmSync(cache, { recursive: true });
  rmSync(resultPath);
}

export async function prepareOutput(
  root: string,
  outDir?: string,
  inputs = new BuildInputFiles()
) {
  const dir =
    outDir === undefined
      ? path.join(root, '.esa', 'build')
      : path.resolve(outDir);
  if (outDir === '') throw new Error('Expected a directory for --out-dir.');
  if (
    outDir === undefined &&
    lstatSync(path.join(root, '.esa'), {
      throwIfNoEntry: false
    })?.isSymbolicLink()
  ) {
    throw new Error(
      'Use --out-dir to choose an output directory outside the .esa symlink.'
    );
  }
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('The build output directory cannot be a symbolic link.');
  }
  mkdirSync(dir, { recursive: true });
  const target = realpathSync(dir);
  const relative = path.relative(target, root);
  if (
    !relative ||
    (!path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith('..' + path.sep))
  ) {
    throw new Error(
      'The output directory cannot be the project root or its parent.'
    );
  }
  const resultPath = path.join(target, 'result.json');
  const zipPath = path.join(target, 'index.zip');
  const lock = path.join(target, '.esa-build.lock');
  const temp = path.join(target, `.${randomUUID()}`);
  const cache = path.join(target, 'isr-cache');
  for (const file of [resultPath, zipPath, lock]) inputs.protect(file);
  let stagedCache = false;
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(
      'Another build owns this output directory. Check .esa-build.lock or choose another --out-dir.'
    );
  }
  const identity = statSync(target);
  function checkDir() {
    const now = lstatSync(target);
    if (
      now.dev !== identity.dev ||
      now.ino !== identity.ino ||
      !now.isDirectory()
    ) {
      throw new Error(
        'The output directory changed during the build. Choose a separate --out-dir.'
      );
    }
  }
  try {
    await clearPrevious(resultPath, zipPath, inputs);
  } catch (error) {
    rmSync(lock, { force: true });
    throw error;
  }
  // Interactive prompt cancellation can exit the CLI without unwinding finally.
  function cleanup() {
    process.off('exit', cleanup);
    const now = lstatSync(target, { throwIfNoEntry: false });
    if (
      !now?.isDirectory() ||
      now.dev !== identity.dev ||
      now.ino !== identity.ino
    )
      return;
    for (const file of [temp, temp + '.zip', lock])
      rmSync(file, { force: true });
    rmSync(temp + '.cache', { recursive: true, force: true });
  }
  process.once('exit', cleanup);
  return {
    dir: target,
    tempZip: temp + '.zip',
    checkDir,
    stageCache(source: string) {
      checkDir();
      if (lstatSync(cache, { throwIfNoEntry: false }))
        throw new Error(
          'Output already contains an unrelated isr-cache directory.'
        );
      cpSync(source, temp + '.cache', {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter(file) {
          const stat = lstatSync(file);
          if (!stat.isFile() && !stat.isDirectory())
            throw new Error(
              'ISR cache must contain only files and directories.'
            );
          return true;
        }
      });
      stagedCache = true;
      return 'isr-cache';
    },
    finish(result: object, success: boolean) {
      checkDir();
      writeFileSync(temp, JSON.stringify(result, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600
      });
      let movedCache = false;
      let movedZip = false;
      try {
        if (success && stagedCache) {
          renameSync(temp + '.cache', cache);
          movedCache = true;
        }
        if (success) {
          renameSync(temp + '.zip', zipPath);
          movedZip = true;
        }
        renameSync(temp, resultPath);
      } catch (error) {
        if (movedCache) rmSync(cache, { recursive: true, force: true });
        if (movedZip) rmSync(zipPath, { force: true });
        throw error;
      }
    },
    cleanup
  };
}
