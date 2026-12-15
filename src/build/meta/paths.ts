import fs from 'node:fs/promises';
import path from 'node:path';

export function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  return (
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  );
}

// Some output folders (e.g. the server folder of a static site) may not
// exist. Resolve the closest existing ancestor before checking the boundary.
export async function outputPath(root: string, value: string) {
  if (typeof value !== 'string' || !value || value.includes('{{')) {
    throw new Error('Missing or unresolved framework output directory.');
  }
  const requested = path.resolve(root, value);
  const physicalRoot = await fs.realpath(root);
  let ancestor = requested;
  for (;;) {
    try {
      const real = await fs.realpath(ancestor);
      const physical = path.resolve(real, path.relative(ancestor, requested));
      if (
        !(inside(root, requested) || inside(physicalRoot, requested)) ||
        !inside(physicalRoot, physical)
      ) {
        throw new Error(
          'Framework output directory must be inside the project root.'
        );
      }
      return physical;
    } catch (cause) {
      if (
        (cause as NodeJS.ErrnoException).code !== 'ENOENT' ||
        ancestor === path.dirname(ancestor)
      )
        throw cause;
      ancestor = path.dirname(ancestor);
    }
  }
}

export async function info(file: string) {
  return fs.stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return undefined;
  });
}
