import { getVersionConfOptions } from '../utils/versionOptions.js';

export function getVersionOptions(projectConfig: Record<string, unknown>) {
  return { ConfOptions: getVersionConfOptions(projectConfig) ?? {} };
}
