import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  readFileSync,
  readdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
  realpathSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import toml from '@iarna/toml';
import AdmZip from 'adm-zip';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { readToolchain } from '../../src/build/toolchain';
import {
  fixtureKey,
  fixtureSecret,
  startCloudFixture
} from '../fixtures/cloud';
import { runCliProcess } from '../support/cli-process';

import { runCli, CLI_BIN } from './helper';

const FULL_CONFIG = {
  name: 'compat-test-project',
  description: 'Configuration contract test',
  entry: 'src/index.ts',
  assets: {
    directory: './public',
    notFoundStrategy: 'singlePageApplication'
  },
  dev: {
    port: 19341,
    inspectPort: 9345,
    minify: false,
    localUpstream: 'https://example.com/api'
  }
};
const CLI_CONFIG = {
  auth: {
    accessKeyId: fixtureKey,
    accessKeySecret: fixtureSecret,
    securityToken: 'fixture-security-token'
  },
  endpoint: 'esa.cn-hangzhou.aliyuncs.com',
  lang: 'en'
};

let workspace: string;
let projectDir: string;
let home: string;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'esa-config-contract-'));
  projectDir = join(workspace, 'project');
  home = join(workspace, 'home');
  mkdirSync(projectDir);
  mkdirSync(join(home, '.esa-logs'), { recursive: true });
});
afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

function writeCredentials() {
  const directory = join(home, '.esa', 'config');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'default.toml'), toml.stringify(CLI_CONFIG));
}

async function readConfig(cwd = projectDir) {
  const result = await runCliProcess({
    bin: resolve('tests/fixtures/read-config.mjs'),
    args: [CLI_BIN],
    cwd,
    env: { HOME: home },
    nodeArgs: ['--require', resolve('tests/fixtures/offline-http.cjs')]
  });
  expect(result.timedOut).toBe(false);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout);
}

describe('offline build planning and project configuration', () => {
  function cli(...args: string[]) {
    return runCli(args, {
      cwd: projectDir,
      env: { HOME: home, BuildCommand: 'ignored-env', Framework: 'nextjs' }
    });
  }

  const request = {
    schemaVersion: 1,
    buildId: 'sample',
    projectDir: '.',
    sourceOrigin: 'git',
    contentKind: 'source',
    console: { buildCommand: 'from-console', installCommand: 'from-console' }
  };

  it.each([true, false])(
    'keeps FC files under the selected upload root as static assets only (complete pair: %s)',
    async (complete) => {
      mkdirSync(join(projectDir, 'fc'));
      writeFileSync(join(projectDir, 'fc/conf.jsonc'), '{}');
      if (complete) writeFileSync(join(projectDir, 'fc/code.zip'), 'uploaded');
      writeFileSync(join(projectDir, 'index.html'), 'site');
      writeFileSync(
        join(projectDir, 'input.json'),
        JSON.stringify({
          ...request,
          sourceOrigin: 'upload',
          contentKind: 'assets',
          console: {},
          detectedDefaults: { assetsDirectory: '.' },
          capabilities: { efc: true }
        })
      );
      const result = await cli('build', '--request', 'input.json');
      expect(result.exitCode, result.stderr).toBe(0);
      const zip = new AdmZip(join(projectDir, '.esa/build/index.zip'));
      expect(zip.readAsText('assets/index.html')).toBe('site');
      expect(
        zip
          .getEntries()
          .filter((file) => !file.isDirectory)
          .map((file) => file.entryName)
      ).toEqual([
        ...(complete ? ['assets/fc/code.zip'] : []),
        'assets/fc/conf.jsonc',
        'assets/index.html'
      ]);
    }
  );

  it.each(['local', 'cloud', 'unsupported'])(
    'handles user files named dist/fc like the cloud builder (%s)',
    async (mode) => {
      mkdirSync(join(projectDir, 'dist/fc'), { recursive: true });
      writeFileSync(join(projectDir, 'dist/fc/code.zip'), 'user bytes');
      writeFileSync(join(projectDir, 'dist/fc/conf.jsonc'), '{}');
      writeFileSync(join(projectDir, 'dist/fc/notice.txt'), 'notice');
      writeFileSync(
        join(projectDir, 'esa.jsonc'),
        JSON.stringify({ assets: { directory: 'dist' } })
      );
      const args = ['build'];
      if (mode !== 'local') {
        writeFileSync(
          join(projectDir, 'input.json'),
          JSON.stringify({
            ...request,
            console: mode === 'unsupported' ? { framework: 'Unknown' } : {}
          })
        );
        args.push('--request', 'input.json');
      }
      const result = await cli(...args);
      expect(result.exitCode, result.stderr).toBe(0);
      const zip = new AdmZip(join(projectDir, '.esa/build/index.zip'));
      expect(zip.getEntry('fc/code.zip')).toBeNull();
      expect(zip.readAsText('assets/fc/notice.txt')).toBe('notice');
      if (mode === 'unsupported') {
        expect(zip.getEntry('assets/fc/code.zip')).toBeNull();
        expect(zip.getEntry('assets/fc/conf.jsonc')).toBeNull();
      } else {
        expect(zip.readAsText('assets/fc/code.zip')).toBe('user bytes');
        expect(zip.readAsText('assets/fc/conf.jsonc')).toBe('{}');
      }
    }
  );

  it('keeps an explicitly prebuilt FC pair for local CLI users', async () => {
    mkdirSync(join(projectDir, 'fc'));
    writeFileSync(join(projectDir, 'fc/conf.jsonc'), '{}');
    writeFileSync(join(projectDir, 'fc/code.zip'), 'prebuilt');
    writeFileSync(join(projectDir, 'index.html'), 'site');
    const result = await cli('build', '--prebuilt', '--assets', '.');
    expect(result.exitCode, result.stderr).toBe(0);
    const zip = new AdmZip(join(projectDir, '.esa/build/index.zip'));
    expect(zip.readAsText('fc/code.zip')).toBe('prebuilt');
    expect(zip.readAsText('fc/conf.jsonc')).toBe('{}');
    expect(zip.getEntry('assets/fc/code.zip')).toBeNull();
  });

  it('plans Python with the bundled builder even when the project has its own tools.json', async () => {
    writeFileSync(join(projectDir, 'esa.jsonc'), '{"framework":"python"}');
    writeFileSync(join(projectDir, 'tools.json'), '{}');
    const plan = await cli('build', '--plan');
    expect(plan.exitCode, plan.stderr).toBe(0);
    expect(JSON.parse(plan.stdout).tools).toEqual({
      builder: readToolchain().tools.builder
    });
    expect(existsSync(join(projectDir, 'node_modules'))).toBe(false);
    expect(existsSync(join(home, '.esa/tools'))).toBe(false);
  });

  it('pins tools for planning without installing and keeps job inputs out of static assets', async () => {
    const defaults = readToolchain();
    const specified = structuredClone(defaults);
    specified.tools.pcg.version = '0.2.1-beta.4';
    specified.tools.pcg.integrity =
      'sha512-X9in7mdu7PPwJpgfk4SceHMoA+iiYQSY3y+4eCHFsx1V9K+GT9KQiyhEf0n9Op8pCr3sqY7OBZUPemRHMp8hPA==';
    const file = join(projectDir, 'tools.json');
    writeFileSync(file, JSON.stringify(specified));
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({
        dependencies: { next: '15.0.0' },
        scripts: { build: 'next build' }
      })
    );
    writeFileSync(join(projectDir, 'esa.jsonc'), '{"framework":"nextjs"}');
    const original = await cli('build', '--plan');
    expect(original.exitCode, original.stderr).toBe(0);
    expect(JSON.parse(original.stdout).tools).toEqual({
      pcg: defaults.tools.pcg
    });
    const planned = await cli('build', '--plan', '--toolchain', 'tools.json');
    expect(planned.exitCode, planned.stderr).toBe(0);
    expect(JSON.parse(planned.stdout).tools).toEqual({
      pcg: specified.tools.pcg
    });
    expect(existsSync(join(projectDir, 'node_modules'))).toBe(false);
    expect(existsSync(join(home, '.esa/tools'))).toBe(false);

    const requestFile = join(projectDir, 'request.json');
    writeFileSync(
      requestFile,
      JSON.stringify({ ...request, contentKind: 'assets' })
    );
    linkSync(file, join(projectDir, 'alias.json'));
    writeFileSync(join(projectDir, 'index.html'), 'static');
    const built = await cli(
      'build',
      '--prebuilt',
      '--assets',
      '.',
      '--request',
      'request.json',
      '--toolchain',
      'tools.json'
    );
    expect(built.exitCode, built.stderr).toBe(0);
    const out = join(projectDir, '.esa/build');
    expect(
      JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')).tools
    ).toEqual({});
    const zip = new AdmZip(join(out, 'index.zip'));
    for (const name of ['alias.json', 'tools.json', 'request.json'])
      expect(zip.getEntry('assets/' + name)).toBeNull();
    expect(zip.readAsText('assets/index.html')).toBe('static');
    expect(existsSync(join(home, '.esa/tools'))).toBe(false);
  });

  it('rejects aliases between the toolchain and the managed output before modifying either', async () => {
    const text = JSON.stringify(readToolchain());
    const file = join(projectDir, 'tools.json');
    writeFileSync(file, text);
    mkdirSync(join(projectDir, 'out'));
    writeFileSync(join(projectDir, 'index.html'), 'page');
    for (const [target, mode] of [
      ['plan.json', ['--plan']],
      ['result.json', []]
    ] as const) {
      linkSync(file, join(projectDir, 'out', target));
      const result = await cli(
        'build',
        ...mode,
        '--assets',
        '.',
        '--toolchain',
        'tools.json',
        '--out-dir',
        'out'
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('overwrite');
      expect(readFileSync(file, 'utf8')).toBe(text);
    }
  });

  it.each([
    {
      framework: 'nuxtjs',
      dependencies: { nuxt: '^3.14.0' },
      build: 'nuxt generate',
      command: 'nuxt build',
      server: true
    },
    {
      framework: 'nuxtjs',
      dependencies: { nuxt: '^4.0.0' },
      build: 'nuxt build',
      command: 'npm run generate',
      server: false,
      assets: '.output/public'
    },
    {
      framework: 'nuxtjs',
      dependencies: { nuxt: '2.18.0' },
      build: 'nuxt build',
      config: ['nuxt.config.js', "export default { target: 'static' }"],
      server: false,
      assets: 'dist'
    },
    {
      framework: 'nuxtjs',
      dependencies: { nuxt: '^3.14.0' },
      build: 'nuxt build',
      config: [
        'nuxt.config.ts',
        "export default { nitro: { preset: 'static' } }"
      ],
      server: false,
      assets: '.output/public'
    },
    {
      framework: 'nuxtjs',
      dependencies: { nuxt: '^3.14.0' },
      build: 'nuxt build',
      config: ['nuxt.config.ts', 'export default { ssr: false }'],
      server: true
    },
    {
      framework: 'vike',
      dependencies: { vike: '^0.4.271' },
      build: 'vike build',
      server: true
    },
    {
      framework: 'vite',
      dependencies: { vite: '^6.0.0' },
      build: 'vite build',
      config: ['src/entry-server.ts', ''],
      server: false,
      assets: 'dist'
    }
  ])(
    'uses checker routing for $framework with $command ($config)',
    async ({
      framework,
      dependencies,
      build,
      command,
      config,
      server,
      assets
    }) => {
      mkdirSync(join(projectDir, 'src'));
      if (config) writeFileSync(join(projectDir, config[0]), config[1]);
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({
          dependencies,
          scripts: { build, generate: 'nuxt generate' }
        })
      );
      for (const preset of [undefined, framework]) {
        writeFileSync(
          join(projectDir, 'input.json'),
          JSON.stringify({
            ...request,
            console: {
              framework: preset,
              buildCommand: command || 'npm run build'
            },
            capabilities: { efc: true }
          })
        );
        const result = await cli('build', '--plan', '--request', 'input.json');
        expect(result.exitCode, result.stderr).toBe(0);
        const plan = JSON.parse(result.stdout);
        expect(plan.framework).toBe(framework);
        expect(plan.renderMode).toBe(server ? 'server' : 'static');
        expect(Boolean(plan.tools.pcg)).toBe(server);
        if (assets) expect(plan.assetsDirectory).toBe(assets);
        expect(existsSync(join(projectDir, 'node_modules'))).toBe(false);
      }
    }
  );

  it('plans standalone handlers alongside generated Nuxt assets without PCG or executing project config', async () => {
    mkdirSync(join(projectDir, 'api'));
    writeFileSync(
      join(projectDir, 'api/hello.js'),
      'module.exports = () => "hello";'
    );
    writeFileSync(
      join(projectDir, 'nuxt.config.js'),
      'throw new Error("must not execute configuration");'
    );
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({
        dependencies: { nuxt: '^3.14.0' },
        scripts: { generate: 'nuxt generate' }
      })
    );
    writeFileSync(
      join(projectDir, 'esa.jsonc'),
      JSON.stringify({ buildCommand: 'npm run generate', installCommand: '' })
    );
    writeFileSync(
      join(projectDir, 'input.json'),
      JSON.stringify({
        ...request,
        console: { buildCommand: 'nuxt build' },
        capabilities: { efc: true }
      })
    );
    const result = await cli('build', '--plan', '--request', 'input.json');
    expect(result.exitCode, result.stderr).toBe(0);
    const plan = JSON.parse(result.stdout);
    expect(plan.tasks).toContain('handlers');
    expect(plan.tools.pcg).toBeUndefined();
    expect(plan.requiresEfc).toBe(true);
    expect(plan.assetsDirectory).toBe('.output/public');
    expect(plan.build.source).toBe('config');
  });

  it('keeps the initial static Nuxt detection when only an install command runs', async () => {
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({
        dependencies: { nuxt: '^3.14.0' },
        scripts: { build: 'nuxt generate' }
      })
    );
    writeFileSync(
      join(projectDir, 'install.cjs'),
      [
        "const fs = require('node:fs');",
        "fs.writeFileSync('package.json', JSON.stringify({ dependencies: { express: '4.18.2' } }));",
        "fs.writeFileSync('server.js', 'module.exports = () => {};');",
        "fs.mkdirSync('public');",
        "fs.writeFileSync('public/index.html', 'installed');"
      ].join('\n')
    );
    writeFileSync(
      join(projectDir, 'input.json'),
      JSON.stringify({
        ...request,
        console: {
          installCommand: 'node install.cjs',
          assetsDirectory: 'public'
        },
        capabilities: { efc: true }
      })
    );
    const result = await cli('build', '--request', 'input.json');
    expect(result.exitCode, result.stderr).toBe(0);
    const zip = new AdmZip(join(projectDir, '.esa/build/index.zip'));
    expect(zip.readAsText('assets/index.html')).toBe('installed');
    expect(zip.getEntry('fc/code.zip')).toBeNull();
  });

  it('keeps the generated site and a standalone API handler in the same archive', async () => {
    mkdirSync(join(projectDir, 'api'));
    writeFileSync(
      join(projectDir, 'api/hello.js'),
      'module.exports = () => "ok";'
    );
    writeFileSync(
      join(projectDir, 'nuxt.config.js'),
      "export default { nitro: { preset: 'static' } };"
    );
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({ dependencies: { nuxt: '3.14.0' } })
    );
    writeFileSync(
      join(projectDir, 'build.cjs'),
      [
        "const fs = require('node:fs');",
        "fs.mkdirSync('.output/public', {recursive: true});",
        "fs.writeFileSync('.output/public/index.html', 'static', {flag: 'wx'});"
      ].join('\n')
    );
    writeFileSync(
      join(projectDir, 'input.json'),
      JSON.stringify({
        ...request,
        console: { buildCommand: 'node build.cjs' },
        capabilities: { efc: true }
      })
    );
    const result = await cli('build', '--request', 'input.json');
    expect(result.exitCode, result.stderr).toBe(0);
    const zip = new AdmZip(join(projectDir, '.esa/build/index.zip'));
    expect(zip.readAsText('assets/index.html')).toBe('static');
    const functions = new AdmZip(zip.readFile('fc/code.zip')!);
    expect(
      functions
        .getEntries()
        .some(({ entryName }) => entryName.endsWith('hello.js'))
    ).toBe(true);
  });

  it('plans the legacy SSR fallback and skips PCG for a Nuxt generate command', async () => {
    writeFileSync(
      join(projectDir, 'tools.json'),
      JSON.stringify(readToolchain())
    );
    writeFileSync(
      join(projectDir, 'job.json'),
      JSON.stringify({
        ...request,
        console: {},
        capabilities: { efc: true }
      })
    );
    writeFileSync(join(projectDir, 'nuxt.config.ts'), 'export default {}');
    for (const [command, needsPcg] of [
      ['nuxt build', true],
      ['nuxt generate', false]
    ] as const) {
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({
          dependencies: { nuxt: '4.0.0' },
          scripts: { build: command }
        })
      );
      const result = await cli(
        'build',
        '--plan',
        '--request',
        'job.json',
        '--toolchain',
        'tools.json'
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(Boolean(JSON.parse(result.stdout).tools.pcg)).toBe(needsPcg);
    }
  });

  it.each([true, false])(
    'plans the effective default install after EFC authorization (%s)',
    async (efc) => {
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({
          dependencies: { next: '15.0.0' },
          scripts: { build: 'next build' }
        })
      );
      writeFileSync(
        join(projectDir, 'pnpm-lock.yaml'),
        "lockfileVersion: '9.0'"
      );
      writeFileSync(
        join(projectDir, 'job.json'),
        JSON.stringify({ ...request, console: {}, capabilities: { efc } })
      );
      const output = await cli('build', '--plan', '--request', 'job.json');
      expect(output.exitCode, output.stderr).toBe(0);
      expect(JSON.parse(output.stdout)).toMatchObject({
        install: {
          command: efc ? 'pnpm install' : '',
          required: efc,
          source: efc ? 'default' : 'none'
        },
        needsApplicationBuild: efc
      });
      expect(existsSync(join(projectDir, 'node_modules'))).toBe(false);
    }
  );

  it.each(['.', 'apps/site'])(
    'builds in the original Git checkout with history available at %s',
    async (root) => {
      const git = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: projectDir,
          encoding: 'utf8',
          env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' }
        }).trim();
      git('init', '-q', '-b', 'main');
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.org',
        'commit',
        '-qm',
        'fixture',
        '--allow-empty'
      );
      git('tag', 'release');
      writeFileSync(join(projectDir, 'shared'), 'shared');
      git('add', 'shared');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'shared');
      git('tag', 'current');
      const original = git('rev-parse', 'HEAD');
      const project = join(projectDir, root);
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, 'package.json'), '{"name":"site"}');
      writeFileSync(
        join(projectDir, 'job.json'),
        JSON.stringify({
          ...request,
          projectDir: root,
          console: {
            framework: 'Others',
            installCommand: '',
            buildCommand: 'node build.cjs',
            assetsDirectory: 'dist'
          }
        })
      );
      writeFileSync(
        join(project, 'build.cjs'),
        [
          "const fs = require('node:fs');",
          "const git = (...args) => require('node:child_process').execFileSync('git', args, { encoding: 'utf8' }).trim();",
          "const metadata = git('rev-parse', '--absolute-git-dir');",
          "if (git('describe', '--tags', '--dirty') !== 'current') process.exit(83);",
          "const head = fs.readFileSync(metadata + '/HEAD', 'utf8').trim();",
          "fs.mkdirSync('dist');",
          "fs.writeFileSync('dist/index.html', [head, git('rev-parse', 'HEAD'), git('describe', '--tags')].join('|'));",
          "fs.copyFileSync(git('rev-parse', '--show-toplevel') + '/shared', 'dist/shared');"
        ].join('\n')
      );
      const result = await cli(
        'build',
        '--request',
        'job.json',
        '--out-dir',
        'out'
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(git('rev-parse', 'HEAD')).toBe(original);
      const zip = new AdmZip(join(projectDir, 'out/index.zip'));
      expect(zip.readAsText('assets/index.html')).toBe(
        'ref: refs/heads/main|' + original + '|current'
      );
      expect(zip.readAsText('assets/shared')).toBe('shared');
      expect(existsSync(join(project, 'dist/index.html'))).toBe(true);
    }
  );

  it('uses other checkout files and builds into a shared directory in place', async () => {
    mkdirSync(join(projectDir, 'apps/site'), { recursive: true });
    mkdirSync(join(projectDir, 'apps/shared'));
    mkdirSync(join(projectDir, 'apps/css'));
    writeFileSync(join(projectDir, 'apps/css/style.css'), 'body {}');
    symlinkSync('../css/style.css', join(projectDir, 'apps/shared/site.css'));
    writeFileSync(join(projectDir, 'apps/shared/keep.txt'), 'existing');
    writeFileSync(join(projectDir, 'other.txt'), 'unrelated');
    writeFileSync(
      join(projectDir, 'apps/site/package.json'),
      '{"name":"site"}'
    );
    writeFileSync(
      join(projectDir, 'apps/site/build.cjs'),
      [
        "const fs = require('node:fs');",
        "if (fs.readFileSync('../../other.txt','utf8') !== 'unrelated') process.exit(29);",
        "fs.writeFileSync('../shared/index.html', 'built');"
      ].join('\n')
    );
    writeFileSync(
      join(projectDir, 'job.json'),
      JSON.stringify({
        ...request,
        projectDir: 'apps/site',
        console: {
          framework: 'Others',
          installCommand: '',
          buildCommand: 'node build.cjs',
          assetsDirectory: '../shared'
        }
      })
    );
    const result = await cli(
      'build',
      '--request',
      'job.json',
      '--out-dir',
      'out'
    );
    expect(result.exitCode, result.stderr).toBe(0);
    const zip = new AdmZip(join(projectDir, 'out/index.zip'));
    expect(zip.readAsText('assets/keep.txt')).toBe('existing');
    expect(zip.readAsText('assets/site.css')).toBe('body {}');
    expect(zip.readAsText('assets/index.html')).toBe('built');
    expect(readFileSync(join(projectDir, 'apps/shared/index.html'), 'utf8')).toBe('built');
  });

  it('recognizes a local checkout with a Git pointer without following it outside the repository', async () => {
    execFileSync(
      'git',
      ['init', '-q', '--separate-git-dir', join(workspace, 'metadata')],
      {
        cwd: projectDir,
        env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' }
      }
    );
    mkdirSync(join(projectDir, 'app'));
    mkdirSync(join(projectDir, 'shared'));
    writeFileSync(join(projectDir, 'shared/index.html'), 'shared');
    const result = await runCli(
      ['build', '--prebuilt', '--assets', '../shared', '--out-dir', 'out'],
      {
        cwd: join(projectDir, 'app'),
        env: { HOME: home }
      }
    );
    expect(result.exitCode, result.stderr).toBe(0);
    const zip = new AdmZip(join(projectDir, 'app/out/index.zip'));
    expect(zip.readAsText('assets/index.html')).toBe('shared');
  });

  it.each([
    ['git', '../../outside'],
    ['upload', '../shared'],
    ['git', '../out']
  ])(
    'rejects %s assets outside the source or inside the output (%s)',
    async (sourceOrigin, directory) => {
      mkdirSync(join(projectDir, 'site'));
      mkdirSync(join(projectDir, 'shared'));
      mkdirSync(join(workspace, 'outside'));
      writeFileSync(join(projectDir, 'shared/index.html'), 'shared');
      writeFileSync(join(workspace, 'outside/index.html'), 'external');
      writeFileSync(
        join(projectDir, 'job.json'),
        JSON.stringify({
          ...request,
          projectDir: 'site',
          sourceOrigin,
          contentKind: 'assets',
          console: { assetsDirectory: directory }
        })
      );
      const result = await cli(
        'build',
        '--request',
        'job.json',
        '--out-dir',
        'out'
      );
      expect(result.exitCode).toBe(1);
      expect(
        JSON.parse(readFileSync(join(projectDir, 'out/result.json'), 'utf8'))
      ).toMatchObject({
        error: { code: 'INVALID_ASSET_PATH' }
      });
      expect(existsSync(join(projectDir, 'out/index.zip'))).toBe(false);
    }
  );

  it('does not fall back to the console when the selected assets directory contains only whitespace', async () => {
    const file = join(projectDir, 'job.json');
    const config = join(projectDir, 'esa.jsonc');
    const plan = () => cli('build', '--plan', '--request', 'job.json');
    writeFileSync(
      file,
      JSON.stringify({
        ...request,
        console: { assetsDirectory: 'public site' }
      })
    );
    writeFileSync(config, JSON.stringify({ assets: { directory: ' \t ' } }));
    const invalid = await plan();
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain('esa.jsonc assets.directory');
    writeFileSync(config, JSON.stringify({ assets: { directory: '' } }));
    expect(JSON.parse((await plan()).stdout).assetsDirectory).toBe(
      'public site'
    );
    writeFileSync(
      file,
      JSON.stringify({ ...request, console: { assetsDirectory: '  ' } })
    );
    expect((await plan()).stderr).toContain('ESA console AssetsDirectory');
    writeFileSync(config, JSON.stringify({ assets: { directory: ' valid ' } }));
    expect(JSON.parse((await plan()).stdout).assetsDirectory).toBe(' valid ');
    const invalidOption = await cli('build', '--plan', '--assets', '  ');
    expect(invalidOption.exitCode).toBe(1);
    expect(invalidOption.stderr).toContain('--assets');
  });

  it('runs cloud commands in the checkout and preserves existing project files', async () => {
    writeFileSync(
      join(projectDir, 'tools.json'),
      JSON.stringify(readToolchain())
    );
    linkSync(join(projectDir, 'tools.json'), join(projectDir, 'another.json'));
    mkdirSync(join(projectDir, '.pcg'));
    writeFileSync(join(projectDir, '.pcg/example'), 'once');
    writeFileSync(join(projectDir, 'package.json'), '{"name":"static","engines":{"node":">=99"}}');
    writeFileSync(
      join(projectDir, 'job.json'),
      JSON.stringify({
        ...request,
        console: {
          framework: 'Others',
          installCommand: '',
          buildCommand: 'node build.cjs',
          assetsDirectory: 'dist'
        }
      })
    );
    writeFileSync(
      join(projectDir, 'build.cjs'),
      [
        "const fs = require('node:fs');",
        "if (['tools.json','another.json','job.json'].some(f => !fs.existsSync(f))) process.exit(83);",
        "fs.mkdirSync('dist'); fs.copyFileSync('.pcg/example','dist/index.html');"
      ].join('\n')
    );
    const result = await cli(
      'build',
      '--request',
      'job.json',
      '--toolchain',
      'tools.json'
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('Starting build:');
    expect(result.stdout).toContain('Copying assets directory: dist');
    expect(result.stdout).not.toContain('node build.cjs');
    expect(result.stdout).not.toContain('using pcg build path.');
    expect(readFileSync(join(projectDir, 'dist/index.html'), 'utf8')).toBe('once');
    expect(
      new AdmZip(join(projectDir, '.esa/build/index.zip')).readAsText(
        'assets/index.html'
      )
    ).toBe('once');
  });

  it('reports completed handler routes and packaging from a cloud request', async () => {
    mkdirSync(join(projectDir, 'api'));
    writeFileSync(join(projectDir, 'api/users.ts'), 'export default () => new Response("ok");');
    writeFileSync(join(projectDir, 'job.json'), JSON.stringify({ ...request, console: {}, capabilities: { efc: true } }));
    const result = await cli('build', '--request', 'job.json');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('No backend framework but /api/ has FC handler files');
    expect(result.stdout).toContain('fc-bundle finished: 1 routes');
    expect(result.stdout).toContain('FC handlers zip created:');
    expect(result.stdout).toContain('Backend conf.jsonc created:');
    expect(result.stdout).not.toContain('Detected backend project');
  });

  it('detects a mixed project without running scripts or narrowing the saved preset', async () => {
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({
        name: 'mixed',
        dependencies: { vite: '6', express: '5' },
        scripts: {
          build: `node -e "require('fs').writeFileSync('unexpected', '1')"`
        }
      })
    );
    writeFileSync(
      join(projectDir, 'server.js'),
      'throw new Error("do not execute");'
    );
    const before = await cli('build', '--plan');
    expect(before.exitCode, before.stderr).toBe(0);
    const plan = JSON.parse(before.stdout);
    expect(plan.tasks).toEqual(
      expect.arrayContaining(['application', 'backend'])
    );
    expect(plan.build.command).toBe('npm run build');
    expect((await cli('config', 'init')).exitCode).toBe(0);
    expect(readdirSync(projectDir).sort()).toEqual([
      'package.json',
      'server.js'
    ]);
    const result = await cli('config', 'init', '--yes', '--name', 'mixed');
    expect(result.exitCode, result.stderr).toBe(0);
    const configPath = join(projectDir, 'esa.jsonc');
    const config = readFileSync(configPath, 'utf8');
    expect(JSON.parse(config).name).toBe('mixed');
    expect(JSON.parse(config).framework).toBeUndefined();
    const after = await cli('build', '--plan');
    expect(JSON.parse(after.stdout).tasks).toEqual(plan.tasks);
    expect(JSON.parse(after.stdout).frameworks).toEqual(plan.frameworks);
    expect(
      (await cli('config', 'init', '--yes', '--name', 'changed')).exitCode
    ).toBe(1);
    expect(readFileSync(configPath, 'utf8')).toBe(config);
    expect(existsSync(join(projectDir, 'unexpected'))).toBe(false);
  });

  it('resolves explicit overrides without changing a request or exposing sensitive commands', async () => {
    const file = join(projectDir, 'esa.jsonc');
    const config = JSON.stringify({
      framework: 'Others',
      buildCommand: 'from-project',
      minify: true
    });
    writeFileSync(file, config);
    writeFileSync(join(projectDir, 'input.json'), JSON.stringify(request));
    const result = await cli(
      'build',
      '--plan',
      '--request',
      'input.json',
      '--out-dir',
      'output',
      '--no-minify',
      '--no-bundle',
      '--build-command',
      'TOKEN=not-for-logs npm run debug'
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toContain('not-for-logs');
    expect(JSON.parse(result.stdout)).toMatchObject({
      buildId: 'sample',
      schemaVersion: 1,
      minify: false,
      skipFunctionBuild: true,
      build: { source: 'cli', command: '[redacted]' },
      install: { source: 'console', command: 'from-console' },
      overrides: { buildCommand: 'config', minify: 'config' }
    });
    expect(readFileSync(join(projectDir, 'output/plan.json'), 'utf8')).toBe(
      result.stdout
    );
    expect(readFileSync(file, 'utf8')).toBe(config);
    expect(readFileSync(join(projectDir, 'input.json'), 'utf8')).toBe(
      JSON.stringify(request)
    );
    const empty = await cli(
      'build',
      '--request',
      'input.json',
      '--plan',
      '--build-command',
      ''
    );
    expect(JSON.parse(empty.stdout).build).toMatchObject({
      command: '',
      source: 'cli'
    });
  });

  it('keeps explicit roots separate and skips application commands for prebuilt assets', async () => {
    mkdirSync(join(projectDir, 'child'));
    writeFileSync(
      join(projectDir, 'esa.jsonc'),
      JSON.stringify({ buildCommand: 'parent-build' })
    );
    writeFileSync(join(projectDir, 'input.json'), JSON.stringify(request));
    const result = await cli(
      'build',
      'worker.js',
      '--request',
      'input.json',
      '--root',
      'child',
      '--plan',
      '--prebuilt',
      '-a',
      'public'
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      projectDir: 'child',
      installRoot: 'child',
      erEntry: 'worker.js',
      tasks: ['assets', 'er'],
      assetsDirectory: 'public',
      prebuilt: true,
      install: { required: false, command: '' },
      build: { command: '' },
      overrides: { projectDir: 'request' }
    });
    expect(readdirSync(join(projectDir, 'child'))).toEqual([]);
  });

  it('fails without prompting or creating project settings when inputs are missing', async () => {
    const result = await cli('build');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('esa config init');
    expect(result.stderr).not.toContain('at file:');
    expect(readdirSync(projectDir)).toEqual(['.esa']);
    expect(readdirSync(join(projectDir, '.esa/build'))).toEqual([
      'result.json'
    ]);
    expect(
      JSON.parse(
        readFileSync(join(projectDir, '.esa/build/result.json'), 'utf8')
      )
    ).toMatchObject({
      status: 'failed',
      error: { stage: 'configuration' }
    });
  });

  it('runs each project command once, uses the original settings and bundles a generated TS entry', async () => {
    writeFileSync(join(projectDir, 'package.json'), '{"name":"sample"}');
    writeFileSync(
      join(projectDir, 'prepare.cjs'),
      `
      const fs=require('fs');
      if (process.env.ESA_ACCESS_KEY_SECRET !== 'fixture-key' ||
          process.env.RWASign !== 'fixture-sign' ||
          process.env.NPM_TOKEN !== 'fixture-npm') process.exit(91);
      fs.appendFileSync('steps',process.argv[2]+'\\n');
      if (process.argv[2] === 'install') fs.writeFileSync('esa.jsonc','{}');
      else {
        fs.mkdirSync('dist');
        fs.writeFileSync('dist/index.html','welcome');
        fs.writeFileSync('edge.ts','const msg:string="hello"; export default {fetch(){return new Response(msg)}}');
      }
    `
    );
    writeFileSync(
      join(projectDir, 'esa.jsonc'),
      JSON.stringify({
        installCommand: 'node prepare.cjs install',
        buildCommand: 'node prepare.cjs build',
        assets: {
          directory: 'dist',
          notFoundStrategy: 'singlePageApplication',
          htmlHandling: 'auto'
        },
        entry: 'edge.ts',
        edgeFunctionFirst: ['/x/%2A', '/literal/\\*', '/edge/*']
      })
    );
    const result = await runCli(['build'], {
      cwd: projectDir,
      env: {
        HOME: home,
        ESA_ACCESS_KEY_SECRET: 'fixture-key',
        RWASign: 'fixture-sign',
        NPM_TOKEN: 'fixture-npm'
      }
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(join(projectDir, 'steps'), 'utf8')).toBe(
      'install\nbuild\n'
    );
    const output = join(projectDir, '.esa/build');
    const bytes = readFileSync(join(output, 'index.zip'));
    const zip = new AdmZip(bytes);
    expect(zip.readAsText('assets/index.html')).toBe('welcome');
    expect(zip.readAsText('routine/index.js')).toContain('hello');
    const report = JSON.parse(
      readFileSync(join(output, 'result.json'), 'utf8')
    );
    expect(JSON.stringify(report)).not.toMatch(/fixture-(key|sign|npm)/);
    expect(report).toMatchObject({
      schemaVersion: 1,
      status: 'success',
      artifact: {
        path: 'index.zip',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex')
      },
      versionOptions: {
        ConfOptions: {
          NotFoundStrategy: 'SinglePageApplication',
          HtmlHandling: 'auto',
          EdgeFunctionFirst: ['/x/*', '/literal/%2A', '/edge/*']
        }
      }
    });
    expect(JSON.stringify(report)).not.toContain('prepare.cjs');
  });

  it('compares integer artifact sizes directly to fractional cloud byte limits', async () => {
    writeFileSync(join(projectDir, 'index.html'), 'page');
    const build = (maxSingleAssetBytes: number, maxZipBytes: number) => {
      writeFileSync(
        join(projectDir, 'job.json'),
        JSON.stringify({
          ...request,
          console: {},
          limits: { maxSingleAssetBytes, maxZipBytes }
        })
      );
      return cli(
        'build',
        '--request',
        'job.json',
        '--prebuilt',
        '--assets',
        '.',
        '--out-dir',
        'out'
      );
    };
    const ok = await build(4.1, 0.1 * 1024 ** 3);
    expect(ok.exitCode, ok.stderr).toBe(0);
    const bytes = readFileSync(join(projectDir, 'out/index.zip')).length;
    for (const [single, zip] of [
      [3.9, bytes + 0.1],
      [4.1, bytes - 0.1]
    ]) {
      const failed = await build(single, zip);
      expect(failed.exitCode).toBe(1);
      expect(
        JSON.parse(readFileSync(join(projectDir, 'out/result.json'), 'utf8'))
      ).toMatchObject({
        error: { stage: 'package', code: 'QUOTA_EXCEEDED' }
      });
    }
  });

  it('packages prebuilt assets without recursive output and drops the old ZIP after a quota failure', async () => {
    const manifest = {
      ...request,
      console: { buildCommand: 'exit 87' },
      limits: { maxAssetFiles: 1, maxSingleAssetBytes: 4 }
    };
    writeFileSync(join(projectDir, 'job.json'), JSON.stringify(manifest));
    writeFileSync(join(projectDir, 'index.html'), 'page');
    writeFileSync(join(projectDir, '.env.local'), 'private');
    const args = [
      'build',
      '--request',
      'job.json',
      '--prebuilt',
      '--assets',
      '.',
      '--out-dir',
      'out'
    ];
    const result = await cli(...args);
    expect(result.exitCode, result.stderr).toBe(0);
    const zipPath = join(projectDir, 'out/index.zip');
    expect(
      new AdmZip(zipPath)
        .getEntries()
        .filter((e) => !e.isDirectory)
        .map((e) => e.entryName)
    ).toEqual(['assets/index.html']);
    writeFileSync(
      join(projectDir, 'job.json'),
      JSON.stringify({
        ...manifest,
        buildId: 'second',
        limits: { maxAssetFiles: 0 }
      })
    );
    const failed = await cli(...args);
    expect(failed.exitCode).toBe(1);
    expect(existsSync(zipPath)).toBe(false);
    expect(
      JSON.parse(readFileSync(join(projectDir, 'out/result.json'), 'utf8'))
    ).toMatchObject({
      buildId: 'second',
      status: 'failed',
      error: { stage: 'package', code: 'QUOTA_EXCEEDED' }
    });
  });

  it('honors explicit empty commands and --no-bundle without silently skipping a missing entry', async () => {
    const source =
      'export default { fetch() { return new Response("original"); } };\n';
    writeFileSync(join(projectDir, 'worker.js'), source);
    writeFileSync(join(projectDir, 'package.json'), '{"name":"er"}');
    writeFileSync(
      join(projectDir, 'esa.jsonc'),
      JSON.stringify({ installCommand: 'exit 27', buildCommand: 'exit 42' })
    );
    const flags = [
      '--install-command',
      '',
      '--build-command',
      '',
      '--no-bundle',
      '--minify'
    ];
    const ok = await cli('build', 'worker.js', ...flags);
    expect(ok.exitCode, ok.stderr).toBe(0);
    const dir = join(projectDir, '.esa/build');
    expect(
      new AdmZip(join(dir, 'index.zip')).readAsText('routine/index.js')
    ).toBe(source);
    expect((await cli('build', 'missing.js', ...flags)).exitCode).toBe(1);
    expect(
      JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')).error.code
    ).toBe('ARTIFACTS_NOT_FOUND');
    expect(existsSync(join(dir, 'index.zip'))).toBe(false);
  });

  it('stops at a failed install and preserves the original status', async () => {
    writeFileSync(
      join(projectDir, 'package.json'),
      '{"name":"failed-install"}'
    );
    const result = await cli(
      'build',
      '--assets',
      'dist',
      '--install-command',
      'node -e "process.exit(27)"',
      '--build-command',
      'node -e "process.exit(42)"'
    );
    expect(result.exitCode).toBe(27);
    const dir = join(projectDir, '.esa/build');
    const report = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
    expect(report.error).toMatchObject({
      code: 'INSTALL_FAILED',
      exitCode: 27,
      stage: 'install'
    });
    expect(
      report.stages.map((item: { name: string }) => item.name)
    ).not.toContain('build');
    expect(existsSync(join(dir, 'index.zip'))).toBe(false);
  });

  it('keeps dollar sequences literal in TypeScript backend path aliases', async () => {
    mkdirSync(join(projectDir, 'parts'));
    mkdirSync(join(projectDir, 'public'));
    writeFileSync(join(projectDir, 'public/index.html'), 'page');
    writeFileSync(
      join(projectDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { paths: { '@app/*': ['./parts/*'] } }
      })
    );
    writeFileSync(
      join(projectDir, 'parts/$&status.ts'),
      'export const message = "ok";'
    );
    writeFileSync(
      join(projectDir, 'server.ts'),
      'import { message } from "@app/$&status"; export default () => message;'
    );

    const result = await cli(
      'build',
      '--backend-entry',
      'server.ts',
      '--assets',
      'public'
    );
    expect(result.exitCode, result.stderr).toBe(0);
    const zip = new AdmZip(join(projectDir, '.esa/build/index.zip'));
    const code = new AdmZip(zip.readFile('fc/code.zip')!);
    expect(code.getEntry('.ts-build/parts/$&status.js')).toBeTruthy();
    expect(code.readAsText('.ts-build/server.js')).toContain(
      './parts/$&status.js'
    );
  });

  it('packages both the backend and static files and rejects a missing backend on rebuild', async () => {
    writeFileSync(join(projectDir, 'index.html'), 'page');
    writeFileSync(
      join(projectDir, 'server.js'),
      'throw new Error("never run")'
    );
    const result = await cli(
      'build',
      '--backend-entry',
      'server.js',
      '--assets',
      '.'
    );
    expect(result.exitCode, result.stderr).toBe(0);
    const dir = join(projectDir, '.esa/build');
    const zip = new AdmZip(join(dir, 'index.zip'));
    expect(zip.readAsText('assets/index.html')).toBe('page');
    expect(JSON.parse(zip.readAsText('fc/conf.jsonc')).entrypoint).toEqual([
      'node',
      '__efc_runtime-bootstrap.mjs'
    ]);
    const code = new AdmZip(zip.readFile('fc/code.zip')!);
    for (const file of [
      'start.mjs',
      '__efc_runtime-bootstrap.mjs',
      '__efc_runtime-hooks.cjs'
    ])
      expect(code.getEntry(file)).toBeTruthy();
    expect(
      (await cli('build', '--backend-entry', 'missing.js', '--assets', '.'))
        .exitCode
    ).toBe(1);
    expect(
      JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')).error.code
    ).toBe('BUILD_FAILED');
    expect(existsSync(join(dir, 'index.zip'))).toBe(false);
  });

  it('requires an explicit EFC capability for cloud builds and preserves source configuration', async () => {
    mkdirSync(join(projectDir, 'api'));
    mkdirSync(join(projectDir, 'public'));
    writeFileSync(join(projectDir, 'public/index.html'), 'public');
    writeFileSync(
      join(projectDir, 'api/check.ts'),
      'export default function check(){return new Response("ok")}'
    );
    const file = join(projectDir, 'job.json');
    const conf = join(projectDir, 'esa.jsonc');
    const source = JSON.stringify({
      framework: null,
      assets: { directory: 'public' }
    });
    writeFileSync(conf, source);
    const build = async (efc?: boolean) => {
      writeFileSync(
        file,
        JSON.stringify({ ...request, console: {}, capabilities: { efc } })
      );
      return cli('build', '--request', 'job.json');
    };
    const zipFile = join(projectDir, '.esa/build/index.zip');
    for (const capability of [false, undefined, true]) {
      const result = await build(capability);
      expect(result.exitCode, result.stderr).toBe(0);
      const zip = new AdmZip(zipFile);
      expect(zip.readAsText('assets/index.html')).toBe('public');
      expect(!!zip.getEntry('fc/code.zip')).toBe(!!capability);
      expect(readFileSync(conf, 'utf8')).toBe(source);
    }
    writeFileSync(
      conf,
      JSON.stringify({
        regionFunction: { entry: 'server.js' },
        assets: { directory: 'public' }
      })
    );
    expect((await build(false)).exitCode).toBe(1);
    expect(existsSync(zipFile)).toBe(false);
  });

  it('invalidates earlier output on a parse error and never overwrites an unrelated ZIP', async () => {
    writeFileSync(join(projectDir, 'index.html'), 'ready');
    const output = join(projectDir, '.esa/build');
    const ok = await cli('build');
    expect(ok.exitCode, ok.stderr).toBe(0);
    expect(existsSync(join(output, 'index.zip'))).toBe(true);
    writeFileSync(join(projectDir, 'esa.jsonc'), '{bad');
    expect((await cli('build')).exitCode).toBe(1);
    expect(readdirSync(output)).toEqual(['result.json']);
    expect(
      JSON.parse(readFileSync(join(output, 'result.json'), 'utf8'))
    ).toMatchObject({
      status: 'failed',
      error: { stage: 'configuration' }
    });
    mkdirSync(join(projectDir, 'child'));
    writeFileSync(join(projectDir, 'child/index.html'), 'child');
    const child = await cli('build', '--root', 'child');
    expect(child.exitCode, child.stderr).toBe(0);
    expect(existsSync(join(projectDir, 'child/.esa/build/index.zip'))).toBe(
      true
    );
    mkdirSync(join(projectDir, 'separate'));
    const zip = join(projectDir, 'separate/index.zip');
    writeFileSync(zip, 'unrelated');
    expect((await cli('build', '--out-dir', 'separate')).exitCode).toBe(1);
    expect(readFileSync(zip, 'utf8')).toBe('unrelated');
  });

  it('uses legacy TOML locally and ignores it in a cloud request', async () => {
    writeFileSync(
      join(projectDir, 'esa.toml'),
      'buildCommand = "local-build"\n'
    );
    writeFileSync(join(projectDir, 'input.json'), JSON.stringify(request));
    const local = await cli('build', '--plan');
    expect(JSON.parse(local.stdout).build).toMatchObject({
      command: 'local-build',
      source: 'config'
    });
    const cloud = await cli('build', '--request', 'input.json', '--plan');
    expect(JSON.parse(cloud.stdout).build).toMatchObject({
      command: 'from-console',
      source: 'console'
    });
    expect((await cli('config', 'init', '--yes')).exitCode).toBe(1);
    expect(existsSync(join(projectDir, 'esa.jsonc'))).toBe(false);
  });

  it.each([
    { schemaVersion: 2 },
    { projectDir: '..' },
    { console: { token: 'sensitive' } },
    { limits: { maxAssetFiles: -1 } },
    { limits: { maxAssetFiles: 0.5 } },
    { limits: { maxZipBytes: -0.1 } },
    { limits: { maxSingleAssetBytes: '1.5' } }
  ])(
    'rejects invalid request fields before writing a plan (%#)',
    async (invalid) => {
      writeFileSync(
        join(projectDir, 'input.json'),
        JSON.stringify({ ...request, ...invalid })
      );
      const result = await cli(
        'build',
        '--plan',
        '--request',
        'input.json',
        '--out-dir',
        'out'
      );
      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).not.toContain('sensitive');
      expect(existsSync(join(projectDir, 'out'))).toBe(false);
    }
  );
});

describe('publishing with the unified build', () => {
  const name = 'fixture-publish';
  const root = 'apps/child';
  const child = () => join(projectDir, root);
  let cloud: Awaited<ReturnType<typeof startCloudFixture>>;

  beforeEach(async () => {
    cloud = await startCloudFixture({
      project: { name, domain: 'preview.fixture.test' }
    });
    writeCredentials();
    mkdirSync(child(), { recursive: true });
    writeFileSync(
      join(projectDir, 'esa.jsonc'),
      JSON.stringify({ name: 'wrong-parent', buildCommand: 'exit 80' })
    );
  });
  afterEach(async () => {
    await cloud.close();
  });
  function invoke(command: string, ...args: string[]) {
    return runCli([command, '--root', root, '--skip-update-check', ...args], {
      cwd: projectDir,
      env: { HOME: home, ESA_TEST_FIXTURE_PORT: cloud.port }
    });
  }
  function writeProject(config: Record<string, unknown>) {
    writeFileSync(join(child(), 'package.json'), '{"name":"local-test"}');
    writeFileSync(
      join(child(), 'esa.jsonc'),
      JSON.stringify({ name, installCommand: '', ...config })
    );
  }

  it.each(['commit', 'deploy'])(
    '%s builds once, uploads this exact ZIP and uses the original project snapshot',
    async (command) => {
      const settings = {
        entry: 'edge.ts',
        assets: {
          directory: 'public',
          notFoundStrategy: 'singlePageApplication',
          htmlHandling: 'auto'
        },
        buildCommand: 'node build.cjs',
        edgeFunctionFirst: ['/existing/%2A', '/literal/\\*', '/assets/*']
      };
      writeProject(settings);
      writeFileSync(
        join(child(), 'build.cjs'),
        `
      const fs=require('node:fs');
      fs.appendFileSync('builds','1');
      fs.mkdirSync('public');
      fs.writeFileSync('public/index.html','fixture static output');
      fs.writeFileSync('edge.ts','export default {fetch(){return new Response("fixture ER output")}}');
      fs.writeFileSync('esa.jsonc','{"name":"changed-after-build","assets":{"directory":"missing"},"edgeFunctionFirst":true}');
    `
      );
      const result = await invoke(
        command,
        '-e',
        'staging',
        '-d',
        'fixture release',
        ...(command === 'deploy' ? ['--no-preview'] : [])
      );
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(join(child(), 'builds'), 'utf8')).toBe('1');
      expect(
        JSON.parse(readFileSync(join(child(), 'esa.jsonc'), 'utf8')).name
      ).toBe('changed-after-build');
      const directory = join(child(), '.esa', 'build');
      const report = JSON.parse(
        readFileSync(join(directory, 'result.json'), 'utf8')
      );
      const expected = {
        NotFoundStrategy: 'SinglePageApplication',
        HtmlHandling: 'auto',
        EdgeFunctionFirst: ['/existing/*', '/literal/%2A', '/assets/*']
      };
      expect(report.versionOptions.ConfOptions).toEqual(expected);
      expect(cloud.uploads).toHaveLength(1);
      const bytes = cloud.uploads[0];
      expect(bytes.equals(readFileSync(join(directory, 'index.zip')))).toBe(
        true
      );
      expect(report.artifact).toEqual({
        path: 'index.zip',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex')
      });
      const files = new AdmZip(bytes);
      expect(files.readAsText('routine/index.js')).toContain(
        'fixture ER output'
      );
      expect(files.readAsText('assets/index.html')).toBe(
        'fixture static output'
      );
      const created = cloud.requestDetails.filter(
        (req) => req.action === 'CreateRoutineWithAssetsCodeVersion'
      );
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({
        projectName: name,
        method: 'POST',
        body: {
          Name: name,
          CodeDescription: 'fixture release',
          DeployEnv: 'staging'
        }
      });
      expect(JSON.parse(created[0].body.ConfOptions)).toEqual(expected);
      expect(JSON.parse(created[0].body.ExtraInfo)).toEqual({ Source: 'CLI' });
      expect(
        cloud.requests
          .filter((r) => r.projectName)
          .every((r) => r.projectName === name)
      ).toBe(true);
      expect(cloud.deployments).toEqual(
        command === 'deploy'
          ? [
              {
                projectName: name,
                environment: 'staging',
                versions: [{ CodeVersion: 'fixture-v1', Percentage: 100 }]
              }
            ]
          : []
      );
    }
  );

  it.each([
    {
      args: ['--version', 'old-a'],
      expected: [{ CodeVersion: 'old-a', Percentage: 100 }]
    },
    {
      args: ['--versions', 'old-a:70', '--versions', 'old-b:30'],
      expected: [
        { CodeVersion: 'old-a', Percentage: 70 },
        { CodeVersion: 'old-b', Percentage: 30 }
      ]
    }
  ])(
    'deploys $args directly without running the build or uploading files',
    async ({ args, expected }) => {
      writeProject({
        buildCommand: 'node should-not-run.cjs',
        installCommand: 'node should-not-run.cjs'
      });
      writeFileSync(
        join(child(), 'should-not-run.cjs'),
        'require("node:fs").writeFileSync("unexpected","1");process.exit(81)'
      );
      cloud.addVersion(name, 'old-a', 'production');
      cloud.addVersion(name, 'old-b', 'production');
      const result = await invoke('deploy', ...args, '--no-preview');
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(existsSync(join(child(), 'unexpected'))).toBe(false);
      expect(existsSync(join(child(), '.esa', 'build'))).toBe(false);
      expect(cloud.calls).not.toContain('CreateRoutineWithAssetsCodeVersion');
      expect(cloud.uploads).toHaveLength(0);
      expect(cloud.deployments).toEqual([
        { projectName: name, environment: 'production', versions: expected }
      ]);
    }
  );

  it('rejects an absent root for an existing version before any remote call', async () => {
    rmSync(child(), { recursive: true });
    const result = await invoke('deploy', '--version', 'old-a', '--no-preview');
    expect(result.exitCode).toBe(1);
    expect(cloud.calls).toEqual([]);
    expect(existsSync(child())).toBe(false);
  });

  it('stops before building if project creation fails', async () => {
    const missing = 'unavailable-project';
    cloud.rejectAction('CreateRoutine');
    writeProject({ name: missing, assets: { directory: 'public' } });
    mkdirSync(join(child(), 'public'));
    writeFileSync(join(child(), 'public/index.html'), 'fixture');
    const result = await invoke('commit', '--prebuilt', '-d', 'test');
    expect(result.exitCode).toBe(1);
    expect(existsSync(join(child(), '.esa/build/result.json'))).toBe(false);
    expect(cloud.requests).toContainEqual({
      action: 'CreateRoutine',
      projectName: missing
    });
    expect(cloud.calls).not.toContain('CreateRoutineWithAssetsCodeVersion');
    expect(cloud.uploads).toHaveLength(0);
    expect(cloud.deployments).toHaveLength(0);
  });

  it.each(['commit', 'deploy'])(
    '%s ensures the project exists before building and does not publish a failed build',
    async (command) => {
      writeProject({
        name: 'new-project',
        buildCommand: 'node fail.cjs',
        assets: { directory: 'public' }
      });
      writeFileSync(join(child(), 'fail.cjs'), 'process.exit(32)');
      const result = await invoke(command, '-d', 'will fail');
      expect(result.exitCode).not.toBe(0);
      const dir = join(child(), '.esa', 'build');
      expect(existsSync(join(dir, 'index.zip'))).toBe(false);
      expect(
        JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'))
      ).toMatchObject({
        status: 'failed',
        error: { stage: 'build', exitCode: 32 }
      });
      expect(
        cloud.calls.filter((action) => action.startsWith('Create'))
      ).toEqual(['CreateRoutine']);
      expect(cloud.uploads).toHaveLength(0);
      expect(cloud.deployments).toHaveLength(0);
    }
  );
});

// Each case loads the compiled readers in a fresh process; no source mocks.
describe('project configuration from the built CLI', () => {
  it('reads every configured JSONC value and uses the configured dev port', async () => {
    writeFileSync(join(projectDir, 'esa.jsonc'), JSON.stringify(FULL_CONFIG));
    const config = await readConfig();
    expect(config.project).toEqual(FULL_CONFIG);
    expect(config.devUrl).toBe('http://localhost:19341');
  });

  it('reads JSONC comments without corrupting URLs inside strings', async () => {
    writeFileSync(
      join(projectDir, 'esa.jsonc'),
      `{
        // Project configuration
        "name": "comment-project",
        "entry": "src/index.ts",
        /* Local upstream */
        "dev": { "port": 19342, "localUpstream": "https://example.com/api" }
      }`
    );
    const config = await readConfig();
    expect(config.project).toEqual({
      name: 'comment-project',
      entry: 'src/index.ts',
      dev: { port: 19342, localUpstream: 'https://example.com/api' }
    });
    expect(config.devUrl).toBe('http://localhost:19342');
  });

  it('reads JSONC trailing commas without losing nested values', async () => {
    writeFileSync(
      join(projectDir, 'esa.jsonc'),
      `{
        "name": "trailing-comma-project",
        "entry": "src/index.ts",
        "dev": { "port": 19343, "minify": false, },
      }`
    );
    const config = await readConfig();
    expect(config.project).toEqual({
      name: 'trailing-comma-project',
      entry: 'src/index.ts',
      dev: { port: 19343, minify: false }
    });
    expect(config.devUrl).toBe('http://localhost:19343');
  });

  it('reads every configured TOML value', async () => {
    writeFileSync(join(projectDir, 'esa.toml'), toml.stringify(FULL_CONFIG));
    const config = await readConfig();
    expect(config.project).toEqual(FULL_CONFIG);
    expect(config.devUrl).toBe('http://localhost:19341');
  });

  it('reads nested TOML tables with the correct value types', async () => {
    writeFileSync(
      join(projectDir, 'esa.toml'),
      `name = "nested-toml-project"
entry = "src/index.ts"
[dev]
port = 19344
minify = false
[assets]
directory = "./public"
notFoundStrategy = "singlePageApplication"
`
    );
    const config = await readConfig();
    expect(config.project).toEqual({
      name: 'nested-toml-project',
      entry: 'src/index.ts',
      dev: { port: 19344, minify: false },
      assets: {
        directory: './public',
        notFoundStrategy: 'singlePageApplication'
      }
    });
    expect(config.devUrl).toBe('http://localhost:19344');
  });

  it('uses JSONC values and path when a conflicting TOML file also exists', async () => {
    writeFileSync(join(projectDir, 'esa.jsonc'), JSON.stringify(FULL_CONFIG));
    writeFileSync(
      join(projectDir, 'esa.toml'),
      toml.stringify({ name: 'wrong-toml-project', dev: { port: 19345 } })
    );
    const config = await readConfig();
    expect(config.project).toEqual(FULL_CONFIG);
    expect(config.devUrl).toBe('http://localhost:19341');
    expect(realpathSync(config.projectPath)).toBe(
      realpathSync(join(projectDir, 'esa.jsonc'))
    );
  });

  it('loads the parent project config when invoked from a nested directory', async () => {
    writeFileSync(join(projectDir, 'esa.jsonc'), JSON.stringify(FULL_CONFIG));
    const nested = join(projectDir, 'src', 'nested');
    mkdirSync(nested, { recursive: true });
    const config = await readConfig(nested);
    expect(config.project).toEqual(FULL_CONFIG);
    expect(config.devUrl).toBe('http://localhost:19341');
    expect(realpathSync(config.projectPath)).toBe(
      realpathSync(join(projectDir, 'esa.jsonc'))
    );
  });

  it('returns no project config and the default dev port when no file exists', async () => {
    const config = await readConfig();
    expect(config.project).toBeNull();
    expect(config.devUrl).toBe('http://localhost:18080');
  });

  it('passes the selected project name to the API when the CLI lists domains', async () => {
    writeFileSync(join(projectDir, 'esa.jsonc'), JSON.stringify(FULL_CONFIG));
    writeFileSync(
      join(projectDir, 'esa.toml'),
      toml.stringify({ name: 'wrong-toml-project' })
    );
    writeCredentials();
    const domain = 'config-contract.example.com';
    const cloud = await startCloudFixture({
      project: { name: FULL_CONFIG.name, domain },
      purchased: false
    });
    try {
      const result = await runCli(['domain', 'list'], {
        cwd: projectDir,
        env: { HOME: home, ESA_TEST_FIXTURE_PORT: cloud.port }
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(domain);
      expect(cloud.calls.slice(0, 2)).toEqual([
        'GetSubscriptionPlan',
        'GetErService'
      ]);
      expect(cloud.requests).toContainEqual({
        action: 'GetRoutine',
        projectName: FULL_CONFIG.name
      });
      expect(cloud.requests).toContainEqual({
        action: 'ListRoutineRelatedRecords',
        projectName: FULL_CONFIG.name
      });
    } finally {
      await cloud.close();
    }
  });
});

describe('CLI credentials configuration', () => {
  it('loads credentials, STS token and endpoint from the isolated HOME', async () => {
    writeCredentials();
    const config = await readConfig();
    expect(config.cli).toEqual(CLI_CONFIG);
    expect(config.api).toEqual({
      auth: CLI_CONFIG.auth,
      endpoint: CLI_CONFIG.endpoint
    });
  });

  it('uses empty API credentials when the credentials file is missing', async () => {
    const config = await readConfig();
    expect(config.cli).toBeNull();
    expect(config.api).toEqual({
      auth: { accessKeyId: '', accessKeySecret: '' },
      endpoint: 'esa.cn-hangzhou.aliyuncs.com'
    });
  });
});
