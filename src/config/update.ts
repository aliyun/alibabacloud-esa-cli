import { isDeepStrictEqual } from 'node:util';

import toml from '@iarna/toml';
import { applyEdits, modify, stripComments } from 'jsonc-parser';

import { parseConfigText } from './read.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

/** Apply only changed leaves, keeping unrelated settings and JSONC comments. */
export function patchProjectConfig(
  filename: string,
  source: string,
  patch: Record<string, unknown>
): string {
  const config = parseConfigText(source, filename);
  const isToml = filename.endsWith('.toml');
  const formattingOptions = {
    insertSpaces: !/^\t/m.test(source),
    tabSize: 2,
    eol: source.includes('\r\n') ? '\r\n' : '\n'
  };
  let text = source;
  let tomlChanged = false;
  const merge = (
    current: Record<string, unknown>,
    delta: Record<string, unknown>,
    keys: string[]
  ) => {
    for (const [key, value] of Object.entries(delta)) {
      const previous = Object.prototype.hasOwnProperty.call(current, key)
        ? current[key]
        : undefined;
      if (value === undefined || isDeepStrictEqual(previous, value)) continue;
      const field = [...keys, key];
      if (isObject(value) && isObject(previous)) {
        merge(previous, value, field);
      } else if (isToml) {
        tomlChanged = true;
        Object.defineProperty(current, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true
        });
      } else {
        text = applyEdits(
          text,
          modify(text, field, value, { formattingOptions })
        );
      }
    }
  };
  merge(config, patch, []);
  if (isToml)
    return tomlChanged ? toml.stringify(config as toml.JsonMap) : source;
  if (text === source) return source;
  // Keep comment-free project files readable by existing strict JSON consumers.
  if (/,\s*[}\]]/.test(text) && stripComments(text) === text) {
    return (
      JSON.stringify(parseConfigText(text, filename), null, 2) +
      formattingOptions.eol
    );
  }
  return text;
}
