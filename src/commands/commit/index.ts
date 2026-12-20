import path from 'node:path';

import { intro, outro } from '@clack/prompts';
import chalk from 'chalk';
import { CommandModule, Argv, ArgumentsCamelCase } from 'yargs';

import {
  buildOverrides,
  checkSingleOptions,
  projectBuildOptions
} from '../../build/options.js';
import t from '../../i18n/index.js';
import logger from '../../libs/logger.js';
import promptParameter from '../../utils/prompt.js';
import {
  validateAndInitializeProject,
  generateCodeVersion
} from '../common/utils.js';

const commit: CommandModule = {
  command: 'commit [entry]',
  describe: `📦 ${t('commit_describe').d('Commit your code, save as a new version')}`,
  builder: (yargs: Argv) => {
    return projectBuildOptions(yargs)
      .option('description', {
        alias: 'd',
        describe: t('commit_option_description').d(
          'Description for Functions& Pages/version (skip interactive input)'
        ),
        type: 'string'
      })
      .option('name', {
        alias: 'n',
        describe: t('commit_option_name').d('Functions& Pages name'),
        type: 'string'
      })
      .option('environment', {
        alias: 'e',
        describe: 'Environment whose variables and secrets are bound',
        type: 'string',
        choices: ['staging', 'production'],
        default: 'production'
      });
  },
  handler: async (argv: ArgumentsCamelCase) => {
    const success = await handleCommit(argv);
    if (!success) process.exitCode = 1;
  }
};

export default commit;

export async function handleCommit(argv: ArgumentsCamelCase): Promise<boolean> {
  intro(`Commit an application with ESA`);
  checkSingleOptions(argv);
  const projectInfo = await validateAndInitializeProject(
    argv.name as string | undefined,
    argv.root as string | undefined
  );
  if (!projectInfo) return false;
  let description = argv.description as string | undefined;
  if (
    description === undefined &&
    process.stdin.isTTY &&
    process.stdout.isTTY
  ) {
    description = (await promptParameter<string>({
      type: 'text',
      question: t('commit_version_description').d(
        'Enter a description for the version'
      ),
      label: 'Description',
      defaultValue: ''
    })) as string;
  }
  logger.startSubStep('Generating code version');
  const options = buildOverrides(argv);
  // Historically commit resolves the entry from the invocation directory
  // even when the project configuration was found in a parent directory.
  if (argv.root === undefined && projectInfo.projectRoot !== process.cwd()) {
    const entry = options.erEntry || projectInfo.projectConfig.entry;
    if (typeof entry === 'string' && entry)
      options.erEntry = path.resolve(entry);
  }
  const res = await generateCodeVersion(
    projectInfo,
    description ?? '',
    options,
    (argv.environment as 'staging' | 'production') || 'production'
  );
  const { isSuccess } = res || {};
  if (!isSuccess) {
    logger.endSubStep('Generate version failed');
    return false;
  }
  const codeVersion = res?.res?.data?.CodeVersion;
  if (!codeVersion) {
    logger.endSubStep('Missing CodeVersion in response');
    return false;
  }
  logger.endSubStep(`Version generated: ${codeVersion}`);
  outro(`Code version ${chalk.bold(codeVersion)} generated successfully`);
  return true;
}
