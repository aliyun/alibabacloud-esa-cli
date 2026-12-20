#! /usr/bin/env node
const fs = require('fs');
const spawn = require('cross-spawn');
const path = require('path');

const getRuntimeNodePath = () => {
  const nodePaths = new Set();
  const launcherDirs = [
    __dirname,
    process.argv[1] ? path.dirname(process.argv[1]) : undefined
  ].filter(Boolean);

  for (const launcherDir of launcherDirs) {
    const pnpmNodeModules = path.resolve(
      launcherDir,
      '..',
      '..',
      '.pnpm',
      'node_modules'
    );

    if (fs.existsSync(pnpmNodeModules)) {
      nodePaths.add(pnpmNodeModules);
    }
  }

  if (process.env.NODE_PATH) {
    for (const nodePath of process.env.NODE_PATH.split(path.delimiter)) {
      if (nodePath) {
        nodePaths.add(nodePath);
      }
    }
  }

  return nodePaths.size > 0 ? Array.from(nodePaths).join(path.delimiter) : '';
};

const main = () => {
  let entryPath;
  if (fs.existsSync(path.join(__dirname, '../dist/index.js'))) {
    entryPath = path.join(__dirname, '../dist/index.js');
  } else if (fs.existsSync(path.join(__dirname, '../index.js'))) {
    entryPath = path.join(__dirname, '../index.js');
  } else {
    throw new Error('Neither dist/index.js nor index.js could be found.');
  }

  const nodePath = getRuntimeNodePath();
  // The cloud step supplies a separate pipe for logs and the EFC check. Inheriting
  // stdio alone would only pass the three standard streams to the CLI.
  const cloudChannel =
    process.argv.includes('--request') &&
    !process.argv.includes('--plan') &&
    process.env.ESA_BUILD_REPORTING?.split(',').some(
      (name) => name === 'command_output' || name === 'efc_check'
    );

  const child = spawn(
    process.execPath,
    ['--no-warnings', ...process.execArgv, entryPath, ...process.argv.slice(2)],
    {
      stdio: cloudChannel ? ['inherit', 'inherit', 'inherit', 3] : 'inherit',
      env: {
        ...process.env,
        ...(nodePath ? { NODE_PATH: nodePath } : {})
      }
    }
  );
  const forward = (signal) => {
    if (process.platform === 'win32' && child.pid) {
      const result = spawn.sync(
        'taskkill',
        ['/pid', String(child.pid), '/T', '/F'],
        {
          windowsHide: true,
          stdio: 'ignore'
        }
      );
      if (result.status === 0) return;
    }
    child.kill(signal);
  };
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  child.once('error', (err) => {
    console.error('Could not start ESA CLI:', err.message);
    process.exitCode = 1;
  });
  child.once('close', (code, signal) => {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code !== null && code >= 0 ? code : 1;
  });
};

if (require.main === module) {
  main();
}
