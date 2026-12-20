import { execFileSync } from 'node:child_process';
import { Socket } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import spawn from 'cross-spawn';

import type { BuildPlan, PlanInput } from './types.js';

export function commandEnvironment(cwd: string, localTools = false) {
  const env = { ...process.env };
  if (localTools) {
    const bins = [];
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      bins.push(path.join(dir, 'node_modules', '.bin'));
      if (path.dirname(dir) === dir) break;
    }
    const key =
      Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    env[key] = [...bins, env[key] ?? ''].join(path.delimiter);
  }
  return env;
}

// The CLI host and the Node selected by the caller's PATH can differ.
export function projectNodeVersion(input: PlanInput) {
  try {
    return execFileSync('node', ['--version'], {
      cwd: input.projectRoot,
      env: commandEnvironment(input.projectRoot),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    // The version is diagnostic. Let the requested command determine success.
    return undefined;
  }
}

export function runProjectCommand(
  input: PlanInput,
  plan: BuildPlan,
  phase: 'install' | 'build',
  dependencyEnv?: NodeJS.ProcessEnv
) {
  const { command, source } = plan[phase];
  const cwd = input.projectRoot;
  return launch(
    command,
    [],
    cwd,
    {
      ...commandEnvironment(cwd, phase === 'build' && source === 'default'),
      ...dependencyEnv
    },
    phase,
    !!input.requestMode
  );
}

export function runTool(
  program: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
) {
  return launch(program, args, cwd, env, 'tool', true);
}

// Match TestStep's backend-only fallback. Never override an explicit linker
// setting, a workspace install or a command targeting a different directory.
export function pnpmLauncher(plan: BuildPlan) {
  const command = plan.install.command.trimStart();
  const match =
    /^(?:(corepack)[ \t]+)?pnpm[ \t]+(?:install|i)(?=[\s;&|]|$)/.exec(command);
  if (
    !match ||
    /node[-_]?linker/i.test(command) ||
    /(?:^|\s)(?:-C\S*|(?:--dir|--workspace-root|-w|--global|-g)(?=[=\s]|$))/.test(
      command
    )
  )
    return;
  return match[1] || 'pnpm';
}

export function pnpmLayout(
  plan: BuildPlan,
  cwd: string,
  env: NodeJS.ProcessEnv
) {
  const launcher = pnpmLauncher(plan);
  if (!launcher) return;
  const args = ['config', 'get', 'node-linker'];
  if (launcher === 'corepack') args.unshift('pnpm');
  try {
    const result = spawn.sync(launcher, args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 10000
    });
    const value = result.stdout?.trim();
    if (result.status === 0 && (!value || value === 'undefined'))
      return {
        npm_config_node_linker: 'hoisted',
        pnpm_config_node_linker: 'hoisted'
      };
  } catch {
    // Use the project's unmodified install environment if the probe fails.
  }
}

// The worker owns EFC authorization and SLS. A dedicated pipe keeps the
// protocol separate from user-controlled output and never persists logs.
let channel: Socket | undefined;
function cloudChannel() {
  if (!channel) {
    channel = new Socket({ fd: 3, readable: true, writable: true });
    channel.on('error', () => channel?.destroy());
    channel.unref();
  }
  return channel;
}

export async function requestEfc() {
  const pipe = cloudChannel();
  if (pipe.destroyed || !pipe.writable)
    throw new Error('EFC check unavailable.');
  pipe.ref();
  try {
    return await new Promise<boolean>((resolve, reject) => {
      function cleanup() {
        pipe.off('close', unavailable);
        pipe.off('end', unavailable);
        pipe.off('data', answer);
      }
      function unavailable() {
        cleanup();
        reject(new Error('Cloud worker closed the EFC check channel.'));
      }
      function answer(data: Buffer) {
        cleanup();
        resolve(data[0] === 49);
      }
      pipe.once('close', unavailable);
      pipe.once('end', unavailable);
      pipe.once('data', answer);
      pipe.write('{"type":"efc_check"}\n');
    });
  } finally {
    pipe.unref();
  }
}

function commandReporter() {
  if (
    !process.argv.includes('--request') ||
    !process.env.ESA_BUILD_REPORTING?.split(',').includes('command_output')
  )
    return;
  const pipe = cloudChannel();
  const send = (event: object) => {
    if (pipe.writable) pipe.write(JSON.stringify(event) + '\n');
  };
  send({ type: 'start' });
  let pending = '';
  return {
    append(data: Buffer) {
      const lines = (pending + data.toString()).split('\n');
      pending = lines.pop()!;
      for (const message of lines) send({ type: 'line', message });
    },
    end(success: boolean) {
      // Match the worker's split('\n'), including its final empty line.
      send({ type: 'line', message: pending });
      send({ type: 'end', success });
    }
  };
}

function launch(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  phase: 'install' | 'build' | 'tool',
  separateGroup: boolean
) {
  const code = phase === 'install' ? 'INSTALL_FAILED' : 'BUILD_FAILED';
  // Only the command selected by the plan goes to the shell. Never concatenate
  // a project path, request field or inferred file name into a command.
  return new Promise<void>((resolve, reject) => {
    const group =
      process.platform !== 'win32' && (separateGroup || !process.stdin.isTTY);
    const report = commandReporter();
    const child = spawn(command, args, {
      cwd,
      detached: group,
      shell: phase !== 'tool',
      env,
      stdio: report ? ['inherit', 'pipe', 'pipe'] : 'inherit'
    });
    if (report) {
      for (const key of ['stdout', 'stderr'] as const) {
        const input = child[key];
        if (!input) continue;
        input.pipe(process[key], { end: false });
        input.on('data', report.append);
      }
    }
    // The shell can exit before its children. Keep the group under our
    // control until it exits or the cancellation grace period expires.
    let cancelled: NodeJS.Signals | undefined;
    let stopping: Promise<void> | undefined;
    async function stop(signal: NodeJS.Signals) {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        const killed = spawn.sync(
          'taskkill',
          ['/pid', String(child.pid), '/T', '/F'],
          {
            windowsHide: true,
            stdio: 'ignore'
          }
        );
        if (killed.status !== 0) child.kill(signal);
        return;
      }
      const target = group ? -child.pid : child.pid;
      const kill = (value: NodeJS.Signals | 0) => {
        if (!group && (child.exitCode !== null || child.signalCode !== null))
          return false;
        try {
          process.kill(target, value);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          return false;
        }
      };
      if (!kill(signal)) return;
      const deadline = Date.now() + 2000;
      while (kill(0)) {
        if (Date.now() >= deadline) {
          kill('SIGKILL');
          return;
        }
        await delay(50);
      }
    }
    const cancel = (signal: NodeJS.Signals) => {
      if (cancelled) return;
      cancelled = signal;
      stopping = stop(signal).catch(reject);
    };
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    child.once('error', () =>
      reject(
        Object.assign(new Error(`Unable to start the ${phase} command.`), {
          code
        })
      )
    );
    child.once('close', async (exitCode, signal) => {
      report?.end(exitCode === 0 && !cancelled);
      await stopping;
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
      if (exitCode === 0 && !cancelled) return resolve();
      signal = cancelled ?? signal;
      const reason = signal ? `signal ${signal}` : `exit code ${exitCode}`;
      reject(
        Object.assign(new Error(`Project ${phase} failed (${reason}).`), {
          code,
          exitCode,
          signal
        })
      );
    });
  });
}
