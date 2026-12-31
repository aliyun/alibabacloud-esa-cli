import { execFileSync } from 'node:child_process';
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

import { compileRuntimeModules } from '../../src/build/node/compile';
import {
  findCompiledRuntime,
  readRuntimeTsConfig,
  validateRuntimeModule
} from '../../src/build/node/typescript';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'esa-module-formats-')));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(file: string, code: string) {
  const name = join(root, file);
  writeFileSync(name, code);
  return name;
}

function compile(file: string, code: string) {
  const source = write(file, code);
  const { outputs } = compileRuntimeModules({
    rootDir: root,
    entries: [source]
  });
  return readFileSync(outputs.get(source)!, 'utf8');
}

it.each([
  'export const value = import.meta.url;',
  'export const value = await Promise.resolve("ok");',
  'export async function getUrl() {return import.meta.url}'
])('supports ESM-only syntax with ESNext and no package type: %s', (code) => {
  write('tsconfig.json', '{"compilerOptions":{"module":"ESNext"}}');
  const result = compile('index.ts', code);
  expect(result).toContain('export');
  expect(result).not.toContain('module.exports');
  execFileSync(process.execPath, ['--input-type=module'], { input: result });
});

it('leaves unmarked TypeScript without ESM-only syntax on the previous CommonJS path', () => {
  write('tsconfig.json', '{"compilerOptions":{"module":"ESNext"}}');
  const result = compile(
    'index.ts',
    'export async function f() {return await Promise.resolve("ok")}'
  );
  expect(result).toContain('module.exports');
});

it.each(['index.cts', 'lib/index.ts'])(
  'respects %s over an ESNext tsconfig and an outer package type',
  (file) => {
    mkdirSync(join(root, 'lib'));
    write('tsconfig.json', '{"compilerOptions":{"module":"ESNext"}}');
    write('package.json', '{"type":"module"}');
    write('lib/package.json', '{"type":"commonjs"}');
    expect(() =>
      compile(file, 'export const value = import.meta.url;')
    ).toThrow(/uses import.meta but is parsed as cjs/);
  }
);

it('emits a createRequire binding for NodeNext import-equals without colliding with user bindings', () => {
  write('package.json', '{"type":"module"}');
  write(
    'tsconfig.json',
    '{"compilerOptions":{"module":"NodeNext","target":"ES2022"}}'
  );
  const code = compile(
    'index.ts',
    [
      'import path = require("node:path");',
      'const __require = () => "ok";',
      'if (path.basename("/ok") !== __require()) throw new Error("invalid path")'
    ].join('\n')
  );
  expect(code).toContain('createRequire');
  execFileSync(process.execPath, [join(root, '.ts-build/index.js')]);
});

it('prefers a valid precompiled artifact to source conversion', () => {
  write('package.json', '{"type":"module"}');
  const source = write('server.ts', 'export const value = import.meta.url');
  const emitted = write('server.js', 'export const value = 1');
  expect(findCompiledRuntime(source, root, readRuntimeTsConfig(root))).toBe(
    emitted
  );
});

it.each([
  ['module', 'module.exports = () => {};'],
  ['module', 'exports.GET = () => {};'],
  ['module', 'export const GET = () => require("node:path");'],
  ['module', 'export default function get() { return require("node:path"); }'],
  ['module', 'export default () => require("node:fs");'],
  ['commonjs', 'export default function get() {}'],
  ['commonjs', 'console.log(import.meta.url)'],
  ['commonjs', 'async function fn() {} await fn();']
])('rejects a definite format mismatch in %s: %s', (type, code) => {
  write('package.json', JSON.stringify({ type }));
  const source = write('server.js', code);
  expect(() => validateRuntimeModule(source, root)).toThrow(
    /Module format mismatch: server.js/
  );
});

it.each([
  'import {createRequire} from "node:module"; const require=createRequire(import.meta.url); require("node:path")',
  'export function run(require) {return require("ok")}',
  'export function run({ module }) {module.exports = "ok"}',
  'export default function f() {const exports = {}; exports.value = 1}',
  'if (typeof require !== "undefined") require("node:path")',
  'export function run() {if (typeof require === "undefined") return; require("native")}',
  'try {require("optional")} catch {}',
  'const thing = typeof module === "object" ? module.exports : {}',
  'const loader = (require) => require("ok")'
])('does not reject scoped or guarded CommonJS references: %s', (code) => {
  const source = write('server.mjs', code);
  expect(() => validateRuntimeModule(source, root)).not.toThrow();
});

it('does not let a parameter hide an unbound require in another function', () => {
  const source = write(
    'server.mjs',
    'export function f(require) {return require("ok")} export function g() {return require("node:path")}'
  );
  expect(() => validateRuntimeModule(source, root)).toThrow(
    /Module format mismatch: server.mjs/
  );
});

it('continues to accept dynamic import in CommonJS', () => {
  const file = write('app.cjs', 'module.exports = () => import("node:fs")');
  expect(() => validateRuntimeModule(file, root)).not.toThrow();
});

it.each([
  [
    'import.meta in the entry',
    'console.log(!!import.meta.url, typeof x, x)',
    'export default "ok"',
    'true string ok'
  ],
  [
    'top-level await in the dependency',
    'console.log(typeof x, x)',
    'export default await Promise.resolve("ok")',
    'string ok'
  ]
])(
  'preserves the ESM value across static imports with %s',
  (_, body, dependency, expected) => {
    write(
      'tsconfig.json',
      '{"compilerOptions":{"module":"ESNext","target":"ES2022"}}'
    );
    write('helper.ts', dependency);
    write('proxy.ts', 'export {default} from "./helper.js"');
    const server = write('server.ts', 'import x from "./proxy.js"; ' + body);
    const other = write('other.ts', 'export const x = 1');
    const { outputs } = compileRuntimeModules({
      rootDir: root,
      entries: [other, server]
    });
    expect(readFileSync(outputs.get(other)!, 'utf8')).toContain(
      'module.exports'
    );
    expect(readFileSync(outputs.get(server)!, 'utf8')).toContain('import ');
    // EFC >= 22 detects ESM syntax by default. Older CI hosts need an explicit hint.
    const args =
      Number(process.versions.node.split('.')[0]) >= 22
        ? []
        : ['--experimental-default-type=module'];
    const output = execFileSync(
      process.execPath,
      [...args, outputs.get(server)!],
      { encoding: 'utf8' }
    );
    expect(output.trim()).toBe(expected);
  }
);

it('keeps explicit and compiled neighbors intact and terminates on cyclic re-exports', () => {
  write('tsconfig.json', '{"compilerOptions":{"module":"ESNext"}}');
  mkdirSync(join(root, 'lib'));
  write('lib/package.json', '{"type":"commonjs"}');
  const explicit = write('lib/child.ts', 'export const x = 1');
  const cts = write('legacy.cts', 'export const y = 1');
  const user = write('ready.ts', 'export default 0');
  const emitted = write('ready.js', 'module.exports = 1');
  const cycle = write('cycle.ts', 'export * from "./server.js"');
  const server = write(
    'server.ts',
    [
      'import "./lib/child.js"; import "./ready.js"; import "./legacy.cjs";',
      'export * from "./cycle.js"; export const url = import.meta.url;'
    ].join('\n')
  );
  const { outputs } = compileRuntimeModules({
    rootDir: root,
    entries: [server]
  });
  for (const file of [explicit, cts])
    expect(readFileSync(outputs.get(file)!, 'utf8')).toContain(
      'module.exports'
    );
  expect(outputs.get(user)).toBe(emitted);
  expect(readFileSync(outputs.get(cycle)!, 'utf8')).toContain('export *');
});

it('does not propagate the format across type-only or dynamic imports', () => {
  write('tsconfig.json', '{"compilerOptions":{"module":"ESNext"}}');
  const other = write(
    'other.ts',
    'export type Kind = string; export const x = 1'
  );
  const server = write(
    'server.ts',
    [
      'import {type Kind} from "./other.js"; export type {Kind} from "./other.js";',
      'export const url: Kind = import.meta.url; export const lazy = () => import("./other.js");'
    ].join('\n')
  );
  const { outputs } = compileRuntimeModules({
    rootDir: root,
    entries: [server]
  });
  expect(readFileSync(outputs.get(other)!, 'utf8')).toContain('module.exports');
});
