import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

export function compilationError(message: string) {
  return Object.assign(new Error(message), { code: 'BUILD_FAILED' });
}

const TS_EXTS = ['.ts', '.mts', '.cts'];
const ENTRY_NAMES = ['server', 'index', 'app', 'main'];

export type NodeModuleFormat = 'esm' | 'cjs';

function targetsEsm(options?: ts.CompilerOptions) {
  return (
    options?.module === ts.ModuleKind.ESNext ||
    options?.module === ts.ModuleKind.ES2022 ||
    options?.module === ts.ModuleKind.ES2020 ||
    options?.module === ts.ModuleKind.Preserve
  );
}

/** 未标记的 TS 模块用同一套格式传递默认导出，并避免 CJS 同步加载带顶层 await 的依赖。
 * 只沿运行时静态 import / export 遍历，显式模块和用户编译过的 JS 都是边界。
 */
export function collectEsmSources(
  entries: string[],
  rootDir: string,
  config: RuntimeTsConfig,
  resolve: (
    specifier: ts.StringLiteralLike,
    source: string
  ) => Iterable<string | null>
): Set<string> {
  const esm = new Set<string>();
  if (!targetsEsm(config.options)) return esm;

  const graph = new Map<string, Set<string>>();
  const pending = new Set(entries);
  // 入口与解析回调均返回真实路径。按可达文件去重，循环引用不会重复解析。
  for (const file of pending) {
    const rel = path.relative(rootDir, file);
    if (
      !file.endsWith('.ts') ||
      file.endsWith('.d.ts') ||
      path.isAbsolute(rel) ||
      rel.startsWith('..' + path.sep) ||
      rel.split(path.sep).includes('node_modules') ||
      moduleScope(file, rootDir).explicit ||
      findCompiledRuntime(file, rootDir, config)
    )
      continue;
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    if (usesImportMetaOrTopLevelAwait(source)) esm.add(file);
    const deps = new Set<string>();
    graph.set(file, deps);
    for (const statement of source.statements) {
      if (
        !ts.isImportDeclaration(statement) &&
        !ts.isExportDeclaration(statement)
      )
        continue;
      const specifier = statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      const clause = ts.isImportDeclaration(statement)
        ? statement.importClause
        : statement;
      if (clause?.isTypeOnly) continue;
      const names = ts.isImportDeclaration(statement)
        ? !statement.importClause?.name && statement.importClause?.namedBindings
        : statement.exportClause;
      if (
        names &&
        (ts.isNamedImports(names) || ts.isNamedExports(names)) &&
        names.elements.length &&
        names.elements.every((element) => element.isTypeOnly)
      )
        continue;
      for (const dep of resolve(specifier, file)) {
        if (!dep || !dep.endsWith('.ts')) continue;
        deps.add(dep);
        pending.add(dep);
      }
    }
  }
  // 双向传播。仅影响含 ESM 专属语法的连通分量，其他入口保持原有 CJS 输出。
  for (const [file, deps] of graph)
    for (const dep of deps) graph.get(dep)?.add(file);
  for (const file of esm)
    for (const dep of graph.get(file)!) if (graph.has(dep)) esm.add(dep);
  return esm;
}

/** 显式扩展名优先，其余模块取最近 package.json（遇到包边界即停止）。 */
export function resolveNodeModuleFormat(
  file: string,
  rootDir: string,
  options?: ts.CompilerOptions,
  code?: string
): NodeModuleFormat {
  const scope = moduleScope(file, rootDir);
  // 仅为原先无法按 CJS 转译的 ESM 专属语法切换格式。没有 type 的
  // .js 会由 EFC 的 Node 识别语法，普通 .ts 仍沿用原来的 CJS 输出。
  if (
    !scope.explicit &&
    file.endsWith('.ts') &&
    code &&
    targetsEsm(options) &&
    usesImportMetaOrTopLevelAwait(
      ts.createSourceFile(file, code, ts.ScriptTarget.Latest)
    )
  )
    return 'esm';
  return scope.format;
}

function usesImportMetaOrTopLevelAwait(node: ts.Node, nested = false): boolean {
  if (
    ts.isMetaProperty(node) &&
    node.keywordToken === ts.SyntaxKind.ImportKeyword
  )
    return true;
  if (
    !nested &&
    (ts.isAwaitExpression(node) ||
      (ts.isForOfStatement(node) && node.awaitModifier))
  )
    return true;
  const childNested = nested || ts.isFunctionLike(node);
  return (
    ts.forEachChild(node, (child) =>
      usesImportMetaOrTopLevelAwait(child, childNested)
    ) ?? false
  );
}

/** esbuild 将 ESM 的 import = require 转为裸 require。只对该语法用
 * TypeScript 的 Node 规则生成 createRequire，沿用源码路径及依赖改写。 */
export function transpileNodeImportEquals(
  file: string,
  code: string,
  format: NodeModuleFormat,
  options: ts.CompilerOptions
) {
  if (format !== 'esm' || !code.includes('require')) return;
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
  const requireAliases = new Set<string>();
  for (const statement of source.statements) {
    if (
      ts.isImportEqualsDeclaration(statement) &&
      !statement.isTypeOnly &&
      ts.isExternalModuleReference(statement.moduleReference)
    )
      requireAliases.add(statement.name.text);
  }
  if (!requireAliases.size) return;
  // transpileModule 不查项目的 package.json。用 .mts 提供已确定的 ESM 作用域。
  const result = ts.transpileModule(code, {
    fileName: file.replace(/\.ts$/, '.mts'),
    compilerOptions: {
      module: ts.ModuleKind.NodeNext,
      target: options.target ?? ts.ScriptTarget.ESNext,
      experimentalDecorators: options.experimentalDecorators,
      useDefineForClassFields: options.useDefineForClassFields,
      verbatimModuleSyntax: options.verbatimModuleSyntax
    },
    reportDiagnostics: true
  });
  const error = result.diagnostics?.find(
    (d) => d.category === ts.DiagnosticCategory.Error
  );
  if (error)
    throw compilationError(
      `TypeScript precompile failed: ${file}: ${ts.flattenDiagnosticMessageText(error.messageText, ' ')}`
    );
  return { code: result.outputText, warnings: [], requireAliases };
}

/** explicit=false 表示无 type 的 .js，Node 会对其做模块语法探测。 */
function moduleScope(
  file: string,
  rootDir: string
): { format: NodeModuleFormat; explicit: boolean } {
  if (/\.(mts|mjs)$/.test(file)) return { format: 'esm', explicit: true };
  if (/\.(cts|cjs)$/.test(file)) return { format: 'cjs', explicit: true };
  let dir = path.dirname(path.resolve(file));
  const root = path.resolve(rootDir);
  while (!path.relative(root, dir).startsWith('..')) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg)) {
      let type: unknown;
      try {
        type = JSON.parse(fs.readFileSync(pkg, 'utf8')).type;
      } catch {
        throw compilationError(
          `Module format mismatch: invalid package.json at ${path.relative(root, pkg)}`
        );
      }
      return {
        format: type === 'module' ? 'esm' : 'cjs',
        explicit: type === 'module' || type === 'commonjs'
      };
    }
    if (dir === root) break;
    dir = path.dirname(dir);
  }
  return { format: 'cjs', explicit: false };
}

export interface RuntimeTsConfig {
  options: ts.CompilerOptions;
  fileNames: string[];
}

/** 使用 Compiler API 解析 JSONC 和继承路径，不执行用户代码或 project references。 */
export function readRuntimeTsConfig(rootDir: string): RuntimeTsConfig {
  const configFile = path.join(rootDir, 'tsconfig.json');
  if (!fs.existsSync(configFile)) return { options: {}, fileNames: [] };
  const errors: ts.Diagnostic[] = [];
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configFile,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(error) {
        errors.push(error);
      }
    }
  );
  errors.push(...(parsed?.errors ?? []));
  // 无输入不影响从显式入口开始的运行依赖编译。
  const fatal = errors.find((error) => error.code !== 18003);
  if (fatal || !parsed) {
    const diagnostic =
      fatal && ts.flattenDiagnosticMessageText(fatal.messageText, ' ');
    const message = (diagnostic ?? 'invalid tsconfig.json')
      .split(rootDir)
      .join('.');
    throw compilationError(`Unsupported TypeScript configuration: ${message}`);
  }
  return { options: parsed.options, fileNames: parsed.fileNames };
}

/** 项目根目录下是否存在 tsconfig.json */
export function isTsProject(rootDir: string): boolean {
  return fs.existsSync(path.join(rootDir, 'tsconfig.json'));
}

/** package main 优先，再查约定入口；不依赖 import 语法猜测格式。 */
export function resolveBackendEntry(rootDir: string): string | null {
  const pkgFile = path.join(rootDir, 'package.json');
  if (fs.existsSync(pkgFile)) {
    let pkg: { main?: string };
    try {
      pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    } catch {
      throw compilationError(
        'Invalid backend runtime artifacts: invalid package.json'
      );
    }
    if (typeof pkg.main === 'string') {
      const main = path.resolve(rootDir, pkg.main);
      if (fs.existsSync(main) && fs.statSync(main).isFile()) return main;
    }
  }
  for (const name of ENTRY_NAMES) {
    for (const ext of ['.js', '.mjs', '.cjs', ...TS_EXTS]) {
      for (const prefix of ['', 'src/']) {
        const file = path.join(rootDir, `${prefix}${name}${ext}`);
        if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
      }
    }
  }
  return null;
}

/** rootDir 未声明时，遵循配置输入文件的公共目录约定。 */
export function runtimeSourceRoot(
  rootDir: string,
  config: RuntimeTsConfig
): string {
  if (config.options.rootDir) return config.options.rootDir;
  if (config.options.composite) return rootDir;
  const files = config.fileNames.filter((file) => !/\.d\.[mc]?ts$/.test(file));
  let common = files.length ? path.dirname(files[0]) : rootDir;
  for (const file of files) {
    while (path.relative(common, file).startsWith('..'))
      common = path.dirname(common);
  }
  return common;
}

export function inProject(root: string, file: string) {
  const relative = path.relative(root, file);
  return (
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative) &&
    !relative.split(path.sep).includes('node_modules')
  );
}

/** 只返回存在且新于源码的用户产物；不把 outDir 当作构建成功证明。 */
export function findCompiledRuntime(
  source: string,
  rootDir: string,
  config: RuntimeTsConfig
): string | null {
  const candidates: string[] = [];
  if (config.options.outDir) {
    const rel = path.relative(runtimeSourceRoot(rootDir, config), source);
    if (!rel.startsWith('..'))
      candidates.push(runtimeJsPath(path.join(config.options.outDir, rel)));
  }
  candidates.push(runtimeJsPath(source));
  const sourceStat = fs.statSync(source);
  for (const output of candidates) {
    if (!/\.[mc]?js$/.test(output) || !inProject(rootDir, output)) {
      continue;
    }
    const outputStat = fs.statSync(output, { throwIfNoEntry: false });
    if (
      outputStat?.isFile() &&
      outputStat.mtimeMs >= sourceStat.mtimeMs &&
      inProject(fs.realpathSync(rootDir), fs.realpathSync(output)) &&
      (outputStat.dev !== sourceStat.dev || outputStat.ino !== sourceStat.ino)
    ) {
      validateRuntimeModule(output, rootDir);
      return output;
    }
  }
  return null;
}

/** 仅绑定当前文件，按词法作用域识别局部声明，不读取项目依赖。 */
export function bindRuntimeFile(source: ts.SourceFile): ts.TypeChecker {
  const options = { allowJs: true, noResolve: true, noLib: true, types: [] };
  return ts
    .createProgram([source.fileName], options, {
      ...ts.createCompilerHost(options),
      getSourceFile: () => source,
      fileExists: () => false,
      readFile: () => undefined
    })
    .getTypeChecker();
}

function directlyExported(fn: ts.SignatureDeclaration): boolean {
  if (ts.isExportAssignment(fn.parent)) return true;
  const declaration = ts.isVariableDeclaration(fn.parent) ? fn.parent : fn;
  return !!(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export);
}

/** 只检查无条件执行的模块代码及直接导出的函数，不推断条件分支和可选依赖。 */
function unboundCommonJsReference(source: ts.SourceFile) {
  let checker: ts.TypeChecker | undefined;
  const candidates: ts.Identifier[] = [];
  const guarded = new Set<string>();
  const visit = (node: ts.Node, conditional: boolean): void => {
    if (ts.isTypeOfExpression(node) && ts.isIdentifier(node.expression))
      guarded.add(node.expression.text);
    if (!conditional && ts.isIdentifier(node)) {
      const parent = node.parent;
      if (
        (node.text === 'require' &&
          ts.isCallExpression(parent) &&
          parent.expression === node &&
          !parent.questionDotToken) ||
        ((ts.isPropertyAccessExpression(parent) ||
          ts.isElementAccessExpression(parent)) &&
          parent.expression === node &&
          !parent.questionDotToken &&
          (node.text === 'exports' ||
            (node.text === 'module' &&
              ts.isPropertyAccessExpression(parent) &&
              parent.name.text === 'exports')))
      )
        candidates.push(node);
    }
    const guardedBranch =
      conditional ||
      ts.isIfStatement(node) ||
      ts.isSwitchStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isTryStatement(node) ||
      (ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) ||
      (ts.isFunctionLike(node) && !directlyExported(node));
    ts.forEachChild(node, (child) => visit(child, guardedBranch));
  };
  visit(source, false);
  for (const candidate of candidates) {
    if (guarded.has(candidate.text)) continue;
    // 使用 TS 模式避免 JS 推断把 exports.foo = ... 自身当成局部声明。
    checker ??= bindRuntimeFile(source);
    if (!checker.getSymbolAtLocation(candidate)) return candidate.text;
  }
}

/** 对确定性语法错配做构建期检查，保留局部绑定与用户已有的编译产物。 */
export function validateRuntimeModule(file: string, rootDir: string): void {
  const { format, explicit } = moduleScope(file, rootDir);
  if (!explicit) return;
  const source = ts.createSourceFile(
    'runtime.ts',
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  );
  let mismatch: string | undefined;
  if (format === 'esm') {
    mismatch = unboundCommonJsReference(source);
  } else if (
    ts.isExternalModule(source) ||
    usesImportMetaOrTopLevelAwait(source)
  ) {
    mismatch = 'ES module syntax';
  }
  if (mismatch)
    throw compilationError(
      `Module format mismatch: ${path.relative(rootDir, file)} is parsed as ${format} by Node. ${mismatch} is unavailable here. ` +
        (format === 'esm'
          ? 'Use ES module syntax or a .cjs file.'
          : 'Use CommonJS syntax or a .mjs file.')
    );
}

/** 按 Node/TypeScript 扩展名约定寻找同目录用户产物。 */
export function runtimeJsPath(file: string): string {
  return file.replace(/\.(ts|tsx|mts|cts)$/, (_, ext) =>
    ext === 'mts' ? '.mjs' : ext === 'cts' ? '.cjs' : '.js'
  );
}
