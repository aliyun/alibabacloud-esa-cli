import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import AdmZip from 'adm-zip';
import chalk from 'chalk';

import type { BuildOptions, InitBuildDefaults } from '../../build/types.js';
import { readProjectConfig } from '../../config/read.js';
import t from '../../i18n/index.js';
import { ApiService } from '../../libs/apiService.js';
import {
  CreateRoutineWithAssetsCodeVersionRes,
  GetRoutineReq,
  CreateRoutineWithAssetsCodeVersionReq,
  RoutineEnvironment,
  RoutineCodeVersionMetadata
} from '../../libs/interface.js';
import logger from '../../libs/logger.js';
import { ensureRoutineExists } from '../../utils/checkIsRoutineCreated.js';
import { getRoot } from '../../utils/fileUtils/base.js';
import sleep from '../../utils/sleep.js';
import { checkIsLoginSuccess } from '../utils.js';

export async function commitRoutineWithAssets(
  requestParams: CreateRoutineWithAssetsCodeVersionReq,
  zipBuffer: Buffer
): Promise<{
  isSuccess: boolean;
  res: CreateRoutineWithAssetsCodeVersionRes | null;
} | null> {
  try {
    const server = await ApiService.getInstance();
    const apiResult =
      await server.CreateRoutineWithAssetsCodeVersion(requestParams);

    if (!apiResult?.data?.OssPostConfig) {
      return {
        isSuccess: false,
        res: null
      };
    }

    const ossConfig = apiResult.data.OssPostConfig;

    if (
      !ossConfig.OSSAccessKeyId ||
      !ossConfig.Signature ||
      !ossConfig.Url ||
      !ossConfig.Key ||
      !ossConfig.Policy
    ) {
      console.error('Missing required OSS configuration fields');
      return {
        isSuccess: false,
        res: null
      };
    }

    if (!apiResult.data.CodeVersion) {
      logger.error('Missing CodeVersion in response');
      return { isSuccess: false, res: null };
    }
    let uploadSuccess = false;
    for (let i = 0; i < 3; i++) {
      uploadSuccess = await server.uploadToOss(
        {
          OSSAccessKeyId: ossConfig.OSSAccessKeyId,
          Signature: ossConfig.Signature,
          Url: ossConfig.Url,
          Key: ossConfig.Key,
          Policy: ossConfig.Policy,
          XOssSecurityToken: ossConfig.XOssSecurityToken || ''
        },
        zipBuffer
      );
      if (uploadSuccess) {
        break;
      }
      if (i < 2) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }

    return {
      isSuccess: uploadSuccess,
      res: apiResult
    };
  } catch (error) {
    console.error('Error in createRoutineWithAssetsCodeVersion:', error);
    return {
      isSuccess: false,
      res: null
    };
  }
}

export interface PublishProject {
  projectRoot: string;
  projectName: string;
  projectConfig: Record<string, unknown>;
}

export async function validateAndInitializeProject(
  name?: string,
  root?: string,
  snapshot?: Record<string, unknown>
): Promise<PublishProject | null> {
  const projectRoot = await realpath(path.resolve(root ?? getRoot()));
  if (!(await stat(projectRoot)).isDirectory())
    throw new Error('Project root must be a directory.');
  const projectConfig = snapshot ?? readProjectConfig(projectRoot);
  const projectName =
    name ||
    (typeof projectConfig.name === 'string' && projectConfig.name) ||
    path.basename(projectRoot);
  if (!projectName) {
    logger.notInProject();
    return null;
  }
  logger.projectName = projectName;
  logger.startSubStep('Checking login status');
  if (!(await checkIsLoginSuccess(projectConfig))) {
    logger.endSubStep('Account validation failed');
    return null;
  }
  logger.endSubStep('Logged in');
  return { projectRoot, projectName, projectConfig };
}

/**
 * 通用的routine详情获取函数
 */
export async function getRoutineDetails(projectName: string) {
  const server = await ApiService.getInstance();
  const req: GetRoutineReq = { Name: projectName };
  return await server.getRoutine(req, false);
}

interface TemplateBuildOptions {
  initBuildDefaults?: InitBuildDefaults;
  onTemplateAssets?: (directory: string) => Promise<void>;
}

/** Upload only the file described by this invocation's in-memory result. */
async function readVersionArchive(
  directory: string,
  artifact: { path: string; bytes: number; sha256: string }
) {
  if (artifact.path !== 'index.zip')
    throw new Error('Invalid deployment archive path.');
  const file = path.join(directory, artifact.path);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size !== artifact.bytes)
    throw new Error('The deployment archive changed after the build.');
  const data = await readFile(file);
  if (
    data.length !== artifact.bytes ||
    createHash('sha256').update(data).digest('hex') !== artifact.sha256
  )
    throw new Error('The deployment archive changed after the build.');
  return data;
}

export async function generateCodeVersion(
  project: PublishProject,
  description: string,
  cliOptions: BuildOptions,
  deployEnv?: RoutineEnvironment,
  template: TemplateBuildOptions = {}
) {
  const { runBuild } = await import('../../build/execute.js');
  const { outDir, result, inferredTemplateAssets } = await runBuild({
    root: project.projectRoot,
    projectConfig: project.projectConfig,
    cliOptions,
    initBuildDefaults: template.initBuildDefaults
  });
  if (inferredTemplateAssets)
    await template.onTemplateAssets?.(inferredTemplateAssets);
  if (result.isrCacheDir) {
    throw new Error(
      `This build generated ISR cache in ${path.join(outDir, result.isrCacheDir)}. Local cache upload is not available yet. Use the cloud build to publish this project. No code version was created.`
    );
  }
  const archive = await readVersionArchive(outDir, result.artifact);
  const files = new AdmZip(archive)
    .getEntries()
    .filter((entry) => !entry.isDirectory);
  logger.log(
    `UPLOAD  ${result.artifact.path} (${result.artifact.bytes} bytes, ${files.length} files)`
  );
  // Log paths from the verified deployment ZIP, including generated files.
  for (const entry of files.slice(0, 300)) logger.log(entry.entryName);
  if (files.length > 300) logger.log(`... ${files.length - 300} more files`);
  await ensureRoutineExists(project.projectName);
  const { ConfOptions } = result.versionOptions;
  return commitRoutineWithAssets(
    {
      Name: project.projectName,
      CodeDescription: description,
      ExtraInfo: JSON.stringify({ Source: 'CLI' }),
      ...(deployEnv && { DeployEnv: deployEnv }),
      ...(Object.keys(ConfOptions).length > 0 && { ConfOptions })
    },
    archive
  );
}

/**
 * 根据 env 在一个或多个环境部署
 */
export async function deployToEnvironments(
  name: string,
  codeVersion: string,
  env: 'staging' | 'production' | 'all'
): Promise<boolean> {
  if (env === 'all') {
    const isStagingSuccess = await deployCodeVersion(
      name,
      codeVersion,
      'staging'
    );
    const isProdSuccess = await deployCodeVersion(
      name,
      codeVersion,
      'production'
    );
    return isStagingSuccess && isProdSuccess;
  }
  return await deployCodeVersion(name, codeVersion, env);
}

interface DeployOptions extends TemplateBuildOptions {
  name?: string;
  root?: string;
  projectConfig?: Record<string, unknown>;
  cliOptions?: BuildOptions;
  description?: string;
  environment?: RoutineEnvironment | 'all';
  version?: string;
  showPreview?: boolean;
}

export async function commitAndDeployVersion(
  options: DeployOptions
): Promise<boolean> {
  const project = await validateAndInitializeProject(
    options.name,
    options.root,
    options.projectConfig
  );
  if (!project) return false;
  const env = options.environment ?? 'production';
  let version = options.version;
  if (version !== undefined) {
    if (!version.trim()) throw new Error('Specify a version for --version.');
    logger.startSubStep(`Using existing version ${version}`);
  } else {
    const created = await generateCodeVersion(
      project,
      options.description ?? '',
      options.cliOptions ?? {},
      env === 'all' ? undefined : env,
      options
    );
    if (!created?.isSuccess) {
      logger.endSubStep('Generate version failed');
      return false;
    }
    version = created.res?.data?.CodeVersion;
    if (!version) {
      logger.endSubStep('Missing CodeVersion in response');
      return false;
    }
    logger.endSubStep(`Version generated: ${version}`);
  }
  const ok = await deployToEnvironments(project.projectName, version, env);
  if (ok && options.showPreview !== undefined)
    await displayDeploySuccess(
      project.projectName,
      true,
      true,
      options.showPreview
    );
  return ok;
}

/**
 * 通用的版本部署函数
 */
export async function deployCodeVersion(
  name: string,
  codeVersion: string,
  environment: 'staging' | 'production'
): Promise<boolean> {
  const server = await ApiService.getInstance();
  // Ensure the committed code version is ready before deploying
  const isReady = await waitForCodeVersionReady(name, codeVersion, environment);
  if (!isReady) {
    logger.error('The code version is not ready for deployment.');
    return false;
  }
  const isCompatible = await validateCodeVersionTargets(
    name,
    [codeVersion],
    environment
  );
  if (!isCompatible) return false;

  const res = await server.createRoutineCodeDeployment({
    Name: name,
    CodeVersions: [{ Percentage: 100, CodeVersion: codeVersion }],
    Strategy: 'percentage',
    Env: environment
  });

  if (res) {
    return true;
  } else {
    return false;
  }
}

/**
 * Deploy specified multiple versions and their percentages
 */
export async function deployCodeVersions(
  name: string,
  versions: { codeVersion: string; percentage: number }[],
  env: 'staging' | 'production' | 'all'
): Promise<boolean> {
  const server = await ApiService.getInstance();

  const doDeploy = async (
    targetEnv: 'staging' | 'production'
  ): Promise<boolean> => {
    const readiness = await Promise.all(
      versions.map((version) =>
        waitForCodeVersionReady(name, version.codeVersion, targetEnv)
      )
    );
    if (readiness.some((ready) => !ready)) {
      logger.error('One or more code versions are not ready for deployment.');
      return false;
    }

    const isCompatible = await validateCodeVersionTargets(
      name,
      versions.map((version) => version.codeVersion),
      targetEnv
    );
    if (!isCompatible) return false;

    const res = await server.createRoutineCodeDeployment({
      Name: name,
      CodeVersions: versions.map((v) => ({
        Percentage: v.percentage,
        CodeVersion: v.codeVersion
      })),
      Strategy: 'percentage',
      Env: targetEnv
    });
    return !!res;
  };

  if (env === 'all') {
    const s = await doDeploy('staging');
    const p = await doDeploy('production');
    return s && p;
  }
  return await doDeploy(env);
}

export async function validateCodeVersionTargets(
  name: string,
  codeVersions: string[],
  environment: RoutineEnvironment
): Promise<boolean> {
  const server = await ApiService.getInstance();
  const requestedVersions = new Set(codeVersions);
  const metadata = new Map<string, RoutineCodeVersionMetadata>();
  let foundAllVersions = false;
  let lastRequestFailed = false;

  for (let attempt = 0; attempt < 3; attempt++) {
    metadata.clear();
    let listedCount = 0;
    lastRequestFailed = false;

    for (let pageNumber = 1; pageNumber <= 100; pageNumber++) {
      const result = await server.listRoutineCodeVersionsMetadata({
        Name: name,
        PageNumber: pageNumber,
        PageSize: 20
      });
      if (!result) {
        lastRequestFailed = true;
        break;
      }

      for (const version of result.data.CodeVersions) {
        if (version.CodeVersion) metadata.set(version.CodeVersion, version);
      }
      listedCount += result.data.CodeVersions.length;
      foundAllVersions = codeVersions.every((codeVersion) =>
        metadata.has(codeVersion)
      );

      if (
        foundAllVersions ||
        result.data.CodeVersions.length === 0 ||
        listedCount >= result.data.TotalCount
      ) {
        break;
      }
    }

    if (foundAllVersions) break;
    if (attempt < 2) await sleep(500);
  }

  if (lastRequestFailed) {
    logger.error('Unable to verify code version environment bindings.');
    return false;
  }

  const missingVersions = [...requestedVersions].filter(
    (codeVersion) => !metadata.has(codeVersion)
  );
  if (missingVersions.length > 0) {
    logger.error(`Code version not found: ${missingVersions.join(', ')}.`);
    return false;
  }

  for (const codeVersion of requestedVersions) {
    const deployEnv = metadata.get(codeVersion)?.DeployEnv;
    if (deployEnv && deployEnv !== environment) {
      logger.error(
        `Code version ${chalk.cyan(codeVersion)} is bound to ${deployEnv} and cannot be deployed to ${environment}.`
      );
      return false;
    }
    if (!deployEnv) {
      logger.warn(
        `Code version ${chalk.cyan(codeVersion)} has no environment binding; deploying without an environment-variable snapshot.`
      );
    }
  }

  return true;
}

/**
 * Poll routine code version status until it becomes ready
 */
export async function waitForCodeVersionReady(
  name: string,
  codeVersion: string,
  env: 'staging' | 'production',
  timeoutMs = 5 * 60 * 1000,
  intervalMs = 1000
): Promise<boolean> {
  if (!name || !codeVersion) {
    return false;
  }
  const server = await ApiService.getInstance();
  const start = Date.now();

  logger.startSubStep(`Waiting for code version ${codeVersion} to be ready...`);
  while (Date.now() - start < timeoutMs) {
    try {
      const info = await server.getRoutineCodeVersionInfo({
        Name: name,
        CodeVersion: codeVersion
      });

      const status = info?.data?.Status?.toLowerCase();
      if (status === 'init') {
        await sleep(intervalMs);
        continue;
      } else if (status === 'available') {
        logger.endSubStep(
          `Code version ${chalk.cyan(codeVersion)} is ready for deployment to ${env}.`
        );
        return true;
      } else {
        logger.error(
          `Code version ${chalk.cyan(codeVersion)} build ${status}.`
        );
        return false;
      }
    } catch (e) {
      // swallow and retry until timeout
    }
  }
  logger.error(
    `⏰ Waiting for code version ${chalk.cyan(codeVersion)} timed out.`
  );
  return false;
}

/**
 * 通用的部署成功显示函数
 * 显示部署成功信息、访问链接和后续操作指南
 */
export async function displayDeploySuccess(
  projectName: string,
  showDomainGuide = true,
  showRouteGuide = true,
  showPreview = true
): Promise<void> {
  let visitUrl = '';
  let hasToken = false;
  if (showPreview) {
    const service = await ApiService.getInstance();
    const res = await service.getRoutine({ Name: projectName });
    const defaultUrl = res?.data?.DefaultRelatedRecord;
    visitUrl = defaultUrl ? 'https://' + defaultUrl : '';

    if (visitUrl) {
      const tokenRes = await service.getRoutineAccessToken({
        Name: projectName
      });
      const token = tokenRes?.data?.Token;
      if (token) {
        visitUrl += `?esa_er_token=${token}`;
        hasToken = true;
      }
    }
  }

  const label = chalk.hex('#22c55e');
  const subtle = chalk.gray;
  const orange = chalk.hex('#FFA500');

  logger.block();
  logger.log(
    `${chalk.bold('🚀')} ${chalk.hex('#7C3AED').bold(t('init_deploy_success').d('Deploy Success'))}`
  );
  logger.block();
  logger.log(`${label('APP')}  ${chalk.cyan(projectName || '-')}`);
  if (hasToken) {
    logger.log(
      orange(`⏰  ${t('token_validity_tip').d('Token is valid for 1 hour')}`)
    );
  }
  if (showPreview) {
    logger.log(
      `${label('URL')}  ${visitUrl ? chalk.yellowBright(visitUrl) : subtle('-')}`
    );
  }

  if (projectName) {
    logger.block();
    logger.log(
      `${label('TIP')}  ${t('deploy_success_cd').d('Enter project directory')}: ${chalk.green(`cd ${projectName}`)}`
    );
  }
  if (showDomainGuide) {
    logger.log(
      `${label('TIP')}  ${t('deploy_success_guide').d('Add a custom domain')}: ${chalk.green('esa-cli domain add <DOMAIN>')}`
    );
  }
  if (showRouteGuide) {
    logger.log(
      `${label('TIP')}  ${t('deploy_success_guide_2').d('Add routes for a site')}: ${chalk.green('esa-cli route add -r <ROUTE> -s <SITE>')}`
    );
  }
  if (showPreview) {
    logger.block();
    logger.log(
      subtle(
        t('deploy_url_warn').d(
          'The domain may take some time to take effect, please try again later.'
        )
      )
    );
  }
  logger.block();
}

/**
 * Parse --versions parameter and execute distributed deployment by percentage; print display and percentage allocation after successful deployment
 */
export async function deployWithVersionPercentages(
  nameArg: string | undefined,
  versionsArg: (string | number)[] | undefined,
  env: 'staging' | 'production' | 'all',
  projectPath?: string,
  showPreview = true
): Promise<boolean> {
  const raw = (versionsArg || [])
    .flatMap((v) => String(v).split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  const pairs = raw.map((s) => {
    const [codeVersion, percentStr] = s.split(':');
    return {
      codeVersion: codeVersion?.trim(),
      percentage: Number((percentStr || '').trim())
    };
  });

  if (!pairs.length) {
    logger.error('Deploy failed: invalid --versions format. Use v1:80,v2:20');
    return false;
  }
  if (pairs.length > 2) {
    logger.error('Deploy failed: at most two versions are supported');
    return false;
  }
  if (
    pairs.some(
      (p) => !p.codeVersion || Number.isNaN(p.percentage) || p.percentage < 0
    )
  ) {
    logger.error('Deploy failed: invalid --versions format. Use v1:80,v2:20');
    return false;
  }
  if (pairs.length === 1) {
    if (pairs[0].percentage !== 100) {
      logger.error('Deploy failed: single version must be 100%');
      return false;
    }
  } else if (pairs.length === 2) {
    const sum = pairs[0].percentage + pairs[1].percentage;
    if (sum !== 100) {
      logger.error('Deploy failed: percentages must sum to 100');
      return false;
    }
  }

  const projectInfo = await validateAndInitializeProject(nameArg, projectPath);
  if (!projectInfo) {
    return false;
  }

  const ok = await deployCodeVersions(projectInfo.projectName, pairs, env);
  if (!ok) return false;

  await displayDeploySuccess(projectInfo.projectName, true, true, showPreview);
  logger.block();
  logger.log('📦 Versions rollout:');
  pairs.forEach((p) => {
    logger.log(`- ${p.codeVersion}: ${p.percentage}%`);
  });
  logger.block();
  return true;
}
