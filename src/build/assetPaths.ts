import path from 'node:path';

import type { ConfigSource } from './types.js';

export function within(root: string, file: string) {
  const relative = path.relative(root, file);
  return (
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep)
  );
}

export function invalidAssetPath() {
  return Object.assign(
    new Error(
      'The assets path must stay inside the source tree and outside the build output.'
    ),
    { code: 'INVALID_ASSET_PATH' }
  );
}

// Only an explicit relative assets path can select a shared directory.
// A leading slash in project or console configuration is project-relative.
export function assetLocation(
  project: string,
  boundary: string,
  configured: string,
  source?: ConfigSource
) {
  const directory =
    source === 'cli' ? configured : configured.replace(/^\//, '');
  const shared =
    (source === 'config' || source === 'console' || source === 'cli') &&
    !path.win32.isAbsolute(directory);
  const root = shared ? boundary : project;
  const start = path.resolve(project, directory);
  if (
    directory.includes('\0') ||
    (path.win32.isAbsolute(directory) && !path.isAbsolute(directory)) ||
    !within(root, start)
  )
    throw invalidAssetPath();
  return { root, start };
}
