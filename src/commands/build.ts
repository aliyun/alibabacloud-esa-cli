import type { CommandModule } from 'yargs';

import {
  buildOverrides,
  checkSingleOptions,
  projectBuildOptions
} from '../build/options.js';
import t from '../i18n/index.js';

const build: CommandModule = {
  command: 'build [entry]',
  describe: t('build_describe').d(
    'Build and package static assets, edge functions, and server applications'
  ),
  builder: (args) =>
    projectBuildOptions(args)
      .option('plan', {
        type: 'boolean',
        describe: t('build_plan').d(
          'Show the build plan without installing dependencies or building'
        )
      })
      .option('request', {
        type: 'string',
        requiresArg: true,
        describe: t('build_request').d('Read a build request from a JSON file')
      })
      .option('toolchain', { type: 'string', requiresArg: true, hidden: true })
      .option('out-dir', {
        type: 'string',
        requiresArg: true,
        describe: t('build_out_dir').d(
          'Output directory for build artifacts or plan.json'
        )
      }),
  handler: async (argv) => {
    try {
      checkSingleOptions(argv);
      const options = {
        root: argv.root as string | undefined,
        requestPath: argv.request as string | undefined,
        toolchainPath: argv.toolchain as string | undefined,
        outDir: argv.outDir as string | undefined,
        cliOptions: buildOverrides(argv)
      };
      if (argv.plan) {
        const { printBuildPlan } = await import('../build/plan.js');
        await printBuildPlan(options);
        return;
      }
      const { runBuild } = await import('../build/execute.js');
      const { outDir, result } = await runBuild(options);
      console.log(
        `${t('build_output').d('Build output')}: ${outDir} (${result.artifact.bytes} bytes)`
      );
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      const status = (error as { exitCode?: number })?.exitCode;
      process.exitCode = status && status > 0 && status < 256 ? status : 1;
    }
  }
};

export default build;
