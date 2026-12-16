import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import spawn from 'cross-spawn';
import semver from 'semver';

import type { BuildPlan, PlanInput } from './types.js';

// Keep project build variables, including registry settings. Publishing and
// cloud control-plane credentials are not inputs to project commands.
export function commandEnvironment(cwd: string, localTools = false) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(?:(?:ESA|ALIBABA_CLOUD|OSS)_(?:ACCESS_KEY_ID|ACCESS_KEY_SECRET|SECURITY_TOKEN)|AccessToken|InstallationToken|RWASign|ArtifactURL|EnvironmentVariables)$/i.test(
        key
      )
    ) {
      delete env[key];
    }
  }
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
export function checkProjectNode(input: PlanInput, plan: BuildPlan) {
  const range = plan.nodeVersionRequirement || input.environment?.nodeVersion;
  const actual = execFileSync('node', ['--version'], {
    cwd: input.projectRoot,
    env: commandEnvironment(input.projectRoot),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  }).trim();
  if (range && semver.validRange(range) && !semver.satisfies(actual, range)) {
    throw Object.assign(
      new Error(
        `Project requires Node.js ${range}, but PATH selects ${actual}. Select a compatible Node.js version before building.`
      ),
      { code: 'NODE_VERSION_MISMATCH' }
    );
  }
  return actual;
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
export function pnpmLayout(
  plan: BuildPlan,
  cwd: string,
  env: NodeJS.ProcessEnv
) {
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
  const args = ['config', 'get', 'node-linker'];
  if (match[1]) args.unshift('pnpm');
  try {
    const result = spawn.sync(match[1] || 'pnpm', args, {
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

function launch(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  phase: 'install' | 'build' | 'tool',
  nonInteractive: boolean
) {
  const code = phase === 'install' ? 'INSTALL_FAILED' : 'BUILD_FAILED';
  // Only the command selected by the plan goes to the shell. Never concatenate
  // a project path, request field or inferred file name into a command.
  return new Promise<void>((resolve, reject) => {
    const group =
      process.platform !== 'win32' && (nonInteractive || !process.stdin.isTTY);
    const child = spawn(command, args, {
      cwd,
      detached: group,
      shell: phase !== 'tool',
      env,
      stdio: [nonInteractive ? 'ignore' : 'inherit', 'inherit', 'inherit']
    });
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
