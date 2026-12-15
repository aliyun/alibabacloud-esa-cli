import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { resolveBuildPlan } from '../build/resolve.js';
import type { BuildPlan, PlanInput } from '../build/types.js';
import t from '../i18n/index.js';
import { getRoot } from '../utils/fileUtils/base.js';
import { promptParameter } from '../utils/prompt.js';

import { projectConfigPathFor } from './read.js';

interface Draft {
  name: string;
  framework?: string;
  entry?: string;
  assets?: { directory: string };
  regionFunction?: { entry: string };
}

function planFor(projectRoot: string, draft?: Draft) {
  return resolveBuildPlan({
    projectRoot,
    projectConfig: { ...draft },
    sourceOrigin: 'local'
  });
}

// A saved preset can narrow detection, for example from Vite + Express to Vite.
function buildInputs(plan: BuildPlan) {
  return [
    plan.tasks,
    plan.conflicts,
    plan.frameworks,
    plan.frameworkMode,
    plan.framework,
    plan.renderMode,
    plan.requiresEfc,
    plan.install.command,
    plan.install.required,
    plan.install.requiredByEr,
    plan.needsApplicationBuild,
    plan.build.kind,
    plan.build.command,
    plan.assetsDirectory,
    plan.erEntry,
    plan.backendEntry,
    plan.language,
    plan.legacyEfcFallback
  ];
}

function suggest(root: string, name: string, detected: BuildPlan): Draft {
  const draft: Draft = { name };
  if (detected.conflicts.length) return draft;
  if (detected.frameworkMode === 'preset' && detected.framework) {
    draft.framework = detected.framework;
  } else if (detected.assetsDirectory) {
    draft.assets = { directory: detected.assetsDirectory };
  }
  if (detected.erEntry) draft.entry = detected.erEntry;
  if (detected.backendEntry)
    draft.regionFunction = { entry: detected.backendEntry };
  try {
    if (
      isDeepStrictEqual(
        buildInputs(detected),
        buildInputs(planFor(root, draft))
      )
    ) {
      return draft;
    }
  } catch {
    // A preset can reject an otherwise valid automatically detected backend.
  }
  return { name };
}

async function adjust(draft: Draft): Promise<Draft> {
  const ask = async (question: string, defaultValue = '') =>
    (
      (await promptParameter<string>({
        type: 'text',
        question,
        defaultValue
      })) as string
    ).trim();
  const name = await ask(t('config_init_name').d('Project name'), draft.name);
  const framework = await ask(
    t('config_init_preset').d(
      'Framework preset (blank for automatic detection)'
    ),
    draft.framework
  );
  const assets = await ask(
    t('config_init_assets').d('Static assets directory (optional)'),
    draft.assets?.directory
  );
  const entry = await ask(
    t('config_init_er').d('Edge Routine entry file (optional)'),
    draft.entry
  );
  const backend = await ask(
    t('config_init_backend').d('Backend entry file (optional)'),
    draft.regionFunction?.entry
  );
  return {
    name,
    ...(framework && { framework }),
    ...(assets && { assets: { directory: assets } }),
    ...(entry && { entry }),
    ...(backend && { regionFunction: { entry: backend } })
  };
}

function checkDestination(root: string) {
  const filename = projectConfigPathFor(root);
  if (fs.existsSync(filename)) {
    throw new Error(
      `${filename} ${t('config_init_exists').d('already exists. Run esa config -l in that directory to edit it.')}`
    );
  }
  return filename;
}

/** A local interactive build may supply missing paths for this invocation. */
export async function completeBuildConfig(input: PlanInput) {
  const config = input.projectConfig ?? {};
  const root = input.projectRoot;
  const draft = await adjust({
    name: typeof config.name === 'string' ? config.name : path.basename(root)
  });
  const updated = { ...config, ...draft };
  const plan = resolveBuildPlan({ ...input, projectConfig: updated });
  if (
    !draft.name ||
    !plan.tasks.length ||
    plan.conflicts.length ||
    plan.frameworkMode === 'unsupported'
  ) {
    throw new Error(
      t('config_init_missing').d(
        'Choose a supported preset, an entry file or a static assets directory in interactive mode.'
      )
    );
  }
  if (!fs.existsSync(projectConfigPathFor(root))) {
    const json = JSON.stringify(draft, null, 2) + '\n';
    console.log(json);
    if (
      await promptParameter({
        type: 'confirm',
        question: t('build_save_config').d('Save these settings to esa.jsonc?'),
        defaultValue: false
      })
    ) {
      fs.writeFileSync(checkDestination(root), json, { flag: 'wx' });
    }
  }
  input.projectConfig = updated;
  return plan;
}

export async function initializeProjectConfig(options: {
  root?: string;
  name?: string;
  yes?: boolean;
}) {
  const root =
    options.root === undefined ? getRoot() : path.resolve(options.root);
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(
      `${t('config_init_invalid_root').d('Project directory does not exist')}: ${root}`
    );
  }
  const filename = checkDestination(root);
  const detected = planFor(root);
  let draft = suggest(
    root,
    (options.name ?? path.basename(root)).trim(),
    detected
  );
  const interactive =
    !options.yes && process.stdin.isTTY && process.stdout.isTTY;
  while (true) {
    const plan = planFor(root, draft);
    const json = JSON.stringify(draft, null, 2) + '\n';
    // Never print or persist project scripts and environment variables.
    console.log(
      `${t('config_init_frameworks').d('Detected frameworks')}: ${detected.frameworks.join(', ') || '-'}`
    );
    console.log(
      `${t('config_init_tasks').d('Build tasks')}: ${plan.tasks.join(', ') || '-'}`
    );
    console.log(`${filename}\n${json}`);
    const problems: string[] = [];
    if (!draft.name)
      problems.push(t('config_init_empty_name').d('Enter a project name.'));
    if (
      plan.conflicts.length ||
      plan.frameworkMode === 'unsupported' ||
      !plan.tasks.length
    ) {
      problems.push(
        t('config_init_missing').d(
          'Choose a supported preset, an entry file or a static assets directory in interactive mode.'
        )
      );
      if (plan.conflicts.length) problems.push(plan.conflicts.join(', '));
    }
    if (problems.length) {
      if (!interactive) throw new Error(problems.join('\n'));
      console.error(problems.join('\n'));
    } else if (options.yes) {
      break;
    } else if (!interactive) {
      console.log(
        t('config_init_preview').d(
          'Preview only. Pass --yes to write esa.jsonc.'
        )
      );
      return;
    }

    const choice = await promptParameter<string>({
      type: 'select',
      question: t('config_init_confirm').d('How would you like to proceed?'),
      choices: [
        ...(!problems.length
          ? [
              {
                value: 'save',
                name: t('config_init_save').d('Create esa.jsonc')
              }
            ]
          : []),
        { value: 'edit', name: t('config_init_adjust').d('Adjust settings') },
        { value: 'cancel', name: t('config_init_cancel').d('Cancel') }
      ]
    });
    if (choice === 'cancel') return;
    if (choice === 'save') break;
    draft = await adjust(draft);
  }

  checkDestination(root);
  fs.writeFileSync(filename, JSON.stringify(draft, null, 2) + '\n', {
    flag: 'wx'
  });
  console.log(t('config_init_created').d('Created esa.jsonc.'));
}
