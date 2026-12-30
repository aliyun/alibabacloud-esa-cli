import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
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
