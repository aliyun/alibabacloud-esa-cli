import path from 'node:path';

import { vi, expect, describe, it, beforeEach, afterEach } from 'vitest';
import yargs from 'yargs/yargs';

import commit, { handleCommit } from '../../src/commands/commit/index.js';
import * as commonUtils from '../../src/commands/common/utils.js';
import * as promptModule from '../../src/utils/prompt.js';
import type { CreateRoutineWithAssetsCodeVersionRes } from '../../src/libs/interface.js';

vi.mock('../../src/commands/common/utils.js');
vi.mock('../../src/utils/prompt.js');
vi.mock('@clack/prompts', () => ({
  intro: vi.fn(),
  outro: vi.fn()
}));
vi.mock('../../src/libs/logger.js', () => ({
  default: {
    log: vi.fn(),
    error: vi.fn(),
    startSubStep: vi.fn(),
    endSubStep: vi.fn()
  }
}));

const projectInfo = {
  projectRoot: process.cwd(),
  projectConfig: { name: 'test-project', entry: 'index.js', minify: true },
  projectName: 'test-project'
};
const baseArgv = { _: [], $0: '' };
function parse(...args: string[]) {
  return yargs()
    .strict()
    .exitProcess(false)
    .command({ ...commit, handler: () => {} })
    .parseAsync(['commit', ...args]);
}

describe('handleCommit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(commonUtils.validateAndInitializeProject).mockResolvedValue(
      projectInfo
    );
    vi.mocked(commonUtils.generateCodeVersion).mockResolvedValue({
      isSuccess: true,
      res: {
        data: { CodeVersion: 'v1' }
      } as CreateRoutineWithAssetsCodeVersionRes
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stops before building if project validation fails', async () => {
    vi.mocked(commonUtils.validateAndInitializeProject).mockResolvedValue(null);
    expect(await handleCommit(baseArgv)).toBe(false);
    expect(commonUtils.generateCodeVersion).not.toHaveBeenCalled();
  });

  it.each([
    { args: [], entry: 'index.js' },
    { args: ['../shared/edge.js'], entry: '../shared/edge.js' }
  ])(
    'resolves $entry from the commit directory when the config is above it',
    async ({ args, entry }) => {
      const parent = {
        ...projectInfo,
        projectRoot: path.dirname(process.cwd())
      };
      vi.mocked(commonUtils.validateAndInitializeProject).mockResolvedValue(
        parent
      );
      await handleCommit(await parse(...args, '-d', 'test'));
      expect(commonUtils.generateCodeVersion).toHaveBeenCalledWith(
        parent,
        'test',
        { erEntry: path.resolve(entry) },
        'production'
      );
    }
  );

  it('passes the validated snapshot once with no implicit build flags', async () => {
    expect(await handleCommit(await parse('--description', 'Release'))).toBe(
      true
    );
    expect(commonUtils.validateAndInitializeProject).toHaveBeenCalledWith(
      undefined,
      undefined
    );
    expect(commonUtils.generateCodeVersion).toHaveBeenCalledOnce();
    const [config, ...args] = vi.mocked(commonUtils.generateCodeVersion).mock
      .calls[0];
    expect(config).toBe(projectInfo);
    expect(args).toEqual(['Release', {}, 'production']);
    expect(promptModule.default).not.toHaveBeenCalled();
  });

  it('accepts an explicitly empty description', async () => {
    await handleCommit(await parse('-d', ''));
    expect(promptModule.default).not.toHaveBeenCalled();
    expect(commonUtils.generateCodeVersion).toHaveBeenCalledWith(
      projectInfo,
      '',
      {},
      'production'
    );
  });

  it('requests an optional description at an interactive terminal', async () => {
    vi.spyOn(process, 'stdin', 'get').mockReturnValue({
      isTTY: true
    } as typeof process.stdin);
    vi.spyOn(process, 'stdout', 'get').mockReturnValue({
      isTTY: true
    } as typeof process.stdout);
    vi.mocked(promptModule.default).mockResolvedValue('Interactive');
    await handleCommit(baseArgv);
    expect(promptModule.default).toHaveBeenCalledOnce();
    expect(commonUtils.generateCodeVersion).toHaveBeenCalledWith(
      projectInfo,
      'Interactive',
      {},
      'production'
    );
  });

  it('accepts a noninteractive commit without a description', async () => {
    vi.spyOn(process, 'stdin', 'get').mockReturnValue({
      isTTY: false
    } as typeof process.stdin);
    await handleCommit(baseArgv);
    expect(promptModule.default).not.toHaveBeenCalled();
    expect(commonUtils.generateCodeVersion).toHaveBeenCalledWith(
      projectInfo,
      '',
      {},
      'production'
    );
  });

  it.each([
    { args: ['src/worker.ts'], expected: { erEntry: 'src/worker.ts' } },
    {
      args: ['-a', 'dist', '-m'],
      expected: { assetsDirectory: 'dist', minify: true }
    },
    {
      args: ['--prebuilt', '--no-bundle', '--no-minify'],
      expected: { prebuilt: true, skipFunctionBuild: true, minify: false }
    },
    {
      args: ['--install-command', '', '--build-command', ''],
      expected: { installCommand: '', buildCommand: '' }
    },
    {
      args: ['--framework', 'Others', '--backend-entry', 'app.ts', '--bundle'],
      expected: {
        framework: 'Others',
        backendEntry: 'app.ts',
        skipFunctionBuild: false
      }
    }
  ])(
    'forwards explicit build options from $args',
    async ({ args, expected }) => {
      await handleCommit(await parse(...args, '--description', 'test'));
      expect(commonUtils.generateCodeVersion).toHaveBeenCalledWith(
        projectInfo,
        'test',
        expected,
        'production'
      );
    }
  );

  it('validates the requested root and project and binds the new version to staging', async () => {
    await handleCommit(
      await parse(
        '--root',
        'nested/app',
        '-n',
        'override',
        '-e',
        'staging',
        '-d',
        'test'
      )
    );
    expect(commonUtils.validateAndInitializeProject).toHaveBeenCalledWith(
      'override',
      'nested/app'
    );
    expect(commonUtils.generateCodeVersion).toHaveBeenCalledWith(
      projectInfo,
      'test',
      {},
      'staging'
    );
  });

  it.each([
    null,
    { isSuccess: false, res: null },
    { isSuccess: true, res: null }
  ])(
    'rejects an unsuccessful or incomplete version response',
    async (response) => {
      vi.mocked(commonUtils.generateCodeVersion).mockResolvedValue(response);
      expect(await handleCommit({ ...baseArgv, description: 'test' })).toBe(
        false
      );
    }
  );

  it('rejects repeated build commands before opening a project', async () => {
    await expect(
      handleCommit(
        await parse('--build-command', 'first', '--build-command', 'second')
      )
    ).rejects.toThrow(/only once/);
    expect(commonUtils.validateAndInitializeProject).not.toHaveBeenCalled();
  });
});
