import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { expect, it } from 'vitest';

import { CLI_BIN } from './helper';

function running(pid: number) {
  try {
    if (process.platform === 'linux') {
      // Some container init processes leave a terminated orphan unreaped.
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      return stat[stat.lastIndexOf(')') + 2] !== 'Z';
    }
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code || '')) return false;
    throw error;
  }
}

// Windows does not deliver POSIX process signals to a child via ChildProcess.kill.
it.skipIf(process.platform === 'win32').each(['SIGTERM', 'SIGINT'] as const)(
  'esa build preserves %s and stops the shell and its surviving child',
  async (signal) => {
    const job = mkdtempSync(path.join(tmpdir(), 'esa-cancel-contract-'));
    const project = path.join(job, 'project');
    const pidFile = path.join(job, 'build.pid');
    mkdirSync(project);
    mkdirSync(path.join(job, '.esa-logs'));
    writeFileSync(path.join(project, 'package.json'), '{"private":true}');
    writeFileSync(
      path.join(project, 'run.cjs'),
      `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      process.on('SIGINT', () => {});
      fs.writeFileSync(process.env.ESA_TEST_PID_FILE, String(process.pid));
      setInterval(() => {}, 1000);`
    );
    const request = path.join(job, 'input.json');
    writeFileSync(
      request,
      JSON.stringify({
        schemaVersion: 1,
        buildId: 'cancel',
        projectDir: '.',
        sourceOrigin: 'git',
        contentKind: 'source',
        console: {
          framework: 'Others',
          installCommand: '',
          buildCommand: 'node run.cjs; exit $?',
          assetsDirectory: 'public'
        }
      })
    );
    const output = path.join(job, 'output');
    const logs: Buffer[] = [];
    const child = spawn(
      process.execPath,
      [
        '--require',
        path.resolve('tests/fixtures/offline-http.cjs'),
        CLI_BIN,
        'build',
        '--request',
        request,
        '--out-dir',
        output
      ],
      {
        cwd: project,
        env: {
          ...process.env,
          HOME: job,
          USERPROFILE: job,
          ESA_TEST_PID_FILE: pidFile
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    child.stdout.on('data', (chunk) => logs.push(chunk));
    child.stderr.on('data', (chunk) => logs.push(chunk));
    const exit = once(child, 'exit');
    let worker: number | undefined;
    try {
      for (
        let i = 0;
        i < 250 && !existsSync(pidFile) && child.exitCode === null;
        i++
      )
        await delay(40);
      expect(existsSync(pidFile), Buffer.concat(logs).toString()).toBe(true);
      worker = Number(readFileSync(pidFile));
      child.kill(signal);
      const timeout = new AbortController();
      const [status] = await Promise.race([
        exit,
        delay(8000, null, { signal: timeout.signal }).then(() => {
          throw new Error('CLI did not stop after cancellation');
        })
      ]).finally(() => timeout.abort());
      expect(status).not.toBe(0);
      const result = JSON.parse(
        readFileSync(path.join(output, 'result.json'), 'utf8')
      );
      expect(result).toMatchObject({
        status: 'failed',
        buildId: 'cancel',
        error: { stage: 'build', signal }
      });
      expect(existsSync(path.join(output, 'index.zip'))).toBe(false);
      for (let i = 0; i < 25 && running(worker); i++) await delay(40);
      expect(running(worker)).toBe(false);
    } finally {
      if (worker) {
        try {
          process.kill(worker, 'SIGKILL');
        } catch {
          /* already reaped */
        }
      }
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      rmSync(job, { recursive: true, force: true });
    }
  }
);
