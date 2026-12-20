import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  commitAndDeployVersion,
  commitRoutineWithAssets,
  deployCodeVersion,
  deployCodeVersions,
  deployWithVersionPercentages,
  displayDeploySuccess,
  generateCodeVersion,
  validateAndInitializeProject,
  waitForCodeVersionReady
} from '../../../src/commands/common/utils.js';
import { checkIsLoginSuccess } from '../../../src/commands/utils.js';
import { ApiService } from '../../../src/libs/apiService.js';
import logger from '../../../src/libs/logger.js';
import { ensureRoutineExists } from '../../../src/utils/checkIsRoutineCreated.js';

import sleep from '../../../src/utils/sleep.js';

vi.mock('../../../src/libs/apiService.js');
vi.mock('../../../src/commands/utils.js', () => ({
  checkIsLoginSuccess: vi.fn()
}));
vi.mock('../../../src/utils/checkIsRoutineCreated.js', () => ({
  ensureRoutineExists: vi.fn()
}));
vi.mock('../../../src/utils/sleep.js', () => ({
  default: vi.fn()
}));
vi.mock('../../../src/libs/logger.js', () => ({
  default: {
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    block: vi.fn(),
    startSubStep: vi.fn(),
    endSubStep: vi.fn(),
    notInProject: vi.fn()
  }
}));

describe('routineUtils', () => {
  const loggedOutput = () =>
    [logger.log, logger.warn, logger.error]
      .flatMap((log) => vi.mocked(log).mock.calls)
      .flat()
      .join('\n');

  const mockApiService = () => ({
    CreateRoutineWithAssetsCodeVersion: vi.fn().mockResolvedValue({
      code: '200',
      data: {
        CodeVersion: 'test-version',
        OssPostConfig: {
          Url: 'test-url',
          OSSAccessKeyId: 'test-key',
          Signature: 'test-signature',
          Key: 'test-key',
          Policy: 'test-policy'
        }
      }
    }),
    uploadToOss: vi.fn().mockResolvedValue(true),
    getRoutineCodeVersionInfo: vi.fn().mockResolvedValue({
      data: { Status: 'available' }
    }),
    listRoutineCodeVersionsMetadata: vi.fn().mockResolvedValue({
      code: '200',
      data: {
        PageNumber: 1,
        PageSize: 100,
        TotalCount: 3,
        CodeVersions: [
          { CodeVersion: 'test-version' },
          { CodeVersion: 'v1' },
          { CodeVersion: 'v2' }
        ]
      }
    }),
    createRoutineCodeDeployment: vi.fn().mockResolvedValue({ data: {} }),
    getRoutine: vi.fn().mockResolvedValue({
      data: { DefaultRelatedRecord: 'routine.example.com' }
    }),
    getRoutineAccessToken: vi.fn().mockResolvedValue({
      data: { Token: 'token' }
    })
  });

  let root: string;
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    // Match fs.promises.realpath when Windows exposes a short (8.3) temp path.
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'esa-publish-'))
    );
    fs.mkdirSync(path.join(root, 'dist'));
    fs.writeFileSync(path.join(root, 'dist/index.html'), 'release');
    vi.clearAllMocks();
    vi.mocked(checkIsLoginSuccess).mockResolvedValue(true);
    vi.mocked(ensureRoutineExists).mockResolvedValue(undefined);
    vi.mocked(sleep).mockResolvedValue(undefined);
  });

  describe('commitRoutineWithAssets', () => {
    it('should upload to oss when create response contains complete oss config', async () => {
      const server = mockApiService();
      (ApiService.getInstance as any).mockResolvedValue(server);

      const result = await commitRoutineWithAssets(
        { Name: 'test-project' },
        Buffer.from('zip')
      );

      expect(server.CreateRoutineWithAssetsCodeVersion).toHaveBeenCalledWith({
        Name: 'test-project'
      });
      expect(server.uploadToOss).toHaveBeenCalledWith(
        {
          OSSAccessKeyId: 'test-key',
          Signature: 'test-signature',
          Url: 'test-url',
          Key: 'test-key',
          Policy: 'test-policy',
          XOssSecurityToken: ''
        },
        Buffer.from('zip')
      );
      expect(result?.isSuccess).toBe(true);
    });

    it('should return failed result when oss config is missing', async () => {
      const server = mockApiService();
      server.CreateRoutineWithAssetsCodeVersion.mockResolvedValue({
        data: {}
      });
      (ApiService.getInstance as any).mockResolvedValue(server);

      const result = await commitRoutineWithAssets(
        { Name: 'test-project' },
        Buffer.from('zip')
      );

      expect(server.uploadToOss).not.toHaveBeenCalled();
      expect(result).toEqual({ isSuccess: false, res: null });
    });

    it('should return failed result when required oss fields are incomplete', async () => {
      const consoleSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const server = mockApiService();
      server.CreateRoutineWithAssetsCodeVersion.mockResolvedValue({
        data: {
          OssPostConfig: {
            Url: 'test-url',
            OSSAccessKeyId: '',
            Signature: 'test-signature',
            Key: 'test-key',
            Policy: 'test-policy'
          }
        }
      });
      (ApiService.getInstance as any).mockResolvedValue(server);

      const result = await commitRoutineWithAssets(
        { Name: 'test-project' },
        Buffer.from('zip')
      );

      expect(consoleSpy).toHaveBeenCalledWith(
        'Missing required OSS configuration fields'
      );
      expect(server.uploadToOss).not.toHaveBeenCalled();
      expect(result).toEqual({ isSuccess: false, res: null });
      consoleSpy.mockRestore();
    });

    it('keeps the archive local when the response has no version identifier', async () => {
      const server = mockApiService();
      const original = await server.CreateRoutineWithAssetsCodeVersion();
      server.CreateRoutineWithAssetsCodeVersion.mockResolvedValue({
        ...original,
        data: { ...original.data, CodeVersion: '' }
      });
      vi.mocked(ApiService.getInstance).mockResolvedValue(
        server as unknown as ApiService
      );
      expect(
        await commitRoutineWithAssets(
          { Name: 'test-project' },
          Buffer.from('zip')
        )
      ).toEqual({ isSuccess: false, res: null });
      expect(server.uploadToOss).not.toHaveBeenCalled();
    });

    it('should catch api errors and return failed result', async () => {
      const consoleSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      (ApiService.getInstance as any).mockRejectedValue(new Error('boom'));

      const result = await commitRoutineWithAssets(
        { Name: 'test-project' },
        Buffer.from('zip')
      );

      expect(result).toEqual({ isSuccess: false, res: null });
      expect(consoleSpy).toHaveBeenCalledWith(
        'Error in createRoutineWithAssetsCodeVersion:',
        expect.any(Error)
      );
      consoleSpy.mockRestore();
    });
  });

  describe('validateAndInitializeProject', () => {
    it('reads the selected configuration once and authenticates before creating anything', async () => {
      fs.writeFileSync(
        path.join(root, 'esa.jsonc'),
        '{"name":"config-project"}'
      );

      const result = await validateAndInitializeProject(undefined, root);

      expect(result).toEqual({
        projectConfig: { name: 'config-project' },
        projectName: 'config-project',
        projectRoot: root
      });
      expect(checkIsLoginSuccess).toHaveBeenCalled();
      expect(checkIsLoginSuccess).toHaveBeenCalledWith({
        name: 'config-project'
      });
      expect(ensureRoutineExists).toHaveBeenCalledWith('config-project');
      expect(checkIsLoginSuccess).toHaveBeenCalledBefore(ensureRoutineExists);
      expect(logger.endSubStep).toHaveBeenCalledWith('Logged in');
    });

    it('defaults to the invoking directory when a parent config has no name', async () => {
      fs.writeFileSync(path.join(root, 'esa.jsonc'), '{}');
      const nested = path.join(root, 'www');
      fs.mkdirSync(nested);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(nested);
      try {
        const result = await validateAndInitializeProject();
        expect(result).toMatchObject({ projectRoot: root, projectName: 'www' });
        expect(ensureRoutineExists).toHaveBeenCalledWith('www');
      } finally {
        cwd.mockRestore();
      }
    });

    it('should return null when login check fails', async () => {
      vi.mocked(checkIsLoginSuccess).mockResolvedValue(false);

      const result = await validateAndInitializeProject('test-project');

      expect(result).toBeNull();
      expect(ensureRoutineExists).not.toHaveBeenCalled();
      expect(logger.endSubStep).toHaveBeenCalledWith(
        'Account validation failed'
      );
    });
  });

  describe('generateCodeVersion', () => {
    it.each([
      {
        label: 'prebuilt assets and two home routes',
        config: {
          entry: './edge/home.js',
          assets: { directory: './dist', htmlHandling: 'none' },
          edgeFunctionFirst: ['/', '/index.html']
        },
        expected: {
          HtmlHandling: 'none',
          EdgeFunctionFirst: ['/', '/index.html']
        }
      },
      {
        label: 'HTML handling on its own',
        config: { assets: { directory: 'dist', htmlHandling: 'auto' } },
        expected: { HtmlHandling: 'auto' }
      },
      {
        label: 'all routes and a case-insensitive SPA strategy',
        config: {
          edgeFunctionFirst: true,
          assets: {
            directory: 'dist',
            notFoundStrategy: 'singlePageApplication'
          }
        },
        expected: {
          isAllRoutine: true,
          NotFoundStrategy: 'SinglePageApplication'
        }
      },
      {
        label: 'custom not-found strategy with edge priority disabled',
        config: {
          edgeFunctionFirst: false,
          assets: { directory: 'dist', notFoundStrategy: 'customStrategy' }
        },
        expected: { NotFoundStrategy: 'customStrategy' }
      },
      {
        label: 'an explicit empty route list',
        config: { edgeFunctionFirst: [] },
        expected: { EdgeFunctionFirst: [] }
      },
      {
        label: 'route order, Unicode, wildcards and escaped literals',
        config: {
          edgeFunctionFirst: [
            '/产品/cafe\u0301',
            '/api/*',
            '!/api/private/*',
            '/v?/users',
            '/literal/\\*',
            '/encoded/%2a',
            '/literal/\\?',
            '/literal/\\!'
          ]
        },
        expected: {
          EdgeFunctionFirst: [
            '/%E4%BA%A7%E5%93%81/caf%C3%A9',
            '/api/*',
            '!/api/private/*',
            '/v?/users',
            '/literal/%2A',
            '/encoded/*',
            '/literal/%3F',
            '/literal/%21'
          ]
        }
      },
      ...[
        ['/%2A', '/*'],
        ['/%3f', '/?'],
        ['/%21', '/!'],
        ['/%5C*', '/%2A'],
        ['/e%CC%81', '/e%CC%81']
      ].map(([route, encoded]) => ({
        label: 'cloud route encoding for ' + route,
        config: { edgeFunctionFirst: [route] },
        expected: { EdgeFunctionFirst: [encoded] }
      })),
      {
        label: 'no version settings',
        config: { assets: { directory: './dist' } },
        expected: undefined
      },
      {
        label: 'disabled edge priority and empty asset settings',
        config: {
          edgeFunctionFirst: false,
          assets: {
            directory: './dist',
            htmlHandling: '',
            notFoundStrategy: ''
          }
        },
        expected: undefined
      }
    ])(
      'maps $label to the create-version request',
      async ({ config, expected }) => {
        const server = mockApiService();
        (ApiService.getInstance as any).mockResolvedValue(server);
        fs.mkdirSync(path.join(root, 'edge'), { recursive: true });
        fs.writeFileSync(path.join(root, 'edge/home.js'), 'export default {};');

        const result = await generateCodeVersion(
          {
            projectName: 'test-project',
            projectRoot: root,
            projectConfig: { assets: { directory: 'dist' }, ...config }
          },
          'test description',
          {},
          'staging'
        );

        expect(result?.isSuccess).toBe(true);
        expect(
          server.CreateRoutineWithAssetsCodeVersion
        ).toHaveBeenCalledOnce();
        const [request] =
          server.CreateRoutineWithAssetsCodeVersion.mock.calls[0];
        expect(request).toStrictEqual({
          Name: 'test-project',
          CodeDescription: 'test description',
          DeployEnv: 'staging',
          ExtraInfo: JSON.stringify({ Source: 'CLI' }),
          ...(expected ? { ConfOptions: expected } : {})
        });
        expect(ensureRoutineExists).not.toHaveBeenCalled();
        expect(server.uploadToOss.mock.calls[0][1]).toEqual(
          fs.readFileSync(path.join(root, '.esa/build/index.zip'))
        );
        expect(server.createRoutineCodeDeployment).not.toHaveBeenCalled();
      }
    );

    it('rejects an ISR build before requesting a version or upload', async () => {
      const build = await import('../../../src/build/execute.js');
      const spy = vi.spyOn(build, 'runBuild').mockResolvedValueOnce({
        outDir: root,
        result: { isrCacheDir: 'isr-cache' }
      } as Awaited<ReturnType<typeof build.runBuild>>);
      const server = mockApiService();
      vi.mocked(ApiService.getInstance).mockResolvedValue(
        server as unknown as ApiService
      );
      try {
        await expect(
          generateCodeVersion(
            { projectRoot: root, projectName: 'test', projectConfig: {} },
            '',
            {}
          )
        ).rejects.toThrow(/ISR cache/);
        expect(
          server.CreateRoutineWithAssetsCodeVersion
        ).not.toHaveBeenCalled();
        expect(ensureRoutineExists).not.toHaveBeenCalled();
        expect(server.uploadToOss).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
    it('rejects a stale deployment archive before asking for OSS credentials', async () => {
      const build = await import('../../../src/build/execute.js');
      const file = path.join(root, 'index.zip');
      fs.writeFileSync(file, 'stale');
      const spy = vi.spyOn(build, 'runBuild').mockResolvedValueOnce({
        outDir: root,
        result: {
          artifact: { path: 'index.zip', bytes: 5, sha256: 'incorrect' }
        }
      } as Awaited<ReturnType<typeof build.runBuild>>);
      try {
        await expect(
          generateCodeVersion(
            { projectRoot: root, projectName: 'test', projectConfig: {} },
            '',
            {}
          )
        ).rejects.toThrow(/changed after the build/);
        expect(ensureRoutineExists).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('waitForCodeVersionReady', () => {
    it('should return false when name or code version is missing', async () => {
      await expect(
        waitForCodeVersionReady('', 'v1', 'production')
      ).resolves.toBe(false);
      await expect(
        waitForCodeVersionReady('test-project', '', 'production')
      ).resolves.toBe(false);
    });

    it('should poll while status is init and return true when available', async () => {
      const server = mockApiService();
      server.getRoutineCodeVersionInfo
        .mockResolvedValueOnce({ data: { Status: 'init' } })
        .mockResolvedValueOnce({ data: { Status: 'available' } });
      (ApiService.getInstance as any).mockResolvedValue(server);

      const result = await waitForCodeVersionReady(
        'test-project',
        'v1',
        'staging',
        100,
        5
      );

      expect(result).toBe(true);
      expect(sleep).toHaveBeenCalledWith(5);
      expect(server.getRoutineCodeVersionInfo).toHaveBeenCalledTimes(2);
    });

    it('should return false when status is not available', async () => {
      const server = mockApiService();
      server.getRoutineCodeVersionInfo.mockResolvedValue({
        data: { Status: 'failed' }
      });
      (ApiService.getInstance as any).mockResolvedValue(server);

      await expect(
        waitForCodeVersionReady('test-project', 'v1', 'production')
      ).resolves.toBe(false);

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('build failed')
      );
    });
  });

  describe('deploy helpers', () => {
    it('should deploy a ready code version', async () => {
      const server = mockApiService();
      (ApiService.getInstance as any).mockResolvedValue(server);

      const result = await deployCodeVersion('test-project', 'v1', 'staging');

      expect(result).toBe(true);
      expect(server.createRoutineCodeDeployment).toHaveBeenCalledWith({
        Name: 'test-project',
        CodeVersions: [{ Percentage: 100, CodeVersion: 'v1' }],
        Strategy: 'percentage',
        Env: 'staging'
      });
    });

    it('should not deploy when code version is not ready', async () => {
      const server = mockApiService();
      server.getRoutineCodeVersionInfo.mockResolvedValue({
        data: { Status: 'failed' }
      });
      (ApiService.getInstance as any).mockResolvedValue(server);

      const result = await deployCodeVersion('test-project', 'v1', 'staging');

      expect(result).toBe(false);
      expect(server.createRoutineCodeDeployment).not.toHaveBeenCalled();
    });

    it('should deploy weighted versions to all environments', async () => {
      const server = mockApiService();
      (ApiService.getInstance as any).mockResolvedValue(server);

      const result = await deployCodeVersions(
        'test-project',
        [
          { codeVersion: 'v1', percentage: 80 },
          { codeVersion: 'v2', percentage: 20 }
        ],
        'all'
      );

      expect(result).toBe(true);
      expect(server.createRoutineCodeDeployment).toHaveBeenCalledTimes(2);
      expect(server.createRoutineCodeDeployment).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ Env: 'staging' })
      );
      expect(server.createRoutineCodeDeployment).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ Env: 'production' })
      );
    });

    it('should deploy an existing version through commitAndDeployVersion', async () => {
      const server = mockApiService();
      (ApiService.getInstance as any).mockResolvedValue(server);

      const result = await commitAndDeployVersion({
        name: 'test-project',
        root,
        version: 'v1',
        environment: 'production'
      });

      expect(result).toBe(true);
      expect(ensureRoutineExists).toHaveBeenCalledWith('test-project');
      expect(ensureRoutineExists).toHaveBeenCalledBefore(
        server.createRoutineCodeDeployment
      );
      expect(server.createRoutineCodeDeployment).toHaveBeenCalledWith(
        expect.objectContaining({
          Name: 'test-project',
          Env: 'production'
        })
      );
    });
  });

  describe('displayDeploySuccess', () => {
    it('should retain the preview URL and token notice by default', async () => {
      const server = mockApiService();
      server.getRoutineAccessToken.mockResolvedValue({
        data: { Token: 'preview-secret-token' }
      });
      (ApiService.getInstance as any).mockResolvedValue(server);

      await displayDeploySuccess('test-project');

      expect(server.getRoutineAccessToken).toHaveBeenCalledWith({
        Name: 'test-project'
      });
      expect(loggedOutput()).toContain(
        'https://routine.example.com?esa_er_token=preview-secret-token'
      );
      expect(loggedOutput()).toContain('Token is valid for 1 hour');
      expect(loggedOutput()).toContain('Deploy Success');
    });

    it('should skip preview API calls and omit all preview output when hidden', async () => {
      const server = mockApiService();
      server.getRoutineAccessToken.mockResolvedValue({
        data: { Token: 'preview-secret-token' }
      });
      (ApiService.getInstance as any).mockResolvedValue(server);

      await displayDeploySuccess('test-project', true, true, false);

      expect(server.getRoutine).not.toHaveBeenCalled();
      expect(server.getRoutineAccessToken).not.toHaveBeenCalled();
      const output = loggedOutput();
      expect(output).not.toContain('routine.example.com');
      expect(output).not.toContain('preview-secret-token');
      expect(output).not.toContain('esa_er_token');
      expect(output).not.toContain('URL');
      expect(output).not.toContain('Token is valid');
      expect(output).not.toContain('The domain may take some time');
      expect(output).toContain('Deploy Success');
      expect(output).toContain('APP');
      expect(output).toContain('test-project');
      expect(output).toContain('esa-cli domain add');
      expect(output).toContain('esa-cli route add');
    });
  });

  describe('deployWithVersionPercentages', () => {
    it.each(['staging', 'production'] as const)(
      'should keep the %s rollout visible without fetching or printing a preview',
      async (environment) => {
        const server = mockApiService();
        (ApiService.getInstance as any).mockResolvedValue(server);

        await expect(
          deployWithVersionPercentages(
            'test-project',
            ['v1:70,v2:30'],
            environment,
            undefined,
            false
          )
        ).resolves.toBe(true);

        expect(server.createRoutineCodeDeployment).toHaveBeenCalledWith(
          expect.objectContaining({
            Env: environment,
            CodeVersions: [
              { Percentage: 70, CodeVersion: 'v1' },
              { Percentage: 30, CodeVersion: 'v2' }
            ]
          })
        );
        expect(server.getRoutineAccessToken).not.toHaveBeenCalled();
        const output = loggedOutput();
        expect(output).not.toContain('routine.example.com');
        expect(output).not.toContain('esa_er_token');
        expect(output).not.toContain('Token is valid');
        expect(output).toContain('Deploy Success');
        expect(output).toContain('- v1: 70%');
        expect(output).toContain('- v2: 30%');
      }
    );

    it('should reject more than two versions', async () => {
      await expect(
        deployWithVersionPercentages(
          'test-project',
          ['v1:50,v2:30,v3:20'],
          'production'
        )
      ).resolves.toBe(false);

      expect(logger.error).toHaveBeenCalledWith(
        'Deploy failed: at most two versions are supported'
      );
    });

    it('should reject invalid version percentage format', async () => {
      await expect(
        deployWithVersionPercentages('test-project', ['v1:not-a-number'], 'all')
      ).resolves.toBe(false);

      expect(logger.error).toHaveBeenCalledWith(
        'Deploy failed: invalid --versions format. Use v1:80,v2:20'
      );
    });

    it('should reject single version that is not 100 percent', async () => {
      await expect(
        deployWithVersionPercentages('test-project', ['v1:80'], 'production')
      ).resolves.toBe(false);

      expect(logger.error).toHaveBeenCalledWith(
        'Deploy failed: single version must be 100%'
      );
    });

    it('should reject two versions whose percentages do not sum to 100', async () => {
      await expect(
        deployWithVersionPercentages('test-project', ['v1:80,v2:10'], 'all')
      ).resolves.toBe(false);

      expect(logger.error).toHaveBeenCalledWith(
        'Deploy failed: percentages must sum to 100'
      );
    });

    it('should deploy valid version percentages and print the rollout', async () => {
      const server = mockApiService();
      (ApiService.getInstance as any).mockResolvedValue(server);

      await expect(
        deployWithVersionPercentages('test-project', ['v1:70,v2:30'], 'staging')
      ).resolves.toBe(true);

      expect(server.createRoutineCodeDeployment).toHaveBeenCalledWith(
        expect.objectContaining({
          Env: 'staging',
          CodeVersions: [
            { Percentage: 70, CodeVersion: 'v1' },
            { Percentage: 30, CodeVersion: 'v2' }
          ]
        })
      );
      expect(logger.log).toHaveBeenCalledWith('📦 Versions rollout:');
      expect(logger.log).toHaveBeenCalledWith('- v1: 70%');
      expect(logger.log).toHaveBeenCalledWith('- v2: 30%');
    });
  });
});
