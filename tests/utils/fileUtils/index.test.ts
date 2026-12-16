import fs from 'fs';
import os from 'os';
import path from 'path';

import toml from '@iarna/toml';
import { afterEach, describe, expect, it, vi } from 'vitest';

const originalCwd = process.cwd();
const tempDirs: string[] = [];

const mockLogger = {
  error: vi.fn(),
  pathEacces: vi.fn(),
  warn: vi.fn()
};

function makeTempDir(prefix = 'esa-cli-file-utils-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function loadFileUtils(options: { cwd?: string; home?: string } = {}) {
  const cwd = options.cwd ?? makeTempDir();
  const home = options.home ?? makeTempDir('esa-cli-home-');

  process.chdir(cwd);
  vi.resetModules();
  vi.doUnmock('../../../src/utils/fileUtils/index.js');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.doMock('../../../src/libs/logger.js', () => ({
    default: mockLogger
  }));
  vi.doMock('../../../src/i18n/index.js', () => ({
    default: () => ({
      d: (defaultValue: string) => defaultValue
    })
  }));

  return await import('../../../src/utils/fileUtils/index.js');
}

afterEach(() => {
  process.chdir(originalCwd);
  delete process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
  delete process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
  delete process.env.ALIBABA_CLOUD_SECURITY_TOKEN;
  delete process.env.ESA_ACCESS_KEY_ID;
  delete process.env.ESA_ACCESS_KEY_SECRET;
  delete process.env.ESA_SECURITY_TOKEN;
  vi.restoreAllMocks();
  vi.resetModules();
  mockLogger.error.mockClear();
  mockLogger.pathEacces.mockClear();
  mockLogger.warn.mockClear();

  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('fileUtils config paths', () => {
  it('prefers esa.jsonc over esa.toml for project config paths', async () => {
    const projectRoot = makeTempDir();
    fs.writeFileSync(path.join(projectRoot, 'esa.toml'), 'name = "toml"\n');
    fs.writeFileSync(path.join(projectRoot, 'esa.jsonc'), '{"name":"jsonc"}');

    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    expect(fileUtils.getProjectConfigPath(projectRoot)).toBe(
      path.join(projectRoot, 'esa.jsonc')
    );
  });

  it('falls back to esa.jsonc when no project config exists', async () => {
    const projectRoot = makeTempDir();
    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    expect(fileUtils.getProjectConfigPath(projectRoot)).toBe(
      path.join(projectRoot, 'esa.jsonc')
    );
  });

  it('prefers default.jsonc over default.toml for cli config paths', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'default.toml'), 'endpoint = "toml"');
    fs.writeFileSync(path.join(configDir, 'default.jsonc'), '{}');

    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });

    expect(fileUtils.getCliConfigPath()).toBe(
      path.join(configDir, 'default.jsonc')
    );
  });
});

describe('fileUtils credential storage and platform permissions', () => {
  it('creates, saves and reads credentials with POSIX hardening where supported', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    const configPath = path.join(configDir, 'default.toml');
    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });
    const chmodSync = vi.spyOn(fs, 'chmodSync');
    const chmod = vi.spyOn(fs.promises, 'chmod');

    fileUtils.generateDefaultConfig();

    expect(fs.statSync(configDir).isDirectory()).toBe(true);
    expect(toml.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({
      endpoint: 'esa.cn-hangzhou.aliyuncs.com'
    });
    if (process.platform !== 'win32') {
      expect(fs.statSync(configDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    }

    const auth = {
      accessKeyId: 'new-id',
      accessKeySecret: 'new-secret',
      securityToken: 'new-token'
    };
    await fileUtils.updateCliConfigFile({ auth });

    const expected = { endpoint: 'esa.cn-hangzhou.aliyuncs.com', auth };
    expect(toml.parse(fs.readFileSync(configPath, 'utf8'))).toEqual(expected);
    expect(fileUtils.getCliConfig()).toEqual(expected);
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.warn).not.toHaveBeenCalled();
    if (process.platform === 'win32') {
      expect(chmodSync).not.toHaveBeenCalled();
      expect(chmod).not.toHaveBeenCalled();
    } else {
      expect(fs.statSync(configDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    }
  });

  it('preserves existing credentials when regenerating config and applying supported POSIX hardening', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    const configPath = path.join(configDir, 'default.toml');
    const existing = {
      endpoint: 'example.com',
      auth: { accessKeyId: 'saved-id', accessKeySecret: 'saved-secret' }
    };
    const originalContents = toml.stringify(existing);
    fs.mkdirSync(configDir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(configPath, originalContents, { mode: 0o644 });
    if (process.platform !== 'win32') {
      fs.chmodSync(configDir, 0o755);
      fs.chmodSync(configPath, 0o644);
    }
    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });
    const chmodSync = vi.spyOn(fs, 'chmodSync');
    const chmod = vi.spyOn(fs.promises, 'chmod');

    fileUtils.generateDefaultConfig();

    expect(fs.readFileSync(configPath, 'utf8')).toBe(originalContents);
    if (process.platform !== 'win32') {
      expect(fs.statSync(configDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    }
    expect(fileUtils.getCliConfig()).toEqual(existing);

    await fileUtils.updateCliConfigFile({ lang: 'zh' });

    const expected = { ...existing, lang: 'zh' };
    expect(toml.parse(fs.readFileSync(configPath, 'utf8'))).toEqual(expected);
    expect(fileUtils.getCliConfig()).toEqual(expected);
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.warn).not.toHaveBeenCalled();
    if (process.platform === 'win32') {
      expect(chmodSync).not.toHaveBeenCalled();
      expect(chmod).not.toHaveBeenCalled();
    }
  });

  it('reads legacy credentials without rewriting content and applies POSIX hardening where supported', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    const configPath = path.join(configDir, 'default.toml');
    const existing = {
      auth: {
        accessKeyId: 'legacy-id',
        accessKeySecret: 'legacy-secret',
        securityToken: 'legacy-token'
      }
    };
    const originalContents = toml.stringify(existing);
    fs.mkdirSync(configDir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(configPath, originalContents, { mode: 0o644 });
    if (process.platform !== 'win32') {
      fs.chmodSync(configDir, 0o755);
      fs.chmodSync(configPath, 0o644);
    }
    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });
    const chmodSync = vi.spyOn(fs, 'chmodSync');

    expect(fileUtils.getCliConfig()).toEqual(existing);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(originalContents);
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.warn).not.toHaveBeenCalled();
    if (process.platform === 'win32') {
      expect(chmodSync).not.toHaveBeenCalled();
    } else {
      expect(fs.statSync(configDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    }
  });

  it('keeps credentials readable and updatable when POSIX hardening fails or is unsupported', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    const configPath = path.join(configDir, 'default.toml');
    const existing = {
      auth: { accessKeyId: 'mounted-id', accessKeySecret: 'mounted-secret' }
    };
    const originalContents = toml.stringify(existing);
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configPath, originalContents);
    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });
    const chmodSync = vi.spyOn(fs, 'chmodSync').mockImplementation(() => {
      throw new Error('read-only mount');
    });
    const chmod = vi.spyOn(fs.promises, 'chmod');

    expect(fileUtils.getCliConfig()).toEqual(existing);
    expect(fileUtils.getCliConfig()).toEqual(existing);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(originalContents);

    await fileUtils.updateCliConfigFile({ lang: 'en' });

    const expected = { ...existing, lang: 'en' };
    expect(toml.parse(fs.readFileSync(configPath, 'utf8'))).toEqual(expected);
    expect(fileUtils.getCliConfig()).toEqual(expected);
    expect(mockLogger.error).not.toHaveBeenCalled();
    if (process.platform === 'win32') {
      expect(chmodSync).not.toHaveBeenCalled();
      expect(chmod).not.toHaveBeenCalled();
      expect(mockLogger.warn).not.toHaveBeenCalled();
    } else {
      expect(chmodSync).toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not restrict permissions')
      );
    }
  });
});

describe('fileUtils config readers and writers', () => {
  it('reads JSONC config with comments and trailing commas', async () => {
    const projectRoot = makeTempDir();
    const configPath = path.join(projectRoot, 'esa.jsonc');
    fs.writeFileSync(
      configPath,
      `{
        // project name
        "name": "jsonc-project",
        "dev": { "port": 18081, },
      }`
    );

    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    expect(fileUtils.readConfigFile(configPath)).toEqual({
      name: 'jsonc-project',
      dev: { port: 18081 }
    });
  });

  it('reads TOML config files', async () => {
    const projectRoot = makeTempDir();
    const configPath = path.join(projectRoot, 'esa.toml');
    fs.writeFileSync(
      configPath,
      'name = "toml-project"\nendpoint = "example.com"\n'
    );

    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    expect(fileUtils.readConfigFile(configPath)).toEqual({
      name: 'toml-project',
      endpoint: 'example.com'
    });
  });

  it('updates JSONC project config by preserving merged values', async () => {
    const projectRoot = makeTempDir();
    fs.writeFileSync(
      path.join(projectRoot, 'esa.jsonc'),
      `{
        "name": "old-name",
        "dev": { "port": 18080, },
      }`
    );

    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    await fileUtils.updateProjectConfigFile(
      { name: 'new-name', endpoint: 'edge.example.com' },
      projectRoot
    );

    expect(
      JSON.parse(fs.readFileSync(path.join(projectRoot, 'esa.jsonc'), 'utf-8'))
    ).toEqual({
      name: 'new-name',
      dev: { port: 18080 },
      endpoint: 'edge.example.com'
    });
  });

  it('updates one JSONC leaf without losing comments or sibling settings', async () => {
    const projectRoot = makeTempDir();
    const filename = path.join(projectRoot, 'esa.jsonc');
    fs.writeFileSync(
      filename,
      `{
        // Keep the custom fallback.
        "assets": {
          "directory": "public", /* build output */
          "notFoundStrategy": "single-page-application",
        },
        "description": "https://example.com/a/*",
      }`
    );
    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    await fileUtils.updateProjectConfigFile({ assets: { directory: 'dist' } });

    const result = fs.readFileSync(filename, 'utf8');
    expect(result).toContain('// Keep the custom fallback.');
    expect(result).toContain('/* build output */');
    expect(fileUtils.getProjectConfig()).toEqual({
      assets: {
        directory: 'dist',
        notFoundStrategy: 'single-page-application'
      },
      description: 'https://example.com/a/*'
    });
  });

  it('updates a nested TOML setting without creating a JSONC file', async () => {
    const projectRoot = makeTempDir();
    const filename = path.join(projectRoot, 'esa.toml');
    fs.writeFileSync(
      filename,
      'name = "legacy"\n[dev]\nport = 18080\ninspectPort = 9229\n'
    );
    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    await fileUtils.updateProjectConfigFile({ dev: { port: 18081 } });

    expect(toml.parse(fs.readFileSync(filename, 'utf8'))).toEqual({
      name: 'legacy',
      dev: { port: 18081, inspectPort: 9229 }
    });
    expect(fs.existsSync(path.join(projectRoot, 'esa.jsonc'))).toBe(false);
  });

  it('updates TOML project config', async () => {
    const projectRoot = makeTempDir();
    fs.writeFileSync(
      path.join(projectRoot, 'esa.toml'),
      'name = "old-name"\nendpoint = "old.example.com"\n'
    );

    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    await fileUtils.updateProjectConfigFile(
      { endpoint: 'new.example.com' },
      projectRoot
    );

    expect(
      toml.parse(fs.readFileSync(path.join(projectRoot, 'esa.toml'), 'utf-8'))
    ).toEqual({
      name: 'old-name',
      endpoint: 'new.example.com'
    });
  });

  it('updates JSONC cli config under the mocked home directory', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    const configPath = path.join(configDir, 'default.jsonc');
    fs.writeFileSync(
      configPath,
      `{
        "auth": { "accessKeyId": "old-id", },
      }`
    );

    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });

    await fileUtils.updateCliConfigFile({
      endpoint: 'cli.example.com'
    });

    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8'))).toEqual({
      auth: { accessKeyId: 'old-id' },
      endpoint: 'cli.example.com'
    });
  });

  it('returns null when config file is missing', async () => {
    const projectRoot = makeTempDir();
    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    expect(
      fileUtils.readConfigFile(path.join(projectRoot, 'missing.toml'))
    ).toBe(null);
  });
});

describe('fileUtils project helpers', () => {
  it('gets project config from jsonc before toml', async () => {
    const projectRoot = makeTempDir();
    fs.writeFileSync(path.join(projectRoot, 'esa.toml'), 'name = "toml"\n');
    fs.writeFileSync(path.join(projectRoot, 'esa.jsonc'), '{"name":"jsonc"}');

    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    expect(fileUtils.getProjectConfig(projectRoot)).toEqual({ name: 'jsonc' });
  });

  it('reads the generated edge routine file when it exists', async () => {
    const projectRoot = makeTempDir();
    const devDir = path.join(projectRoot, '.dev');
    fs.mkdirSync(devDir);
    fs.writeFileSync(path.join(devDir, 'pub.js'), 'export default {};');

    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    expect(fileUtils.readEdgeRoutineFile(projectRoot)).toBe(
      'export default {};'
    );
  });

  it('generates jsonc and toml project config files', async () => {
    const jsonProject = makeTempDir();
    const tomlProject = makeTempDir();

    const fileUtils = await loadFileUtils({ cwd: jsonProject });

    await fileUtils.generateConfigFile(
      'json-project',
      {
        dev: { entry: 'src/index.ts' },
        assets: { directory: 'dist' },
        port: 18082
      } as any,
      jsonProject,
      'jsonc',
      'SinglePageApplication'
    );
    await fileUtils.generateConfigFile(
      'toml-project',
      {
        dev: { entry: 'src/worker.ts' },
        assets: { directory: 'public' },
        port: 18083
      } as any,
      tomlProject,
      'toml',
      'RedirectToIndex'
    );

    expect(
      JSON.parse(fs.readFileSync(path.join(jsonProject, 'esa.jsonc'), 'utf-8'))
    ).toEqual({
      name: 'json-project',
      entry: 'src/index.ts',
      assets: {
        directory: 'dist',
        notFoundStrategy: 'SinglePageApplication'
      },
      dev: { port: 18082 }
    });
    expect(
      toml.parse(fs.readFileSync(path.join(tomlProject, 'esa.toml'), 'utf-8'))
    ).toEqual({
      name: 'toml-project',
      entry: 'src/worker.ts',
      assets: {
        directory: 'public',
        notFoundStrategy: 'RedirectToIndex'
      },
      dev: { port: 18083 }
    });
  });

  it('does not overwrite an existing generated config file', async () => {
    const projectRoot = makeTempDir();
    const configPath = path.join(projectRoot, 'esa.jsonc');
    fs.writeFileSync(configPath, '{"name":"existing"}');

    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    await fileUtils.generateConfigFile('new-name', {}, projectRoot);

    expect(fs.readFileSync(configPath, 'utf-8')).toBe('{"name":"existing"}');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('esa.jsonc')
    );
  });
});

describe('fileUtils value helpers', () => {
  it('uses global, config, then default values in order', async () => {
    const fileUtils = await loadFileUtils();

    expect(fileUtils.getConfigValue('global', 'config', 'default')).toBe(
      'global'
    );
    expect(fileUtils.getConfigValue(undefined, 'config', 'default')).toBe(
      'config'
    );
    expect(fileUtils.getConfigValue(undefined, undefined, 'default')).toBe(
      'default'
    );
  });

  it('gets dev config from project config and global overrides', async () => {
    const projectRoot = makeTempDir();
    fs.writeFileSync(
      path.join(projectRoot, 'esa.jsonc'),
      '{"name":"project","dev":{"port":19090}}'
    );

    const fileUtils = await loadFileUtils({ cwd: projectRoot });

    expect(fileUtils.getDevConf('port', 'dev', 18080)).toBe(19090);
    expect(fileUtils.getDevOpenBrowserUrl()).toBe('http://localhost:19090');

    (globalThis as any).port = 20000;
    expect(fileUtils.getDevConf('port', 'dev', 18080)).toBe(20000);
    delete (globalThis as any).port;
  });

  it('prefers complete ALIBABA_CLOUD_* credentials over saved config', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'default.toml'),
      [
        '[auth]',
        'accessKeyId = "saved-id"',
        'accessKeySecret = "saved-secret"',
        'securityToken = "saved-token"'
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(projectRoot, 'esa.jsonc'),
      '{"name":"project","endpoint":"project.example.com"}'
    );
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'env-id';
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'env-secret';
    process.env.ALIBABA_CLOUD_SECURITY_TOKEN = 'env-token';

    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });

    expect(fileUtils.getApiConfig()).toEqual({
      auth: {
        accessKeyId: 'env-id',
        accessKeySecret: 'env-secret',
        securityToken: 'env-token'
      },
      endpoint: 'project.example.com'
    });

    delete process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
    delete process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
    delete process.env.ALIBABA_CLOUD_SECURITY_TOKEN;
  });

  it('prefers a complete ESA_* credential group over ALIBABA_CLOUD_* and saved config', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'default.toml'),
      [
        '[auth]',
        'accessKeyId = "saved-id"',
        'accessKeySecret = "saved-secret"',
        'securityToken = "saved-token"'
      ].join('\n')
    );
    process.env.ESA_ACCESS_KEY_ID = 'esa-id';
    process.env.ESA_ACCESS_KEY_SECRET = 'esa-secret';
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'alibaba-id';
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'alibaba-secret';
    process.env.ALIBABA_CLOUD_SECURITY_TOKEN = 'alibaba-token';

    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });

    expect(fileUtils.getApiConfig().auth).toEqual({
      accessKeyId: 'esa-id',
      accessKeySecret: 'esa-secret',
      securityToken: undefined
    });
  });

  it('blocks fallback when the higher-priority ESA_* group is incomplete', async () => {
    process.env.ESA_ACCESS_KEY_ID = 'incomplete-esa-id';
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'alibaba-id';
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'alibaba-secret';
    process.env.ALIBABA_CLOUD_SECURITY_TOKEN = 'alibaba-token';

    const fileUtils = await loadFileUtils();

    expect(fileUtils.getApiConfig().auth).toEqual({
      accessKeyId: '',
      accessKeySecret: '',
      securityToken: undefined
    });
    expect(fileUtils.getCredentialResolution()).toEqual({
      status: 'incomplete',
      source: 'environment-esa'
    });
  });

  it('does not mix incomplete environment groups or fall back to saved config', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'default.toml'),
      [
        '[auth]',
        'accessKeyId = "saved-id"',
        'accessKeySecret = "saved-secret"',
        'securityToken = "saved-token"'
      ].join('\n')
    );
    process.env.ESA_ACCESS_KEY_ID = 'incomplete-esa-id';
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'incomplete-alibaba-secret';

    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });

    expect(fileUtils.getApiConfig().auth).toEqual({
      accessKeyId: '',
      accessKeySecret: '',
      securityToken: undefined
    });
    expect(fileUtils.getCredentialResolution()).toEqual({
      status: 'incomplete',
      source: 'environment-esa'
    });
  });

  it('builds api config by merging cli and project config', async () => {
    const projectRoot = makeTempDir();
    const home = makeTempDir('esa-cli-home-');
    const configDir = path.join(home, '.esa', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'default.toml'),
      [
        'endpoint = "cli.example.com"',
        '[auth]',
        'accessKeyId = "cli-id"',
        'accessKeySecret = "cli-secret"'
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(projectRoot, 'esa.jsonc'),
      '{"name":"project","endpoint":"project.example.com"}'
    );

    const fileUtils = await loadFileUtils({ cwd: projectRoot, home });

    expect(fileUtils.getApiConfig()).toEqual({
      auth: {
        accessKeyId: 'cli-id',
        accessKeySecret: 'cli-secret',
        securityToken: undefined
      },
      endpoint: 'project.example.com'
    });
  });
});
