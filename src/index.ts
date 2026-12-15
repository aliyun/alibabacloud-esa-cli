import chalk from 'chalk';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

import build from './commands/build.js';
import commit from './commands/commit/index.js';
import config from './commands/config.js';
import deploy from './commands/deploy/index.js';
import deployments from './commands/deployments/index.js';
import dev from './commands/dev/index.js';
import domainCommand from './commands/domain/index.js';
import environmentCommand from './commands/env/index.js';
import init from './commands/init/index.js';
import lang from './commands/lang.js';
import login from './commands/login/index.js';
import logout from './commands/logout.js';
import routeCommand from './commands/route/index.js';
import routine from './commands/routine/index.js';
import secretCommand from './commands/secret/index.js';
import site from './commands/site/index.js';
import t from './i18n/index.js';
import logger from './libs/logger.js';
import { handleCheckVersion, checkCLIVersion } from './utils/checkVersion.js';
import { getCliConfig } from './utils/fileUtils/index.js';

const cliName = process.env.ALIBABA_CLOUD_ESA_CLI_COMPAT_MODE || 'esa-cli';

const main = async () => {
  const argv = hideBin(process.argv);
  const cliConfig = getCliConfig();
  const esa = yargs(argv)
    .strict()
    .fail((msg, err) => {
      if (msg) console.error(msg);
      if (err) console.error(err);
      process.exit(1);
    })
    .scriptName(cliName)
    .locale(cliConfig?.lang || 'en')
    .version(false)
    .wrap(null)
    .help()
    .middleware(async (argv) => {
      if (argv.debug) {
        logger.setLogLevel('debug');
      }
      // Offline planning must not prompt or contact the registry.
      if (
        argv.skipUpdateCheck ||
        argv._[0] === 'build' ||
        (argv._[0] === 'config' && argv._[1] === 'init')
      ) {
        return;
      }
      try {
        // Pass current command (first positional) so version check can decide prompting behavior
        await checkCLIVersion(
          (argv._ && argv._[0] ? String(argv._[0]) : '') as string
        );
      } catch (e) {
        console.log(e);
        console.log('error');
      }
    })
    .epilogue(
      `${t('main_epilogue').d('For more information, visit ESA')}: ${chalk.underline.blue('https://www.aliyun.com/product/esa')}`
    )
    .options('version', {
      describe: t('main_version_describe').d('Show version'),
      alias: 'v'
    })
    .options('help', {
      describe: t('main_help_describe').d('Show help'),
      alias: 'h'
    })
    .options('debug', {
      describe: t('dev_option_debugger').d('Output debug logs'),
      type: 'boolean',
      default: false
    })
    .options('skip-update-check', {
      describe: t('main_skip_update_check').d('Skip CLI version update check'),
      type: 'boolean',
      default: false
    });

  esa.command(
    '*',
    false,
    () => {},
    (args) => {
      if (args._.length > 0) {
        // Unknown command
        console.error(
          t('common_sub_command_fail').d(
            `Use ${cliName} <command> -h to see help`
          )
        );
        process.exit(1);
      } else {
        if (args.v) {
          handleCheckVersion();
        } else if (args.h || args.help) {
          esa.showHelp('log');
        } else {
          esa.showHelp('log');
        }
      }
    }
  );

  esa.command(init);

  esa.command(dev);

  esa.command(build);

  esa.command(commit);

  esa.command(deploy);

  esa.command(deployments);

  esa.command(environmentCommand);

  esa.command(secretCommand);

  esa.command(routine);

  esa.command(site);

  esa.command(domainCommand);

  esa.command(routeCommand);

  esa.command(login);

  esa.command(logout);

  esa.command(config);

  esa.command(lang);

  esa.group(['help', 'version'], 'Options:');

  esa.parse();
};

main();
