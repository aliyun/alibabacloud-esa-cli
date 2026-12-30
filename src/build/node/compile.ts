import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';

import { transformSync } from 'esbuild';
import ts from 'typescript';

import {
  bindRuntimeFile,
  compilationError,
  collectEsmSources,
  readRuntimeTsConfig,
  resolveNodeModuleFormat,
  runtimeJsPath,
  findCompiledRuntime,
  inProject,
  validateRuntimeModule,
  transpileNodeImportEquals,
  type RuntimeTsConfig
} from './typescript.js';

const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/;
const DECLARATION_RE = /\.d\.[mc]?ts$/;
const LOCAL_JS_RE = /\.[mc]?js$/;
const RESOLVE_EXTS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.json'
];
const JS_SOURCE_EXTS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts']
};
const EXCLUDED_HIDDEN_RESOURCE_DIRS = new Set([
  '.git',
  '.esa',
  '.hg',
  '.svn',
  '.cache',
  '.npm',
  '.pnpm-store',
  '.pcg',
  '.ts-build',
  '.next',
  '.nuxt',
  '.output',
  '.ssh',
  '.aws',
  '.secrets',
  'node_modules'
]);

export interface RuntimeCompileOptions {
  /** 项目根目录（绝对路径） */
  rootDir: string;
  /** 待编译的入口源码（绝对路径） */
  entries: string[];
  /** FC 的 JS 引用优先使用现有 Node 运行文件。 */
  preserveJavaScriptResolution?: boolean;
}

export interface RuntimeCompileResult {
  runtimeRoot: string;
  /** 源码 → 运行模块（绝对路径） */
  outputs: Map<string, string>;
  cleanup(): void;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveFile(
  candidate: string,
  preferJavaScript: boolean
): string | null {
  const ext = path.extname(candidate);
  const sources = (JS_SOURCE_EXTS[ext] ?? []).map(
    (e) => candidate.slice(0, -ext.length) + e
  );
  const tried = preferJavaScript
    ? [candidate, ...sources]
    : [...sources, candidate];
  for (const ext of RESOLVE_EXTS) tried.push(candidate + ext);
  for (const ext of RESOLVE_EXTS)
    tried.push(path.join(candidate, 'index' + ext));
  const found = tried.find(
    (file) => !DECLARATION_RE.test(file) && isFile(file)
  );
  return found ? fs.realpathSync(found) : null;
}

function aliasCandidates(
  spec: string,
  rootDir: string,
  config: RuntimeTsConfig,
  includeBaseUrl = true
): string[] {
  const options = config.options as ts.CompilerOptions & {
    pathsBasePath?: string;
  };
  const base = options.baseUrl ?? options.pathsBasePath ?? rootDir;
  const patterns = Object.entries(options.paths ?? {});
  let matchedTargets: string[] | undefined;
  let matchedValue = '';
  let longestPrefix = -1;
  for (const [pattern, targets] of patterns) {
    const star = pattern.indexOf('*');
    let captured: string | null = null;
    if (star < 0) {
      captured = pattern === spec ? '' : null;
    } else {
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (
        spec.startsWith(prefix) &&
        spec.endsWith(suffix) &&
        spec.length >= prefix.length + suffix.length
      ) {
        captured = spec.slice(prefix.length, spec.length - suffix.length);
      }
    }
    if (captured !== null && (star < 0 || star > longestPrefix)) {
      matchedTargets = targets;
      matchedValue = captured;
      longestPrefix = star;
      if (star < 0) break;
    }
  }
  // TypeScript 只采用精确匹配或最长前缀规则；仅在同一规则的 targets 内依次尝试。
  if (matchedTargets) {
    // Insert the captured path literally, including names containing $& or $$.
    return matchedTargets.map((target) =>
      path.resolve(
        base,
        target.replace(/\*/g, () => matchedValue)
      )
    );
  }
  return options.baseUrl && includeBaseUrl
    ? [path.resolve(options.baseUrl, spec)]
    : [];
}

function isRelativeSpecifier(spec: string): boolean {
  return (
    spec === '.' ||
    spec === '..' ||
    spec.startsWith('./') ||
    spec.startsWith('../')
  );
}

/** 只为项目内缺失的 outDir 文件安排隔离输出，不沿镜像中的软链写回源码目录。 */
function missingOutput(root: string, file: string) {
  if (!inProject(root, file)) return false;
  let dir = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    if (part.startsWith('.')) return false;
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return false;
  }
  return !fs.existsSync(file);
}

type AliasTargets = Map<string, Set<string>>;

// Node 先选中条件分支，再加载该分支指定的文件。TS 解析时若找不到尚未
// 生成的 JS 会直接退回 default，因此只把确定可生成的 outDir 文件视为已存在。
function outputResolver(
  root: string,
  config: RuntimeTsConfig,
  projected: Map<string, string>
): ts.ModuleResolutionHost {
  const { rootDir, outDir } = config.options;
  if (!rootDir || !outDir || !inProject(root, outDir)) return ts.sys;
  return {
    ...ts.sys,
    directoryExists: (dir) =>
      ts.sys.directoryExists(dir) || inProject(outDir, dir),
    fileExists(file) {
      if (ts.sys.fileExists(file)) return true;
      const ext = path.extname(file);
      if (
        !JS_SOURCE_EXTS[ext] ||
        !inProject(outDir, file) ||
        !missingOutput(root, file)
      )
        return false;
      const stem = path
        .join(rootDir, path.relative(outDir, file))
        .slice(0, -ext.length);
      for (const suffix of JS_SOURCE_EXTS[ext]) {
        const input = stem + suffix;
        if (
          inProject(root, input) &&
          !DECLARATION_RE.test(input) &&
          isFile(input) &&
          fs.realpathSync(input) === input
        ) {
          projected.set(file, input);
          return true;
        }
      }
      return false;
    }
  };
}

// 保留运行时 #imports 及所有条件分支。同一份源码可以有多个入口路径。
function packageImportSources(
  literal: ts.StringLiteralLike,
  source: string,
  root: string,
  config: RuntimeTsConfig,
  targets?: AliasTargets
): Set<string> | undefined {
  if (
    !literal.text.startsWith('#') ||
    config.options.resolvePackageJsonImports === false
  )
    return;
  const mode = isRequireLiteral(literal)
    ? ts.ModuleKind.CommonJS
    : ts.ModuleKind.ESNext;
  const projected = new Map<string, string>();
  const host = outputResolver(root, config, projected);
  const files = new Set<string>();
  const seen = new Set<string>();
  let matched = false;
  for (const customConditions of [
    [],
    ['node-addons'],
    ['module-sync'],
    ['node-addons', 'module-sync']
  ]) {
    const { resolvedModule } = ts.resolveModuleName(
      literal.text,
      source,
      {
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        resolvePackageJsonImports: true,
        // A types-only branch must never become executable code.
        noDtsResolution: true,
        customConditions
      },
      host,
      undefined,
      undefined,
      mode
    );
    if (!resolvedModule) continue;
    matched = true;
    if (resolvedModule.isExternalLibraryImport) continue;
    const file = resolvedModule.resolvedFileName;
    if (seen.has(file)) continue;
    seen.add(file);
    const input = projected.get(file) ?? file;
    if (
      DECLARATION_RE.test(input) ||
      !inProject(root, input) ||
      (!LOCAL_JS_RE.test(input) && !SOURCE_EXT_RE.test(input))
    )
      continue;
    const js = runtimeJsPath(input);
    const ready = isFile(js);
    const origin = fs.realpathSync(ready ? js : input);
    if (!inProject(root, origin)) continue;
    const requested = projected.has(file) ? file : runtimeJsPath(origin);
    if (
      !ready &&
      fs.lstatSync(requested, { throwIfNoEntry: false })?.isSymbolicLink()
    )
      continue;
    const real = ready
      ? origin
      : fs.realpathSync(findCompiledRuntime(origin, root, config) ?? origin);
    files.add(real);
    if (targets) {
      const paths = targets.get(real) ?? new Set<string>();
      paths.add(requested);
      targets.set(real, paths);
    }
  }
  return matched ? files : undefined;
}

function needsAliasOutput(targets: AliasTargets, file: string) {
  const paths = targets.get(file);
  return paths && (paths.size > 1 || !paths.has(file));
}

/** 只解析项目内模块；包与内建模块交给 Node/nft。 */
function resolveLocal(
  spec: string,
  source: string,
  rootDir: string,
  config: RuntimeTsConfig,
  preferJavaScript = false,
  isRequire = false
): string | null {
  if (spec.startsWith('node:') || (preferJavaScript && isBuiltin(spec))) {
    return null;
  }
  const local = isRelativeSpecifier(spec) || path.isAbsolute(spec);
  const candidates = local
    ? [path.resolve(path.dirname(source), spec)]
    : aliasCandidates(spec, rootDir, config, !preferJavaScript);
  if (preferJavaScript && candidates.length > 0 && (!local || isRequire)) {
    const requireFromSource = createRequire(source);
    try {
      const resolved = requireFromSource.resolve(spec);
      return local ? resolved : null;
    } catch {
      // 继续检查项目内的 TS 源码或别名。
    }
    if (!local) {
      const packageName = spec
        .split('/')
        .slice(0, spec.startsWith('@') ? 2 : 1)
        .join('/');
      // import-only 依赖也留给 Node 按自己的 exports 条件解析。
      if (
        spec.startsWith('#') ||
        requireFromSource.resolve
          .paths(spec)
          ?.some((dir) => fs.existsSync(path.join(dir, packageName)))
      ) {
        return null;
      }
    }
  }
  for (const candidate of candidates) {
    const file = resolveFile(candidate, preferJavaScript);
    if (file && !file.split(path.sep).includes('node_modules')) return file;
  }
  return null;
}

function relativeSpecifier(fromDir: string, target: string): string {
  const rel = path.relative(fromDir, target).split(path.sep).join('/');
  return rel.startsWith('../') ? rel : './' + rel;
}

/** 源码中会在加载时立即解析的值导入；解析失败可在构建期确定。 */
function staticSpecifiers(source: string, code: string): Set<string> {
  const sf = ts.createSourceFile(
    source,
    code,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS
  );
  const result = new Set<string>();
  for (const statement of sf.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      !statement.importClause?.isTypeOnly &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      result.add(statement.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      result.add(statement.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(statement) &&
      !statement.isTypeOnly &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      ts.isStringLiteral(statement.moduleReference.expression)
    ) {
      result.add(statement.moduleReference.expression.text);
    }
  }
  return result;
}

/** 只有从当前文件创建的 Node loader 能按本文件的相对路径解析。 */
function localRequireCalls(source: ts.SourceFile) {
  const imports = new Map<ts.Declaration, 'factory' | 'module'>();
  for (const node of source.statements) {
    if (
      !ts.isImportDeclaration(node) ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      !['module', 'node:module'].includes(node.moduleSpecifier.text)
    )
      continue;
    const clause = node.importClause;
    if (clause?.name) imports.set(clause, 'module');
    const bindings = clause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      imports.set(bindings, 'module');
      continue;
    }
    for (const item of bindings.elements) {
      if ((item.propertyName ?? item.name).text === 'createRequire')
        imports.set(item, 'factory');
    }
  }
  if (!imports.size) return;
  const checker = bindRuntimeFile(source);
  const declaration = (name: ts.Identifier) =>
    checker.getSymbolAtLocation(name)?.declarations?.[0];
  function imported(node: ts.Expression, kind: 'factory' | 'module') {
    const binding = ts.isIdentifier(node) && declaration(node);
    return binding && imports.get(binding) === kind;
  }
  return (call: ts.CallExpression) => {
    let loader: ts.Expression = call.expression;
    if (
      ts.isPropertyAccessExpression(loader) &&
      loader.name.text === 'resolve' &&
      call.arguments.length === 1
    )
      loader = loader.expression;
    if (ts.isIdentifier(loader)) {
      const binding = declaration(loader);
      if (!binding && loader.text === 'require' && loader === call.expression)
        return true;
      if (
        !binding ||
        !ts.isVariableDeclaration(binding) ||
        !(ts.getCombinedNodeFlags(binding) & ts.NodeFlags.Const) ||
        !binding.initializer
      )
        return false;
      loader = binding.initializer;
    }
    if (!ts.isCallExpression(loader) || loader.arguments.length !== 1)
      return false;
    const base = loader.arguments[0];
    if (
      !ts.isPropertyAccessExpression(base) ||
      base.name.text !== 'url' ||
      !ts.isMetaProperty(base.expression) ||
      base.expression.keywordToken !== ts.SyntaxKind.ImportKeyword
    )
      return false;
    const factory = loader.expression;
    return (
      imported(factory, 'factory') ||
      (ts.isPropertyAccessExpression(factory) &&
        factory.name.text === 'createRequire' &&
        imported(factory.expression, 'module'))
    );
  };
}

/** 收集转译产物中的模块字符串：静态 import/export、import()、require()。 */
function moduleLiterals(
  file: string,
  code: string,
  requireAliases?: Set<string>
): ts.StringLiteralLike[] {
  const sf = ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  // Only match the top-level binding generated by the TypeScript compiler.
  // A user-defined function parameter may shadow a createRequire binding.
  function importEquals(node: ts.CallExpression) {
    const decl = node.parent;
    return (
      requireAliases &&
      ts.isVariableDeclaration(decl) &&
      ts.isIdentifier(decl.name) &&
      requireAliases.has(decl.name.text) &&
      ts.isSourceFile(decl.parent.parent.parent)
    );
  }
  const created = code.includes('createRequire') && localRequireCalls(sf);
  const result: ts.StringLiteralLike[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      result.push(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && importEquals(node)) ||
        (created
          ? created(node)
          : ts.isIdentifier(node.expression) &&
            node.expression.text === 'require'))
    ) {
      result.push(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return result;
}

function isRequireLiteral(literal: ts.StringLiteralLike): boolean {
  return (
    ts.isCallExpression(literal.parent) &&
    literal.parent.expression.kind !== ts.SyntaxKind.ImportKeyword
  );
}

/** 只选出有可追踪的项目内 TS 依赖的 JS handler。 */
export function selectFcJsEntriesForCompilation(
  rootDir: string,
  entries: string[]
): string[] {
  if (entries.length === 0) return [];
  return entries.filter(jsNeedsCompilation(fs.realpathSync(rootDir)));
}

function jsNeedsCompilation(root: string, config?: RuntimeTsConfig) {
  const emptyConfig: RuntimeTsConfig = {
    options: {},
    fileNames: []
  };
  const dependencies = new Map<string, string[]>();
  const aliases: AliasTargets = new Map();

  function findDependencies(source: string): string[] {
    const cached = dependencies.get(source);
    if (cached) return cached;
    const targets: string[] = [];
    const code = fs.readFileSync(source, 'utf8');
    for (const literal of moduleLiterals(source, code)) {
      const spec = literal.text;
      if (isBuiltin(spec)) continue;
      const localPath = isRelativeSpecifier(spec) || path.isAbsolute(spec);
      if (!localPath && !config) {
        try {
          config = readRuntimeTsConfig(root);
        } catch {
          // 仅通过有效配置识别额外的别名；纯 JS 仍按原有 Node 规则交付。
          config = emptyConfig;
        }
      }
      const imports = packageImportSources(
        literal,
        source,
        root,
        config ?? emptyConfig,
        aliases
      );
      if (imports) {
        targets.push(...imports);
        continue;
      }
      const target = resolveLocal(
        spec,
        source,
        root,
        config ?? emptyConfig,
        true,
        isRequireLiteral(literal)
      );
      if (target && inProject(root, target)) targets.push(target);
    }
    dependencies.set(source, targets);
    return targets;
  }

  return (entry: string) => {
    const pending = [fs.realpathSync(entry)];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const source = pending.pop()!;
      if (visited.has(source)) continue;
      visited.add(source);
      for (const target of findDependencies(source)) {
        if (
          needsAliasOutput(aliases, target) ||
          (SOURCE_EXT_RE.test(target) && !DECLARATION_RE.test(target))
        )
          return true;
        if (LOCAL_JS_RE.test(target)) pending.push(target);
      }
    }
    return false;
  };
}

function enumName(
  enumObject: Record<number, string>,
  value: number | undefined
): string | undefined {
  return value === undefined ? undefined : enumObject[value]?.toLowerCase();
}

/** 只传递影响单文件转译语义的配置。 */
function esbuildCompilerOptions(
  config: RuntimeTsConfig
): Record<string, unknown> {
  const o = config.options as ts.CompilerOptions & {
    verbatimModuleSyntax?: boolean;
  };
  const unsupported = o.emitDecoratorMetadata
    ? 'emitDecoratorMetadata'
    : o.rootDirs?.length
      ? 'rootDirs'
      : null;
  if (unsupported) {
    throw compilationError(
      `Unsupported TypeScript configuration: ${unsupported} requires user-built runtime artifacts`
    );
  }
  const jsx: Record<number, string> = {
    [ts.JsxEmit.Preserve]: 'preserve',
    [ts.JsxEmit.React]: 'react',
    [ts.JsxEmit.ReactJSX]: 'react-jsx',
    [ts.JsxEmit.ReactJSXDev]: 'react-jsxdev'
  };
  return {
    experimentalDecorators: o.experimentalDecorators,
    useDefineForClassFields: o.useDefineForClassFields,
    preserveValueImports: o.preserveValueImports,
    verbatimModuleSyntax: o.verbatimModuleSyntax,
    importsNotUsedAsValues: enumName(
      ts.ImportsNotUsedAsValues,
      o.importsNotUsedAsValues
    ),
    target: enumName(ts.ScriptTarget, o.target),
    jsx: o.jsx === undefined ? undefined : jsx[o.jsx],
    jsxFactory: o.jsxFactory,
    jsxFragmentFactory: o.jsxFragmentFactory,
    jsxImportSource: o.jsxImportSource
  };
}

/**
 * 从入口出发逐文件转译本地 TS 依赖，在隔离目录中镜像项目结构，
 * 保持包作用域与资源相对位置；本地 specifier 与 paths 别名改写为真实运行文件。
 * 不 bundle、不执行用户代码、不改写源码目录。
 */
export function compileRuntimeModules(
  options: RuntimeCompileOptions
): RuntimeCompileResult {
  const rootDir = fs.realpathSync(options.rootDir);
  const rel = (file: string) =>
    path.relative(rootDir, file).split(path.sep).join('/');
  const config = readRuntimeTsConfig(rootDir);
  // 仅改写指向已有运行产物的 JS 引用时，无需校验 TS 转译选项。
  let compilerOptions = options.preserveJavaScriptResolution
    ? undefined
    : esbuildCompilerOptions(config);
  const outputs = new Map<string, string>();
  const aliases: AliasTargets = new Map();
  type Edit = { start: number; end: number; spec: string; target: string };
  const pending = new Map<string, { code: string; edits: Edit[] }>();
  const needsCompilation = jsNeedsCompilation(rootDir, config);
  const runtimeRoot = path.join(rootDir, '.ts-build');
  if (fs.existsSync(runtimeRoot)) {
    throw compilationError(
      'Runtime output collision: .ts-build already exists'
    );
  }
  fs.mkdirSync(runtimeRoot);
  const cleanup = () => {
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  };
  const isolatedPath = (file: string) => {
    const relative = path.relative(rootDir, file);
    if (
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative)
    ) {
      throw compilationError(
        `Unsupported TypeScript configuration: runtime dependency outside project: ${rel(file)}`
      );
    }
    return path.join(runtimeRoot, relative);
  };
  const outputFor = (file: string) => {
    if (!SOURCE_EXT_RE.test(file)) return isolatedPath(file);
    const existing = findCompiledRuntime(file, rootDir, config);
    return existing ?? isolatedPath(runtimeJsPath(file));
  };

  const queue = options.entries.map((entry) => fs.realpathSync(entry));
  try {
    const esm = collectEsmSources(
      queue,
      rootDir,
      config,
      (literal, source) =>
        packageImportSources(literal, source, rootDir, config) ?? [
          resolveLocal(literal.text, source, rootDir, config)
        ]
    );
    // 镜像资源与包作用域，不拷贝依赖目录、源码、版本库或构建缓存。
    const mirrored = (file: string) =>
      !path
        .relative(rootDir, file)
        .split(path.sep)
        .some((part) => part.startsWith('.') || part === 'node_modules') &&
      !SOURCE_EXT_RE.test(file);
    for (const name of fs.readdirSync(rootDir)) {
      const from = path.join(rootDir, name);
      if (mirrored(from)) {
        fs.cpSync(from, path.join(runtimeRoot, name), {
          recursive: true,
          filter: mirrored
        });
      }
    }
    while (queue.length > 0) {
      const source = queue.shift()!;
      if (outputs.has(source)) continue;
      const output = outputFor(source);
      outputs.set(source, output);

      if (!output.startsWith(runtimeRoot + path.sep)) {
        // 用户已编译的产物：沿用其自身的依赖解析，交给 nft 追踪。
        validateRuntimeModule(output, rootDir);
        continue;
      }
      if (source.endsWith('.tsx')) {
        throw compilationError(
          `TSX requires a compiled JavaScript artifact: ${rel(source)}. Compile the source in buildCommand and use the emitted JavaScript.`
        );
      }
      const isTs = SOURCE_EXT_RE.test(source);
      const pairedJs = runtimeJsPath(source);
      if (isTs && isFile(pairedJs)) {
        throw compilationError(
          `Runtime output collision: ${rel(pairedJs)} already exists and is older than ${rel(source)}`
        );
      }

      const code = fs.readFileSync(source, 'utf8');
      const format = esm.has(source)
        ? 'esm'
        : resolveNodeModuleFormat(source, rootDir, config.options, code);
      if (isTs) compilerOptions ??= esbuildCompilerOptions(config);
      let transformed: {
        code: string;
        warnings: Array<{ text: string }>;
        requireAliases?: Set<string>;
      };
      try {
        transformed = isTs
          ? (transpileNodeImportEquals(
              rel(source),
              code,
              format,
              config.options
            ) ??
            transformSync(code, {
              loader: 'ts',
              format,
              platform: 'node',
              sourcefile: rel(source),
              tsconfigRaw: { compilerOptions },
              logLevel: 'silent'
            }))
          : { code, warnings: [] };
      } catch (error) {
        if ((error as { code?: string }).code === 'BUILD_FAILED') throw error;
        const first = (error as { errors?: Array<{ text: string }> })
          .errors?.[0]?.text;
        throw compilationError(
          `TypeScript precompile failed: ${rel(source)}: ${first ?? (error as Error).message}`
        );
      }
      if (
        format === 'cjs' &&
        transformed.warnings.some((w) => /import\.meta/.test(w.text))
      ) {
        throw compilationError(
          `Module format mismatch: ${rel(source)} uses import.meta but is parsed as cjs by Node`
        );
      }

      const statics = staticSpecifiers(source, code);
      const preferJavaScript = !!options.preserveJavaScriptResolution && !isTs;
      const edits: Edit[] = [];
      for (const literal of moduleLiterals(
        output,
        transformed.code,
        transformed.requireAliases
      )) {
        const spec = literal.text;
        const imports = packageImportSources(
          literal,
          source,
          rootDir,
          config,
          aliases
        );
        if (imports) {
          for (const file of imports) {
            if (
              LOCAL_JS_RE.test(file) &&
              !needsAliasOutput(aliases, file) &&
              !needsCompilation(file)
            )
              continue;
            queue.push(file);
          }
          continue;
        }
        const target = resolveLocal(
          spec,
          source,
          rootDir,
          config,
          preferJavaScript,
          isRequireLiteral(literal)
        );
        if (!target) {
          // baseUrl 兜底无法区分本地模块与包名，只对确定的本地 specifier 报错。
          const local =
            spec.startsWith('.') ||
            path.isAbsolute(spec) ||
            (!preferJavaScript &&
              aliasCandidates(spec, rootDir, config, false).length > 0);
          const dynamicImport =
            ts.isCallExpression(literal.parent) &&
            literal.parent.expression.kind === ts.SyntaxKind.ImportKeyword;
          if (local && (statics.has(spec) || dynamicImport)) {
            throw compilationError(
              `Cannot resolve runtime module: ${spec} from ${rel(source)}`
            );
          }
          continue;
        }
        isolatedPath(target);
        if (
          /\.(?:[mc]?js|tsx?|mts|cts)$/.test(target) &&
          !DECLARATION_RE.test(target)
        ) {
          queue.push(target);
        } else if (
          path.extname(target) === '.json' &&
          rel(target)
            .split('/')
            .some((part) => part.startsWith('.'))
        ) {
          // 普通镜像跳过隐藏目录，只补齐实际解析到的本地 JSON 模块。
          const file = fs.realpathSync(target);
          const runtimeTarget = isolatedPath(file);
          const parts = rel(file).toLowerCase().split('/');
          if (
            parts.some(
              (part) =>
                EXCLUDED_HIDDEN_RESOURCE_DIRS.has(part) ||
                part === '.env' ||
                part.startsWith('.env.')
            )
          ) {
            throw compilationError(
              `Unsupported TypeScript dependency: ${rel(file)} cannot be staged as a runtime JSON module`
            );
          }
          if (!fs.existsSync(runtimeTarget)) {
            fs.mkdirSync(path.dirname(runtimeTarget), { recursive: true });
            fs.copyFileSync(file, runtimeTarget);
          }
        }
        edits.push({
          start: literal.getStart() + 1,
          end: literal.getEnd() - 1,
          spec,
          target
        });
      }
      pending.set(source, { code: transformed.code, edits });
    }
    // 先保留每条 #imports 路径，再按各自的目录改写相对依赖。
    const owners = new Map<string, string>();
    for (const [source, file] of outputs) {
      const requested = pending.has(source) && aliases.get(source);
      const paths = requested ? [...requested].map(isolatedPath) : [file];
      outputs.set(source, paths.includes(file) ? file : paths[0]);
      for (const output of paths) {
        const owner = owners.get(output);
        if (owner) {
          throw compilationError(
            `Runtime output collision: ${rel(output)} is produced by ${rel(owner)} and ${rel(source)}`
          );
        }
        owners.set(output, source);
      }
    }
    for (const [output, source] of owners) {
      const module = pending.get(source);
      if (!module) continue;
      let result = module.code;
      for (let i = module.edits.length - 1; i >= 0; i--) {
        const { start, end, spec, target } = module.edits[i];
        const file = outputs.get(target) ?? isolatedPath(target);
        // 同一用户产物也被 #imports 引用时，两种引用都使用镜像中的文件。
        const runtime = aliases.has(file)
          ? (outputs.get(file) ?? isolatedPath(file))
          : file;
        const next = relativeSpecifier(path.dirname(output), runtime);
        if (next !== spec)
          result = result.slice(0, start) + next + result.slice(end);
      }
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, result);
      validateRuntimeModule(output, rootDir);
    }
  } catch (error) {
    cleanup();
    throw error;
  }

  return { runtimeRoot, outputs, cleanup };
}
