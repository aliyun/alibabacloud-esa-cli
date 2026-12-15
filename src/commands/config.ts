import fs from 'fs';
import os from 'os';

import spawn from 'cross-spawn';
import { CommandModule, ArgumentsCamelCase, Argv } from 'yargs';

import t from '../i18n/index.js';
import logger from '../libs/logger.js';
import { projectConfigPath, cliConfigPath } from '../utils/fileUtils/index.js';

const getDefaultEditor = (): string => {
  // Use environment variable if set
  if (process.env.EDITOR) {
    return process.env.EDITOR;
  }
  // Platform-specific default editors
  if (os.platform() === 'win32') {
    return 'notepad';
  }
  return 'vi';
};

const editConfigFile = (configPath: string) => {
  const editor = getDefaultEditor();
  spawn(editor, [configPath], {
    stdio: 'inherit'
  });
};

const check: CommandModule = {
  command: 'config',
  describe: `📝 ${t('config_describe').d('Create a project configuration or edit local and global settings')}`,
  builder: (yargs: Argv) => {
    return yargs
      .command(
        'init',
        t('config_init_describe').d(
          'Preview and create esa.jsonc for an existing project'
        ),
        (args) =>
          args
            .option('root', {
              type: 'string',
              requiresArg: true,
              describe: t('config_init_root').d('Project directory')
            })
            .option('name', {
              type: 'string',
              requiresArg: true,
              describe: t('config_init_name').d('Project name')
            })
            .option('yes', {
              alias: 'y',
              type: 'boolean',
              describe: t('config_init_yes').d(
                'Save the suggested configuration without prompting'
              )
            }),
        async (argv) => {
          try {
            if (argv.local || argv.global) {
              throw new Error(
                t('config_init_edit_conflict').d(
                  'Use config init without -l or -g.'
                )
              );
            }
            const { initializeProjectConfig } =
              await import('../config/init.js');
            await initializeProjectConfig(argv);
          } catch (error) {
            console.error(
              error instanceof Error ? error.message : String(error)
            );
            process.exitCode = 1;
          }
        }
      )
      .option('local', {
        alias: 'l',
        describe: t('config_local_describe').d('Edit local config file'),
        type: 'boolean',
        default: false
      })
      .option('global', {
        alias: 'g',
        describe: t('config_global_describe').d('Edit global config file'),
        type: 'boolean',
        default: false
      })
      .usage(`${t('common_usage').d('Usage')}: esa-cli config [init | -l | -g]`)
      .check((argv: ArgumentsCamelCase) => {
        if (argv._[1] !== 'init' && !argv.local && !argv.global) {
          yargs.showHelp();
        }
        return true;
      });
  },
  handler: (argv: ArgumentsCamelCase) => {
    if (argv.local) {
      if (fs.existsSync(projectConfigPath)) {
        editConfigFile(projectConfigPath);
      } else {
        logger.error(
          t('config_local_not_exist').d('Local config file does not exist')
        );
      }
    } else if (argv.global) {
      editConfigFile(cliConfigPath);
    }
  }
};

export default check;
