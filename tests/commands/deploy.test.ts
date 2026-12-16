import { describe, expect, it, vi, beforeEach } from 'vitest';
import yargs from 'yargs/yargs';

import * as commonUtils from '../../src/commands/common/utils.js';
import deploy, { handleDeploy } from '../../src/commands/deploy/index.js';

vi.mock('../../src/commands/common/utils.js');
vi.mock('@clack/prompts', () => ({
  intro: vi.fn(),
  outro: vi.fn()
}));

async function parse(...args: string[]) {
  return yargs()
    .version(false)
    .strict()
    .exitProcess(false)
    .command({ ...deploy, handler: () => {} })
    .parseAsync(['deploy', ...args]);
}

describe('handleDeploy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(commonUtils.commitAndDeployVersion).mockResolvedValue(true);
    vi.mocked(commonUtils.deployWithVersionPercentages).mockResolvedValue(true);
  });

  it('defaults to production and leaves the build settings to the project', async () => {
    expect(await handleDeploy(await parse())).toBe(true);
    expect(commonUtils.commitAndDeployVersion).toHaveBeenCalledOnce();
    expect(commonUtils.commitAndDeployVersion).toHaveBeenCalledWith({
      name: undefined,
      root: undefined,
      description: '',
      environment: 'production',
      version: undefined,
      showPreview: true,
      cliOptions: {}
    });
    expect(commonUtils.deployWithVersionPercentages).not.toHaveBeenCalled();
  });

  it.each([
    { args: ['custom.js'], expected: { erEntry: 'custom.js' } },
    {
      args: ['-a', 'dist', '-m'],
      expected: { assetsDirectory: 'dist', minify: true }
    },
    {
      args: ['--framework', 'Others', '--backend-entry', 'server.ts'],
      expected: { framework: 'Others', backendEntry: 'server.ts' }
    },
    {
      args: ['--install-command', '', '--build-command', 'node build.mjs'],
      expected: { installCommand: '', buildCommand: 'node build.mjs' }
    },
    {
      args: ['--prebuilt', '--no-minify', '--no-bundle'],
      expected: { prebuilt: true, minify: false, skipFunctionBuild: true }
    }
  ])(
    'forwards only the selected build flags from $args',
    async ({ args, expected }) => {
      await handleDeploy(await parse(...args));
      expect(commonUtils.commitAndDeployVersion).toHaveBeenCalledWith(
        expect.objectContaining({ cliOptions: expected })
      );
    }
  );

  it('resolves the version target and preview from the requested project', async () => {
    await handleDeploy(
      await parse(
        '--root',
        './app',
        '--name',
        'demo',
        '--environment',
        'staging',
        '--description',
        'candidate',
        '--no-preview'
      )
    );
    expect(commonUtils.commitAndDeployVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'demo',
        root: './app',
        environment: 'staging',
        description: 'candidate',
        showPreview: false
      })
    );
  });

  it.each([
    ['-v', 'v1'],
    ['--version', 'v2']
  ])(
    'deploys an existing version using %s, without forwarding project build commands',
    async (flag, version) => {
      await handleDeploy(
        await parse(
          'old.ts',
          flag,
          version,
          '--build-command',
          'must-not-run',
          '--no-preview'
        )
      );
      expect(commonUtils.commitAndDeployVersion).toHaveBeenCalledWith(
        expect.objectContaining({ version, showPreview: false, cliOptions: {} })
      );
      expect(commonUtils.deployWithVersionPercentages).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      args: ['--versions', 'v1:80,v2:20'],
      pairs: ['v1:80,v2:20'],
      env: 'production',
      preview: true
    },
    {
      args: [
        '--versions',
        'v1:80',
        '--versions',
        'v2:20',
        '--environment',
        'staging',
        '--no-preview'
      ],
      pairs: ['v1:80', 'v2:20'],
      env: 'staging',
      preview: false
    }
  ])(
    'deploys weights directly for $pairs',
    async ({ args, pairs, env, preview }) => {
      expect(
        await handleDeploy(
          await parse(
            ...args,
            '-n',
            'demo',
            '--root',
            './app',
            '--build-command',
            'must-not-run'
          )
        )
      ).toBe(true);
      expect(commonUtils.deployWithVersionPercentages).toHaveBeenCalledWith(
        'demo',
        pairs,
        env,
        './app',
        preview
      );
      expect(commonUtils.commitAndDeployVersion).not.toHaveBeenCalled();
    }
  );

  it.each([['--version'], ['--versions']])(
    'rejects a missing %s value before opening a project',
    async (flag) => {
      await expect(parse(flag)).rejects.toThrow();
      expect(commonUtils.commitAndDeployVersion).not.toHaveBeenCalled();
    }
  );

  it('rejects an empty version rather than creating a new version', async () => {
    await expect(handleDeploy(await parse('--version', ''))).rejects.toThrow(
      /version/
    );
    expect(commonUtils.commitAndDeployVersion).not.toHaveBeenCalled();
  });

  it('returns a failed status for a failed deployment', async () => {
    vi.mocked(commonUtils.commitAndDeployVersion).mockResolvedValue(false);
    expect(await handleDeploy(await parse())).toBe(false);
  });

  it('returns a failed status for unsuccessful weighted deployment', async () => {
    vi.mocked(commonUtils.deployWithVersionPercentages).mockResolvedValue(
      false
    );
    expect(await handleDeploy(await parse('--versions', 'v1:100'))).toBe(false);
    expect(commonUtils.commitAndDeployVersion).not.toHaveBeenCalled();
  });
});
