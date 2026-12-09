import { isBlockedPath, type Target } from './paths.ts';
import { allowedMethods, methodRefusal } from './respond.ts';
import type { DenyReason, FetchSite } from './types.ts';

type Denial = readonly [reason: DenyReason, status: number, message: string, headers?: Record<string, string>];

const maximumParameters = 200;
const misreadPair = /^\?|(?:\]|%5d)=/i;

const queryProblem = (target: Target, parameters: URLSearchParams) => {
  const pairs = target.search.split('&');
  const names = [...parameters.keys()];
  const problems: [boolean, string][] = [
    [new Set(names).size !== names.length, 'Repeated query parameters'],
    [pairs.length > maximumParameters, `More than ${maximumParameters} query parameters`],
    [pairs.some((pair) => misreadPair.test(pair)), 'Query parameters that Mapbox would read differently'],
    [names.some((name) => /[[\]]/.test(name)), 'Query parameter names with brackets'],
    [/%00|%(?![0-9a-f]{2})/i.test(target.search), 'Query parameters with NUL bytes or malformed escapes'],
  ];
  return problems.find(([applies]) => applies)?.[1];
};

export const admit = (
  method: string,
  fetchSite: string | null,
  allowedFetchSites: readonly FetchSite[],
  target: Target | null,
  parameters: URLSearchParams,
): Target | Denial => {
  if (!allowedMethods.includes(method)) return ['method-not-allowed', ...methodRefusal];
  if (fetchSite !== null && !allowedFetchSites.some((site) => site === fetchSite)) {
    return [
      'cross-site',
      403,
      `Requests with Sec-Fetch-Site "${fetchSite}" are not allowed: the page is on another origin than this endpoint (see allowedFetchSites)`,
    ];
  }
  if (!target) return ['invalid-path', 400, 'Invalid path'];
  const problem = queryProblem(target, parameters);
  if (problem) return ['invalid-path', 400, `${problem} are not allowed`];
  return isBlockedPath(target.path) ? ['blocked-path', 403, 'This Mapbox API is not available here'] : target;
};
