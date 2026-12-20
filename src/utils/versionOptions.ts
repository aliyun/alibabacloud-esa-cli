import type { VersionConfOptions } from '../libs/interface.js';

import type { ProjectConfig } from './fileUtils/interface.js';

function encodeRouteSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // A malformed sequence leaves the whole segment as a literal.
  }
  // Match cloud builds: only a backslash makes a pattern character literal.
  return decoded
    .split(/(\\[\\*?!])/g)
    .map((part, index) =>
      index % 2 === 1
        ? '%' + part.charCodeAt(1).toString(16).toUpperCase()
        : encodeURIComponent(part).replace(/%3F/g, '?')
    )
    .join('');
}

function normalizeRoute(route: string): string {
  return typeof route === 'string' && route.startsWith('/')
    ? route.normalize('NFC').split('/').map(encodeRouteSegment).join('/')
    : route;
}

export function getVersionConfOptions(
  config: Pick<ProjectConfig, 'assets' | 'edgeFunctionFirst'> | null
): VersionConfOptions | undefined {
  const options: VersionConfOptions = {};
  const { edgeFunctionFirst, assets } = config ?? {};
  if (Array.isArray(edgeFunctionFirst)) {
    options.EdgeFunctionFirst = edgeFunctionFirst.map(normalizeRoute);
  } else if (edgeFunctionFirst === true) {
    options.isAllRoutine = true;
  }

  const strategy = assets?.notFoundStrategy;
  if (typeof strategy === 'string' && strategy) {
    options.NotFoundStrategy =
      strategy.toLowerCase() === 'singlepageapplication'
        ? 'SinglePageApplication'
        : strategy;
  }
  if (typeof assets?.htmlHandling === 'string' && assets.htmlHandling) {
    options.HtmlHandling = assets.htmlHandling;
  }
  return Object.keys(options).length ? options : undefined;
}
