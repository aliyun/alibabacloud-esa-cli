import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

export function compilationError(message: string) {
  return Object.assign(new Error(message), { code: 'BUILD_FAILED' });
}

const TS_EXTS = ['.ts', '.mts', '.cts'];
const ENTRY_NAMES = ['server', 'index', 'app', 'main'];

export type NodeModuleFormat = 'esm' | 'cjs';

/** 显式扩展名优先，其余模块取最近 package.json（遇到包边界即停止）。 */
export function resolveNodeModuleFormat(
  file: string,
  rootDir: string
): NodeModuleFormat {
  return moduleScope(file, rootDir).format;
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
    if (!/\.[mc]?js$/.test(output)) {
      continue;
    }
    const outputStat = fs.statSync(output, { throwIfNoEntry: false });
    if (
      outputStat?.isFile() &&
      outputStat.mtimeMs >= sourceStat.mtimeMs &&
      (outputStat.dev !== sourceStat.dev || outputStat.ino !== sourceStat.ino)
    ) {
      validateRuntimeModule(output, rootDir);
      return output;
    }
  }
  return null;
}

/** 对确定性语法错配做构建期检查；合法 createRequire 的局部绑定不误判。 */
export function validateRuntimeModule(file: string, rootDir: string): void {
  const { format, explicit } = moduleScope(file, rootDir);
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const bindings = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) bindings.add(decl.name.text);
      }
    }
    if (ts.isImportDeclaration(statement)) {
      if (statement.importClause?.name)
        bindings.add(statement.importClause.name.text);
      const named = statement.importClause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) bindings.add(named.name.text);
      if (named && ts.isNamedImports(named))
        named.elements.forEach((e) => bindings.add(e.name.text));
    }
    if (ts.isFunctionDeclaration(statement) && statement.name)
      bindings.add(statement.name.text);
  }
  let mismatch = false;
  const visit = (node: ts.Node) => {
    // 函数内的调用可能受参数/局部绑定控制，不在保守的顶层检查范围。
    if (ts.isFunctionLike(node)) return;
    if (format === 'esm') {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        !bindings.has('require')
      )
        mismatch = true;
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'module' &&
        node.name.text === 'exports' &&
        !bindings.has('module')
      )
        mismatch = true;
    } else if (
      explicit &&
      (ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        ts.isExportAssignment(node) ||
        (ts.canHaveModifiers(node) &&
          ts
            .getModifiers(node)
            ?.some(
              (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
            )))
    ) {
      mismatch = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (mismatch)
    throw compilationError(
      `Module format mismatch: ${path.relative(rootDir, file)} is parsed as ${format} by Node`
    );
}

/** 按 Node/TypeScript 扩展名约定寻找同目录用户产物。 */
export function runtimeJsPath(file: string): string {
  return file.replace(/\.(ts|tsx|mts|cts)$/, (_, ext) =>
    ext === 'mts' ? '.mjs' : ext === 'cts' ? '.cjs' : '.js'
  );
}
