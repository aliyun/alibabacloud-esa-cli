import { lstat, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

export interface DirectorySize {
  sizeBytes: number;
  filesTotal: number;
  maxFileSize: number;
}

export interface ArtifactStats {
  assets?: DirectorySize;
  routine?: DirectorySize;
  fc_source?: DirectorySize;
  fc_zip?: { sizeBytes: number };
  isr_cache?: DirectorySize;
}

/** Match the Step's directory measurements before packaging filters or link expansion. */
export async function measureDirectory(
  stats: ArtifactStats | undefined,
  kind: 'fc_source' | 'isr_cache',
  dir: string
) {
  if (!stats) return;
  const totals = { sizeBytes: 0, filesTotal: 0, maxFileSize: 0 };
  async function walk(folder: string) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) {
        const { size } = await stat(file);
        totals.sizeBytes += size;
        totals.filesTotal++;
        totals.maxFileSize = Math.max(totals.maxFileSize, size);
      }
    }
  }
  try {
    if (!(await lstat(dir)).isDirectory()) return;
    await walk(dir);
    stats[kind] = totals;
  } catch {
    // A missing or unreadable directory has no measurement. It is not an empty directory.
  }
}
