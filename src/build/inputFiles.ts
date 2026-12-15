import { realpathSync, statSync, type Stats } from 'node:fs';
import path from 'node:path';

/** Keep job inputs private even if a project exposes another link to the same file. */
export class BuildInputFiles {
  private paths = new Set<string>();
  private identities = new Set<string>();

  constructor(...filenames: (string | undefined)[]) {
    for (const filename of filenames) {
      if (filename === undefined) continue;
      this.paths.add(path.resolve(filename));
      const stat = statSync(filename, { throwIfNoEntry: false });
      if (stat) {
        this.paths.add(realpathSync(filename));
        this.identities.add(stat.dev + ':' + stat.ino);
      }
    }
  }

  includes(file: string, stat?: Stats) {
    return (
      this.paths.has(file) ||
      !!(stat && this.identities.has(stat.dev + ':' + stat.ino))
    );
  }

  under(directory: string) {
    return [...this.paths].some((file) =>
      file.startsWith(directory + path.sep)
    );
  }

  protect(file: string) {
    if (this.includes(file, statSync(file, { throwIfNoEntry: false })))
      throw new Error(
        'Choose an --out-dir that does not overwrite a build input file.'
      );
  }
}
