import type { VersionConfOptions } from '../libs/interface.js';

import type { ProjectConfig } from './fileUtils/interface.js';

function encodeRouteSegment(segment: string): string {
  // Keep escaped and percent-encoded pattern characters literal across submissions.
  return segment
    .split(/(\\[\\*?!]|%(?:2a|3f|21|5c))/gi)
    .map((part, index) => {
      if (index % 2 === 1) {
        return part.startsWith('%')
          ? part.toUpperCase()
          : '%' + part.charCodeAt(1).toString(16).toUpperCase();
      }
      let text = part;
      try {
        text = decodeURIComponent(part);
      } catch {
        // A stray percent sign is part of the original path.
      }
      return encodeURIComponent(text.normalize('NFC')).replace(/%3F/g, '?');
    })
    .join('');
}

function normalizeRoute(route: string): string {
  return typeof route === 'string' && route.startsWith('/')
    ? route.split('/').map(encodeRouteSegment).join('/')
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
