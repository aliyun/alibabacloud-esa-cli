import { intro, outro } from '@clack/prompts';
import { CommandModule, ArgumentsCamelCase, Argv } from 'yargs';

import {
  buildOverrides,
  checkSingleOptions,
  projectBuildOptions
} from '../../build/options.js';
import t from '../../i18n/index.js';
import {
  commitAndDeployVersion,
  deployWithVersionPercentages
} from '../common/utils.js';

const deploy: CommandModule = {
  command: 'deploy [entry]',
  builder: (yargs: Argv) => {
    return projectBuildOptions(yargs)
      .option('version', {
        alias: 'v',
        requiresArg: true,
        describe: t('deploy_option_version').d(
          'Version to deploy (skip interactive selection)'
        ),
        type: 'string'
      })
      .option('environment', {
        alias: 'e',
        describe: t('deploy_option_environment').d(
          'Environment to deploy to: staging or production (skip interactive selection)'
        ),
        type: 'string',
        choices: ['staging', 'production'],
        default: 'production'
      })
      .option('name', {
        alias: 'n',
        describe: t('deploy_option_name').d('Name of Functions& Pages'),
        type: 'string'
      })
      .option('description', {
        alias: 'd',
        describe: t('deploy_option_description').d(
          'Description of the version'
        ),
        type: 'string'
      })
      .option('preview', {
        describe: t('deploy_option_preview').d(
          'Show the preview URL and access token (use --no-preview to hide)'
        ),
        type: 'boolean',
        default: true
      })
      .option('versions', {
        describe:
          'Deploy two versions with percentages, format: v1:80,v2:20 or repeat --versions v1:80 --versions v2:20',
        requiresArg: true,
        type: 'array'
      });
  },
  describe: `🚀 ${t('deploy_describe').d('Deploy your project')}`,
  handler: async (argv: ArgumentsCamelCase) => {
    if (!(await handleDeploy(argv))) process.exitCode = 1;
  }
};

export async function handleDeploy(argv: ArgumentsCamelCase) {
  intro(`Deploy an application with ESA`);
  checkSingleOptions(argv, 'versions');
  const showPreview = argv.preview !== false;
  const name = argv.name as string | undefined;
  const root = argv.root as string | undefined;
  const environment =
    (argv.environment as 'staging' | 'production') || 'production';
  const version = argv.version as string | undefined;
  if (version !== undefined && !version.trim())
    throw new Error('Specify a version for --version.');
  const success =
    argv.versions !== undefined
      ? await deployWithVersionPercentages(
          name,
          argv.versions as (string | number)[],
          environment,
          root,
          showPreview
        )
      : await commitAndDeployVersion({
          name,
          root,
          environment,
          version,
          showPreview,
          description: (argv.description as string | undefined) ?? '',
          cliOptions: version === undefined ? buildOverrides(argv) : {}
        });
  outro(success ? 'Deploy finished' : 'Deploy failed');
  return success;
}

export default deploy;
