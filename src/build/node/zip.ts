import { promises as fs } from 'node:fs';
import path from 'node:path';

import AdmZip from 'adm-zip';

import { measureDirectory, type ArtifactStats } from '../artifactStats.js';

// .node modules are native shared libraries. A successful trace on a developer's
// machine says nothing about the architecture of the binary being shipped.
function checkNodeAddon(file: string, data: Buffer, warnings: string[]) {
  if (
    data.length < 64 ||
    data.readUInt32BE(0) !== 0x7f454c46 || // ELF
    data[4] !== 2 ||
    data[5] !== 1 || // 64-bit, little-endian
    (data[7] !== 0 && data[7] !== 3) || // System V or Linux
    data.readUInt16LE(16) !== 3 || // shared object
    data.readUInt16LE(18) !== 62 // x86-64
  ) {
    // Multi-platform dependencies often include optional binaries. The trace
    // alone cannot tell whether this file will be loaded in production.
    warnings.push(
      `Native addon "${file}" cannot run on Linux x64. If required, rebuild dependencies on Linux x64 with the target Node.js version.`
    );
  }
}

/**
 * Mirrors TestStep's "zip -r ." on the staged runtime, including dotfiles and
 * executable bits. Dereference links only when their targets are also staged.
 */
export async function zipRuntime(
  sourceDir: string,
  zipPath: string,
  options: {
    includeSourceMaps?: boolean;
    warnings?: string[];
    artifactStats?: ArtifactStats;
  } = {}
): Promise<void> {
  const root = await fs.realpath(sourceDir);
  await measureDirectory(options.artifactStats, 'fc_source', root);
  const zip = new AdmZip();
  const parents = new Set<string>();
  const skip = options.includeSourceMaps
    ? /^(?:\.DS_Store|Thumbs\.db)$/
    : /^(?:\.DS_Store|Thumbs\.db)$|\.(?:d\.ts|map)$/;

  async function walk(dir: string, prefix: string): Promise<void> {
    if (parents.has(dir))
      throw new Error('Circular symbolic link in runtime output.');
    parents.add(dir);
    for (const file of await fs.readdir(dir, { withFileTypes: true })) {
      if (skip.test(file.name)) continue;
      if (file.name.includes('\\'))
        throw new Error('Invalid runtime file name.');
      const name = prefix + file.name;
      let absolute = path.join(dir, file.name);
      if (file.isSymbolicLink()) {
        absolute = await fs.realpath(absolute);
        const relative = path.relative(root, absolute);
        if (
          relative === '..' ||
          relative.startsWith('..' + path.sep) ||
          path.isAbsolute(relative)
        ) {
          throw new Error(
            'Runtime link points outside the staged output: ' + name
          );
        }
      }
      const stat = await fs.stat(absolute);
      const permissions = stat.mode & 0o777;
      if (stat.isDirectory()) {
        zip.addFile(name + '/', Buffer.alloc(0), '', permissions);
        await walk(absolute, name + '/');
      } else if (stat.isFile()) {
        const data = await fs.readFile(absolute);
        if (options.warnings && name.endsWith('.node'))
          checkNodeAddon(name, data, options.warnings);
        zip.addFile(name, data, '', permissions);
      }
    }
    parents.delete(dir);
  }

  await walk(root, '');
  if (!zip.getEntries().some((file) => !file.isDirectory))
    throw new Error('No runtime files to package.');
  const bytes = zip.toBuffer();
  await fs.writeFile(zipPath, bytes, { flag: 'wx', mode: 0o600 });
  if (options.artifactStats)
    options.artifactStats.fc_zip = { sizeBytes: bytes.length };
}
