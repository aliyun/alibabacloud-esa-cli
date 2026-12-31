import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import {
  compileRuntimeModules,
  selectFcJsEntriesForCompilation
} from '../../src/build/node/compile';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'esa-ts-imports-')));
  mkdirSync(join(root, 'lib'));
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { module: 'NodeNext', target: 'ES2022' }
    })
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      type: 'module',
      imports: {
        '#value': './lib/value.js',
        '#lib/*': './lib/*.js',
        '#dual': { import: './lib/value.js', require: './lib/value.cjs' },
        '#remote/*': 'dependency/*'
      }
    })
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each([
  ['server.ts', "export { value } from '#value'", 'value.ts'],
  ['server.ts', "export const read = () => import('#lib/value')", 'value.ts'],
  ['handler.js', "export { value } from '#dual'", 'value.ts'],
  ['server.cts', "module.exports = require('#dual')", 'value.cts'],
  [
    'server.ts',
    "import dep = require('#dual'); export const value = dep.value",
    'value.cts'
  ]
])('resolves the runtime source of %s with %s', (file, code, dependency) => {
  const source = join(root, file);
  const helper = join(root, 'lib', dependency);
  writeFileSync(source, code);
  writeFileSync(helper, 'export const value: string = "ok"');
  if (file.endsWith('.js')) {
    expect(selectFcJsEntriesForCompilation(root, [source])).toEqual([source]);
  }
  const result = compileRuntimeModules({
    rootDir: root,
    entries: [source],
    preserveJavaScriptResolution: true
  });
  try {
    expect(result.outputs.get(helper)).toBe(
      join(result.runtimeRoot, 'lib', dependency.replace(/ts$/, 'js'))
    );
    expect(readFileSync(result.outputs.get(helper)!, 'utf8')).toContain('ok');
  } finally {
    result.cleanup();
  }
});

it('leaves existing JavaScript and external package aliases to Node', () => {
  const source = join(root, 'server.ts');
  writeFileSync(
    source,
    "export { value } from '#value'; export { other } from '#remote/other'"
  );
  writeFileSync(join(root, 'lib/value.js'), 'export const value = "existing"');
  const result = compileRuntimeModules({ rootDir: root, entries: [source] });
  try {
    const code = readFileSync(result.outputs.get(source)!, 'utf8');
    expect(code).toContain('#value');
    expect(code).toContain('#remote/other');
    expect(result.outputs.size).toBe(1);
  } finally {
    result.cleanup();
  }
});

it('keeps every runtime branch of a package import and never compiles the types branch', () => {
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      type: 'module',
      imports: {
        '#x': {
          types: './lib/types.ts',
          'node-addons': './lib/native.js',
          'module-sync': './lib/sync.js',
          default: './lib/fallback.js'
        }
      }
    })
  );
  const source = join(root, 'index.ts');
  writeFileSync(source, "export { default } from '#x'");
  for (const name of ['types', 'sync', 'native', 'fallback']) {
    writeFileSync(join(root, 'lib', name + '.ts'), "export default 'ts'");
  }
  writeFileSync(join(root, 'lib/native.js'), "export default 'existing'");
  const result = compileRuntimeModules({ rootDir: root, entries: [source] });
  try {
    expect(readFileSync(result.outputs.get(source)!, 'utf8')).toContain('#x');
    expect([...result.outputs.keys()].sort()).toEqual(
      [source, join(root, 'lib/fallback.ts'), join(root, 'lib/sync.ts')].sort()
    );
    expect(
      readFileSync(join(result.runtimeRoot, 'lib/native.js'), 'utf8')
    ).toContain('existing');
  } finally {
    result.cleanup();
  }
});

it('does not compile a JavaScript handler just because a parameter shadows a loader', () => {
  const source = join(root, 'index.js');
  writeFileSync(
    source,
    `import {createRequire} from 'node:module';
    const load=createRequire(import.meta.url);
    function local(load) { return load('./asset') }
    export default local(x => x);`
  );
  writeFileSync(join(root, 'asset.ts'), 'export const asset = 1');
  expect(selectFcJsEntriesForCompilation(root, [source])).toEqual([]);
});

function runCompiled(file: string, code: string) {
  const source = join(root, file);
  writeFileSync(source, code);
  if (file.endsWith('.js')) {
    expect(selectFcJsEntriesForCompilation(root, [source])).toEqual([source]);
  }
  const result = compileRuntimeModules({
    rootDir: root,
    entries: [source],
    preserveJavaScriptResolution: true
  });
  const entry = result.outputs.get(source)!;
  expect(
    execFileSync(process.execPath, [entry], { encoding: 'utf8' }).trim()
  ).toBe('ok');
  return { ...result, entry };
}

it.each(['index.js', 'index.ts'])(
  'follows package imports from %s through existing JS to local TS',
  (file) => {
    const helper = "export { value } from './leaf.js'";
    writeFileSync(join(root, 'lib/value.js'), helper);
    writeFileSync(join(root, 'lib/value.ts'), "throw new Error('unused')");
    writeFileSync(
      join(root, 'lib/leaf.ts'),
      "export const value: string = 'ok'"
    );
    const { entry } = runCompiled(
      file,
      "import { value } from '#value'; console.log(value)"
    );
    expect(readFileSync(entry, 'utf8')).toContain('#value');
    expect(readFileSync(join(root, 'lib/value.js'), 'utf8')).toBe(helper);
    expect(existsSync(join(root, 'lib/leaf.js'))).toBe(false);
  }
);

it.each([
  [
    'index.ts',
    "import {createRequire} from 'node:module'; const load=createRequire(import.meta.url); console.log(load('./lib/value.cjs').value)"
  ],
  [
    'index.js',
    "import {createRequire as make} from 'module'; console.log(make(import.meta.url)('#dual').value)"
  ],
  [
    'index.js',
    "import * as Module from 'node:module'; const load=Module.createRequire(import.meta.url); console.log(load(load.resolve('./lib/value.cjs')).value)"
  ]
])('follows a static local createRequire in %s with %s', (file, code) => {
  writeFileSync(
    join(root, 'lib/value.cts'),
    "export const value: string = 'ok'"
  );
  runCompiled(file, code);
});

it.each([
  "import {createRequire} from 'node:module'; const load=createRequire('/other/index.js');",
  "import {createRequire} from 'local-module'; const load=createRequire(import.meta.url);",
  "import {createRequire} from 'node:module'; let load=createRequire(import.meta.url);",
  "import {createRequire as make} from 'node:module'; function f(make) { const load=make(import.meta.url);load('./asset.js') } const load=f;"
])('leaves unrelated loaders alone: %s', (code) => {
  const entry = join(root, 'index.js');
  writeFileSync(entry, code + "load('./asset.js')");
  writeFileSync(join(root, 'asset.ts'), 'export const asset = 1');
  expect(selectFcJsEntriesForCompilation(root, [entry])).toEqual([]);
});

function configureOutputImports() {
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { module: 'NodeNext', rootDir: '.', outDir: 'dist' }
    })
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      type: 'module',
      imports: { '#lib/*': './dist/lib/*.js' }
    })
  );
  writeFileSync(
    join(root, 'lib/value.ts'),
    "export { value } from './leaf.js'"
  );
  writeFileSync(join(root, 'lib/leaf.ts'), "export const value: string = 'ok'");
}

it.each(['index.js', 'index.ts'])(
  'maps an imports target under the explicit outDir for %s without writing into it',
  (file) => {
    configureOutputImports();
    const { entry, runtimeRoot } = runCompiled(
      file,
      "import { value } from '#lib/value'; console.log(value)"
    );
    expect(readFileSync(entry, 'utf8')).toContain('#lib/value');
    expect(existsSync(join(runtimeRoot, 'dist/lib/value.js'))).toBe(true);
    expect(existsSync(join(root, 'dist'))).toBe(false);
  }
);

it('keeps user-built package imports in the outDir intact', () => {
  configureOutputImports();
  const file = join(root, 'dist/lib/value.js');
  mkdirSync(join(root, 'dist/lib'), { recursive: true });
  const code = "export const value = 'ok'";
  writeFileSync(file, code);
  writeFileSync(join(root, 'lib/value.ts'), "throw new Error('unused')");
  const { runtimeRoot } = runCompiled(
    'index.ts',
    "import { value } from '#lib/value'; console.log(value)"
  );
  expect(readFileSync(file, 'utf8')).toBe(code);
  expect(readFileSync(join(runtimeRoot, 'dist/lib/value.js'), 'utf8')).toBe(
    code
  );
});

it('retains compiler-generated import-equals calls with pre-ES2015 targets', () => {
  writeFileSync(
    join(root, 'tsconfig.json'),
    '{"compilerOptions":{"module":"NodeNext","target":"ES5"}}'
  );
  writeFileSync(join(root, 'lib/value.cts'), "export const value = 'ok'");
  runCompiled(
    'index.ts',
    "import dep = require('#dual'); console.log(dep.value)"
  );
});

it('does not rebase a local binding named require onto the current file', () => {
  const source = join(root, 'index.js');
  writeFileSync(
    source,
    "import {createRequire} from 'node:module'; const require=createRequire('/other/base.js'); require('./asset.js')"
  );
  writeFileSync(join(root, 'asset.ts'), 'export const asset = 1');
  expect(selectFcJsEntriesForCompilation(root, [source])).toEqual([]);
});

it('uses one module instance for direct and late package references to the same source', () => {
  configureOutputImports();
  writeFileSync(join(root, 'lib/value.ts'), 'export const value = {}');
  writeFileSync(join(root, 'proxy.ts'), "export { value } from '#lib/value'");
  runCompiled(
    'index.ts',
    "import {value} from './lib/value.js'; import {value as other} from './proxy.js'; console.log(value === other ? 'ok' : 'bad')"
  );
});

it('never writes an imports target through a linked outDir', () => {
  configureOutputImports();
  const source = join(root, 'index.ts');
  writeFileSync(source, "export { value } from '#lib/value'");
  mkdirSync(join(root, 'user-files'));
  symlinkSync(join(root, 'user-files'), join(root, 'dist'), 'junction');
  const result = compileRuntimeModules({ rootDir: root, entries: [source] });
  expect(result.outputs.size).toBe(1);
  expect(existsSync(join(root, 'user-files/lib/value.js'))).toBe(false);
});

it('preserves conditional branches when one uses outDir and one is prebuilt', () => {
  configureOutputImports();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      type: 'module',
      imports: {
        '#value': {
          'node-addons': './dist/lib/value.js',
          default: './fallback.js'
        }
      }
    })
  );
  writeFileSync(join(root, 'fallback.js'), "export const value = 'fallback'");
  const { entry } = runCompiled(
    'index.ts',
    "import { value } from '#value'; console.log(value)"
  );
  expect(
    execFileSync(process.execPath, ['--no-addons', entry], {
      encoding: 'utf8'
    }).trim()
  ).toBe('fallback');
});

it.each([
  ['./dist/lib/value.js', './lib/value.js'],
  ['./lib/value.js', './dist/lib/value.js']
])(
  'keeps both conditional paths to a single TS file with %s first',
  (native, fallback) => {
    configureOutputImports();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        type: 'module',
        imports: { '#value': { 'node-addons': native, default: fallback } }
      })
    );
    const { entry } = runCompiled(
      'index.ts',
      "import {value} from '#value'; console.log(value)"
    );
    expect(
      execFileSync(process.execPath, ['--no-addons', entry], {
        encoding: 'utf8'
      }).trim()
    ).toBe('ok');
  }
);

it('keeps distinct package paths when both map to the same TS source', () => {
  configureOutputImports();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      type: 'module',
      imports: { '#value': './dist/lib/value.js', '#raw': './lib/value.js' }
    })
  );
  runCompiled(
    'index.ts',
    "import {value as a} from '#value'; import {value as b} from '#raw'; console.log(a === b ? a : 'bad')"
  );
});

it('uses the same prebuilt module instance via a local specifier and an import map', () => {
  configureOutputImports();
  const file = join(root, 'dist/lib/value.js');
  mkdirSync(join(root, 'dist/lib'), { recursive: true });
  const code = 'export const value = {}';
  writeFileSync(file, code);
  const future = new Date(Date.now() + 10000);
  utimesSync(file, future, future);
  runCompiled(
    'index.ts',
    "import {value as a} from './lib/value.js'; import {value as b} from '#lib/value'; console.log(a === b ? 'ok' : 'bad')"
  );
  expect(readFileSync(file, 'utf8')).toBe(code);
});

it.each(['outside', 'linked'])(
  'ignores %s compiler output outside a project subdirectory',
  (kind) => {
    const project = join(root, 'project');
    const outside = join(root, 'outside');
    mkdirSync(join(project, 'lib'), { recursive: true });
    mkdirSync(join(outside, 'lib'), { recursive: true });
    if (kind === 'linked')
      symlinkSync(outside, join(project, 'dist'), 'junction');
    writeFileSync(join(project, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(project, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          rootDir: '.',
          outDir: kind === 'linked' ? 'dist' : '../outside'
        }
      })
    );
    const source = join(project, 'index.ts');
    const local = join(project, 'lib/value.ts');
    const external = join(outside, 'lib/value.js');
    writeFileSync(
      source,
      "import {value} from './lib/value.js'; console.log(value)"
    );
    writeFileSync(local, "export const value: string = 'ok'");
    writeFileSync(external, "export const value = 'outside'");
    const future = new Date(Date.now() + 10000);
    utimesSync(external, future, future);
    const { outputs, runtimeRoot } = compileRuntimeModules({
      rootDir: project,
      entries: [source]
    });
    expect(outputs.get(local)).toBe(join(runtimeRoot, 'lib/value.js'));
    expect(
      execFileSync(process.execPath, [outputs.get(source)!], {
        encoding: 'utf8'
      }).trim()
    ).toBe('ok');
  }
);

it.each(['lib', 'dist/lib'])(
  'can use one existing artifact in %s for both import paths without changing it',
  (dir) => {
    configureOutputImports();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        type: 'module',
        imports: { '#dist': './dist/lib/value.js', '#local': './lib/value.js' }
      })
    );
    mkdirSync(join(root, dir), { recursive: true });
    const file = join(root, dir, 'value.js');
    const code = "export const value = 'built'";
    writeFileSync(file, code);
    const future = new Date(Date.now() + 10000);
    utimesSync(file, future, future);
    runCompiled(
      'index.js',
      "import {value as a} from '#dist'; import {value as b} from '#local'; console.log(a === 'built' && b === 'built' ? 'ok' : 'bad')"
    );
    expect(readFileSync(file, 'utf8')).toBe(code);
  }
);
