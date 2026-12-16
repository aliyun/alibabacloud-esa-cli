import fs from 'node:fs';
import path from 'node:path';

import toml from '@iarna/toml';
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';

export function projectConfigPathFor(
  root: string,
  requestMode = false
): string {
  const jsonc = path.join(root, 'esa.jsonc');
  if (requestMode || fs.existsSync(jsonc)) return jsonc;
  const legacy = path.join(root, 'esa.toml');
  return fs.existsSync(legacy) ? legacy : jsonc;
}

export function parseConfigText(
  source: string,
  filename: string,
  requestMode = false
): Record<string, unknown> {
  if (filename.endsWith('.toml')) return toml.parse(source);

  const errors: ParseError[] = [];
  const config = parse(source, errors, { allowTrailingComma: true });
  // TestStep accepts partial JSONC results. Local edits must never rewrite them.
  if (requestMode) return config || {};
  if (errors.length) {
    const { offset, error } = errors[0];
    const lines = source.slice(0, offset).split(/\r\n?|\n/);
    throw new Error(
      `${filename}:${lines.length}:${lines[lines.length - 1].length + 1} ${printParseErrorCode(error)}`
    );
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${filename} must contain a JSON object.`);
  }
  return config;
}

/** The caller chooses the project root. A cloud request never searches parents. */
export function readProjectConfig(projectRoot: string, requestMode = false) {
  const filename = projectConfigPathFor(projectRoot, requestMode);
  try {
    return parseConfigText(
      fs.readFileSync(filename, 'utf8'),
      filename,
      requestMode
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    if (!requestMode) throw error;
    console.warn(
      `Failed to read jsonc file ${filename}: ${(error as Error).message}`
    );
    return {};
  }
}
