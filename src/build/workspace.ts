import {
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync
} from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { assetLocation, invalidAssetPath, within } from './assetPaths.js';
import type { BackendContext } from './backend.js';
import { commandEnvironment } from './commands.js';
import type { BuildInputFiles } from './inputFiles.js';
import type { BuildTools } from './toolchain.js';
import type { BuildPlan, PlanInput } from './types.js';

// PCG rewrites package scripts and lockfiles. Give it a writable source tree,
// with sibling workspace packages when the selected project belongs to one.
function workspaceRoot(project: string) {
  for (let dir = project; ; dir = path.dirname(dir)) {
    if (
      lstatSync(path.join(dir, 'pnpm-workspace.yaml'), {
        throwIfNoEntry: false
      })?.isFile()
    )
      return dir;
    const manifest = path.join(dir, 'package.json');
    if (lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) {
      if (JSON.parse(readFileSync(manifest, 'utf8')).workspaces) return dir;
    }
    if (
      path.dirname(dir) === dir ||
      lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })
    )
      break;
  }
  return project;
}

// Local builds can use a nested workspace in a Git checkout.
function gitRoot(source: string) {
  for (let dir = source; ; dir = path.dirname(dir)) {
    const git = lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false });
    // A worktree marker identifies its checkout, but its external metadata
    // is not part of the source tree and must not be followed.
    if (git)
      return git.isDirectory() || git.isFile()
        ? { root: dir, metadata: git.isDirectory() }
        : undefined;
    if (dir === path.dirname(dir)) return;
  }
}

// Go loads every module listed by the nearest go.work, even for a build
// that does not import the other modules. Go itself is installed later.
function* goWorkModules(project: string, boundary: string) {
  for (let dir = project; ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'go.work');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) {
      if (dir === boundary) return;
      continue;
    }
    if (!stat.isFile()) return;
    let block = false;
    for (const raw of readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (/^use\s*\(\s*(?:\/\/.*)?$/.test(line)) {
        block = true;
        continue;
      }
      if (line.startsWith(')')) block = false;
      if (!block && !/^use\s/.test(line)) continue;
      const value = block ? line : line.slice(3).trim();
      if (!value || value.startsWith('//')) continue;
      const token = /^("(?:[^"\\]|\\.)*"|[^\s"'\x60()]+?)\s*(?:\/\/.*)?$/.exec(
        value
      )?.[1];
      if (!token) continue;
      const name: string = token.startsWith('"') ? JSON.parse(token) : token;
      const module = path.resolve(dir, name);
      const manifest = path.join(module, 'go.mod');
      if (
        path.win32.isAbsolute(name) ||
        !within(boundary, module) ||
        (lstatSync(module, { throwIfNoEntry: false }) &&
          realpathSync(module) !== module)
      )
        throw new Error(
          'go.work use must point to a directory inside the repository.'
        );
      if (lstatSync(manifest, { throwIfNoEntry: false })?.isFile())
        yield module;
    }
    return;
  }
}

// Copy the state needed for HEAD, history, tags and the index. A clone's
// config, reflogs and FETCH_HEAD can contain authenticated remote URLs.
async function copyGitMetadata(
  repo: string,
  dest: string,
  inputs: BuildInputFiles
) {
  const source = path.join(repo, '.git');
  const entries = new Set([
    'HEAD',
    'index',
    'objects',
    'refs',
    'packed-refs',
    'shallow'
  ]);
  await cp(source, path.join(dest, '.git'), {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter(file) {
      if (file === source) return true;
      const [name, child] = path.relative(source, file).split(path.sep);
      if (!entries.has(name) || (name === 'objects' && child === 'info'))
        return false;
      const stat = lstatSync(file);
      return (
        (stat.isDirectory() || stat.isFile()) && !inputs.includes(file, stat)
      );
    }
  });
}

async function copySource(
  input: PlanInput,
  plan: BuildPlan,
  boundary: string,
  workDir: string,
  outDir: string,
  inputs: BuildInputFiles
) {
  const source = workspaceRoot(input.projectRoot);
  const repo = gitRoot(source);
  const checkout = path.join(workDir, 'source');
  const layout = within(boundary, source) ? boundary : source;
  const map = (file: string) =>
    path.join(checkout, path.relative(layout, file));
  const { start } = assetLocation(
    input.projectRoot,
    boundary,
    plan.assetsDirectory,
    plan.assetsSource
  );
  // Preserve relative paths for generated and pre-existing shared assets.
  // Copy only the selected workspace and assets, not unrelated sibling projects.
  const selected = [source];
  const goModules: string[] = [];
  // The builder resolves version files upwards. Preserve its search boundary
  // and Python manifest stops without copying unrelated workspaces.
  if (plan.language && within(boundary, source)) {
    const names = [
      '.python-version',
      'pyproject.toml',
      'Pipfile.lock',
      'Pipfile',
      'requirements.frozen.txt',
      'requirements-frozen.txt',
      'requirements.txt',
      'requirements.in',
      'requirements/prod.txt',
      'go.mod',
      'go.work'
    ];
    for (let dir = source; dir !== boundary;) {
      dir = path.dirname(dir);
      for (const name of names) {
        const file = path.join(dir, name);
        if (
          lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
          realpathSync(file) === file
        )
          selected.push(file);
      }
    }
    const framework = plan.language.framework;
    if (
      (!process.env.GOWORK || process.env.GOWORK === 'auto') &&
      (framework === 'go' ||
        (framework === undefined && plan.frameworks.includes('go')))
    ) {
      for (const dir of goWorkModules(input.projectRoot, boundary)) {
        if (within(source, dir)) continue;
        if (within(dir, source)) {
          // A root module must not turn a nested build into a full checkout.
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (
              entry.isFile() &&
              (entry.name === 'go.sum' ||
                (/^[^._].*\.go$/.test(entry.name) &&
                  !entry.name.endsWith('_test.go')))
            )
              selected.push(path.join(dir, entry.name));
          }
        } else {
          goModules.push(dir);
        }
      }
      selected.push(...goModules);
    }
  }
  // Local CLI entries may live outside the workspace copied for PCG or EFC.
  // Resolve those against the original checkout, never relative to a temp dir.
  const entry = plan.erEntry && path.resolve(input.projectRoot, plan.erEntry);
  let useOriginalEntry = !!entry && !within(source, entry);
  let assetTree: string | undefined;
  if (!within(source, start)) selected.push(start);
  if (plan.assetsDirectory) {
    try {
      assetTree = realpathSync(start);
      if (!within(boundary, assetTree)) throw invalidAssetPath();
      if (assetTree !== start && !within(source, assetTree))
        selected.push(assetTree);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw invalidAssetPath();
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  const copyRoot = selected.length === 1 ? source : layout;
  const exclude = new Set([workDir, outDir]);
  const cleanInstall =
    plan.install.required &&
    /^npm\s+ci(?:\s|$)/.test(plan.install.command.trim());
  // A link inside a shared assets directory may refer to another file in
  // the same checkout. Copy its target too, keeping the link relative.
  const linked = new Set<string>();
  const copy = (tree: string) =>
    cp(tree, map(tree), {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
      filter(file) {
        if (file === copyRoot) return true;
        if (
          tree === copyRoot &&
          copyRoot !== source &&
          !selected.some((dir) => within(dir, file) || within(file, dir))
        )
          return false;
        const name = path.basename(file);
        if (
          exclude.has(file) ||
          ['.git', '.esa', '.pcg'].includes(name) ||
          (cleanInstall && name === 'node_modules')
        )
          return false;
        const stat = lstatSync(file);
        if (inputs.includes(file, stat)) return false;
        if (
          goModules.length &&
          stat.isDirectory() &&
          !selected.some((dir) => within(file, dir)) &&
          goModules.some((dir) => within(dir, file)) &&
          (name === 'node_modules' ||
            lstatSync(path.join(file, 'go.mod'), { throwIfNoEntry: false }))
        )
          return false;
        if (stat.isSymbolicLink()) {
          const target = readlinkSync(file);
          const resolved = path.resolve(path.dirname(file), target);
          if (inputs.includes(resolved)) return false;
          if (
            entry &&
            within(file, entry) &&
            !(assetTree && within(assetTree, file)) &&
            (path.isAbsolute(target) || !within(source, resolved))
          ) {
            useOriginalEntry = true;
            return false;
          }
          if (path.isAbsolute(target) || !within(layout, resolved))
            throw invalidAssetPath();
          if (
            (tree !== copyRoot || (assetTree && within(assetTree, file))) &&
            !selected.some((dir) => within(dir, resolved)) &&
            !within(outDir, resolved) &&
            lstatSync(resolved, { throwIfNoEntry: false })
          ) {
            let physical: string;
            try {
              physical = realpathSync(resolved);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                return false;
              throw invalidAssetPath();
            }
            if (!within(boundary, physical) || within(physical, file))
              throw invalidAssetPath();
            if (within(outDir, physical) || inputs.includes(physical))
              return false;
            if (
              path
                .relative(boundary, physical)
                .split(path.sep)
                .some((part) => ['.git', '.esa', '.pcg'].includes(part))
            )
              return false;
            linked.add(resolved);
          }
        }
        return true;
      }
    });
  await copy(copyRoot);
  for (const file of linked) await copy(file);
  if (entry && (useOriginalEntry || path.isAbsolute(plan.erEntry)))
    plan.erEntry = useOriginalEntry ? entry : map(entry);
  if (repo?.metadata) await copyGitMetadata(repo.root, map(repo.root), inputs);
  return {
    root: map(input.projectRoot),
    assetBoundary: map(boundary),
    workspaceOutput: within(layout, outDir) ? map(outDir) : undefined
  };
}

export async function createWorkspace(
  input: PlanInput,
  plan: BuildPlan,
  allowed: boolean,
  warnings: string[],
  outDir: string,
  inputs: BuildInputFiles,
  tools: BuildTools
) {
  const workDir = await mkdtemp(
    path.join(realpathSync(os.tmpdir()), 'esa-build-')
  );
  const cleanup = () =>
    rm(workDir, { recursive: true, force: true, maxRetries: 3 });
  try {
    const sourceRoot = input.projectRoot;
    // The cloud runner already provides a per-job checkout. Only local CLI
    // users need a copy for tools that rewrite sources and dependencies.
    const isolated =
      !input.requestMode &&
      (plan.tasks.includes('meta') ||
        (allowed && (plan.requiresEfc || !!plan.language)));
    const boundary =
      input.sourceOrigin === 'upload'
        ? sourceRoot
        : input.requestMode
          ? realpathSync(process.cwd())
          : (gitRoot(sourceRoot)?.root ?? sourceRoot);
    const { root, assetBoundary, workspaceOutput } = isolated
      ? await copySource(input, plan, boundary, workDir, outDir, inputs)
      : {
          root: sourceRoot,
          assetBoundary: boundary,
          workspaceOutput: undefined
        };
    if (
      isolated &&
      plan.assetsSource === 'cli' &&
      path.isAbsolute(plan.assetsDirectory) &&
      within(sourceRoot, plan.assetsDirectory)
    ) {
      plan.assetsDirectory = path.join(
        root,
        path.relative(sourceRoot, plan.assetsDirectory)
      );
    }
    const fcDir = path.join(workDir, 'fc');
    await mkdir(fcDir);
    const ctx: BackendContext = {
      log: input.requestMode ? (message) => console.log(message) : () => {},
      root,
      // Upload assets are scoped to the project, but the builder still
      // searches the checkout for version files, as in TestStep.
      repoRoot: input.requestMode ? realpathSync(process.cwd()) : assetBoundary,
      tools,
      workDir,
      fcDir,
      plan,
      allowed,
      warnings,
      requestMode: input.requestMode,
      config: input.projectConfig ?? {},
      requestedNode: input.environment?.nodeVersion,
      env: commandEnvironment(root),
      contentKind: input.contentKind ?? 'source'
    };
    return { ctx, cleanup, assetBoundary, workspaceOutput };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
