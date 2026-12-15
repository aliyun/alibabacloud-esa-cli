import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { commandEnvironment } from './commands.js';
import {
  fileIntegrity,
  installedToolEntry,
  installToolAt,
  type NpmToolSpec,
  type ToolName
} from './toolInstall.js';

const receipt = 'installed.json';

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

// Each participant owns one uniquely named, empty directory. Renaming it
// publishes the entire state in one filesystem operation, even across processes.
// A dead participant can only lose its own marker, never a successor's lock.
async function contestants(queue: string) {
  const live: { id: string; state: string }[] = [];
  for (const file of await readdir(queue)) {
    const match = /^(\d+)\.([a-f0-9-]+)\.(choosing|using|\d+)$/.exec(file);
    if (!match) continue;
    const [, pid, uuid, state] = match;
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        await rmdir(path.join(queue, file)).catch((e) => {
          if (!missing(e)) throw e;
        });
        continue;
      }
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
    live.push({ id: pid + '.' + uuid, state });
  }
  return live;
}

// Choose a ticket after announcing the choice (Lamport's bakery algorithm).
// The head checks or changes the installation, then becomes a shared reader.
// A waiting update keeps its ticket until all earlier readers finish.
async function joinQueue(queue: string, signal: AbortSignal) {
  await mkdir(queue, { recursive: true, mode: 0o700 });
  const id = process.pid + '.' + randomUUID();
  let marker = path.join(queue, id + '.choosing');
  await mkdir(marker, { mode: 0o700 });
  async function move(state: string) {
    const next = path.join(queue, id + '.' + state);
    await rename(marker, next);
    marker = next;
  }
  const release = () =>
    rmdir(marker).catch((error) => {
      if (!missing(error)) throw error;
    });
  try {
    const members = await contestants(queue);
    const ticket =
      members.reduce((max, p) => Math.max(max, Number(p.state) || 0), 0) + 1;
    await move(String(ticket));
    for (;;) {
      signal.throwIfAborted();
      const waiting = (await contestants(queue)).some(
        (p) =>
          p.id !== id &&
          (p.state === 'choosing' ||
            Number(p.state) < ticket ||
            (Number(p.state) === ticket && p.id < id))
      );
      if (!waiting) break;
      await delay(60, undefined, { signal });
    }
    return {
      use: () => move('using'),
      release,
      async waitForReaders() {
        while ((await contestants(queue)).some((p) => p.state === 'using')) {
          await delay(60, undefined, { signal });
        }
        signal.throwIfAborted();
      }
    };
  } catch (error) {
    await release();
    throw error;
  }
}

async function verifiedEntry(
  directory: string,
  name: ToolName,
  spec: NpmToolSpec,
  runtime: string
) {
  try {
    const info = JSON.parse(
      await readFile(path.join(directory, receipt), 'utf8')
    );
    if (
      info.schemaVersion !== 1 ||
      info.package !== spec.package ||
      info.version !== spec.version ||
      info.registry !== spec.registry ||
      info.integrity !== spec.integrity ||
      info.runtime !== runtime
    )
      return;
    const entry = await installedToolEntry(directory, name, spec);
    if ((await fileIntegrity(entry)) === info.entryIntegrity) return entry;
  } catch {
    // Missing or damaged installations are replaced only after a verified install.
  }
}

async function moveIfPresent(from: string, to: string) {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if (!missing(error)) throw error;
    return false;
  }
}

async function recover(
  root: string,
  name: ToolName,
  directory: string,
  backup: string
) {
  // Only the head of the queue removes incomplete installations. If a process
  // died between the two promotion renames, restore the last good directory.
  const files = await readdir(root);
  if (files.includes(path.basename(backup))) {
    if (files.includes(name)) await rm(backup, { recursive: true });
    else await rename(backup, directory);
  }
  for (const file of files.filter((file) =>
    file.startsWith('.' + name + '.installing-')
  )) {
    await rm(path.join(root, file), { recursive: true, force: true });
  }
}

export async function acquireTool(name: ToolName, spec: NpmToolSpec) {
  const root = path.join(os.homedir(), '.esa', 'tools');
  const directory = path.join(root, name);
  const backup = path.join(root, '.' + name + '.previous');
  const abort = new AbortController();
  let cancelled: NodeJS.Signals | undefined;
  const cancel = (signal: NodeJS.Signals) => {
    cancelled = signal;
    abort.abort();
  };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  let turn: Awaited<ReturnType<typeof joinQueue>> | undefined;
  let staging: string | undefined;
  try {
    turn = await joinQueue(
      path.join(root, '.' + name + '.queue'),
      abort.signal
    );
    await recover(root, name, directory, backup);
    const started = Date.now();
    // npm and the tools run on the Node selected by PATH, which can differ
    // from the CLI host. Include its module ABI for platform-specific dependencies.
    const runtime = execFileSync(
      'node',
      [
        '-p',
        "[process.platform,process.arch,process.versions.modules].join('/')"
      ],
      {
        cwd: root,
        env: commandEnvironment(root),
        encoding: 'utf8'
      }
    ).trim();
    let entry = await verifiedEntry(directory, name, spec, runtime);
    let verificationDurationMs = Date.now() - started;
    let installDurationMs = 0;
    const cacheHit = !!entry;
    if (!entry) {
      staging = await mkdtemp(path.join(root, '.' + name + '.installing-'));
      const installing = Date.now();
      const installed = await installToolAt(staging, name, spec);
      installDurationMs = Date.now() - installing;
      const verifying = Date.now();
      const entryIntegrity = await fileIntegrity(installed);
      const relative = path.relative(await realpath(staging), installed);
      await writeFile(
        path.join(staging, receipt),
        JSON.stringify({
          schemaVersion: 1,
          ...spec,
          runtime,
          entryIntegrity
        }),
        { flag: 'wx', mode: 0o600 }
      );
      verificationDurationMs += Date.now() - verifying;
      await turn.waitForReaders();
      const hadPrevious = await moveIfPresent(directory, backup);
      try {
        await rename(staging, directory);
      } catch (error) {
        if (hadPrevious) await rename(backup, directory);
        throw error;
      }
      staging = undefined;
      if (hadPrevious) await rm(backup, { recursive: true });
      entry = path.join(await realpath(directory), relative);
    }
    await turn.use();
    abort.signal.throwIfAborted();
    return {
      entry,
      cacheHit,
      installDurationMs,
      verificationDurationMs,
      release: turn.release
    };
  } catch (error) {
    try {
      if (staging) await rm(staging, { recursive: true, force: true });
    } finally {
      await turn?.release();
    }
    if (cancelled)
      throw Object.assign(
        new Error('Tool installation cancelled by ' + cancelled),
        {
          code: 'INSTALL_FAILED',
          signal: cancelled
        }
      );
    throw error;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
