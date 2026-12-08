import { invalid, trimTrailingSlashes } from './shared.ts';

export interface Target {
  path: string;
  search: string;
}

const blockedPath =
  /^\/(?:(?:tokens|uploads|datasets|tilesets|analytics|accounts?|scopes|statistics|billing)(?:\/|$)|(?:styles|fonts)\/v\d+\/[^/]+\/?$)/i;
const coordinate = String.raw`(?=[^/,]*\d)[^/,]+`;
const skuTilePath = new RegExp(
  String.raw`^\/(?:v4|raster\/v1|rasterarrays\/v1|3dtiles\/v1)\/[^/]+\/${coordinate}\/${coordinate}\/(?=[^/,]*\d)[^/]+$`,
  'i',
);
const unsafeEscape = /%(?:2f|5c|00)|%(?![0-9a-f]{2})/i;
const unreservedEscape = /%(?:[46][1-9a-f]|[57][0-9a]|3[0-9]|2[de]|5f|7e)/gi;

const canonical = (path: string) =>
  path.replace(unreservedEscape, (sequence) => String.fromCharCode(Number.parseInt(sequence.slice(1), 16)));

export const parseTarget = (target: string): Target | null => {
  const separator = target.indexOf('?');
  const raw = separator === -1 ? target : target.slice(0, separator);
  const search = separator === -1 ? '' : target.slice(separator + 1);
  const path = canonical(raw);
  const valid =
    target.length <= 4096 &&
    !unsafeEscape.test(raw) &&
    /^\/[\x21-\x7e]+$/.test(path) &&
    /^[\x21-\x7e]*$/.test(search) &&
    !target.includes('#') &&
    !/\\|\/\//.test(path) &&
    path
      .slice(1)
      .split('/')
      .every((segment) => segment !== '.' && segment !== '..');
  return valid ? { path: path.replace(/(?<=.)\/$/, ''), search } : null;
};

export const isBlockedPath = (path: string): boolean => blockedPath.test(path);

export const isSkuTilePath = (path: string): boolean => skuTilePath.test(path);

export const isMapSessionPath = (path: string): boolean => /^\/map-sessions\/v1$/.test(path);

export const isValidSku = (sku: unknown): sku is string => typeof sku === 'string' && /^[0-9A-Za-z]{8,64}$/.test(sku);

export const normalizeBasePath = (basePath: string): string => {
  const normalized =
    typeof basePath === 'string' && /^\/?[\x21-\x7e]*$/.test(basePath.trim()) && !/[?#\\]|:\/\//.test(basePath)
      ? trimTrailingSlashes(basePath.trim().replace(/^(?!\/)/, '/'))
      : '/.';
  const patternLike = typeof basePath !== 'string' || basePath.trim() === '' || /\/\/|[*:]/.test(basePath);
  return patternLike && basePath !== ''
    ? invalid('`basePath` must be a path such as "/mapbox"')
    : normalized
          .split('/')
          .slice(1)
          .some((segment) => ['', '.', '..'].includes(segment))
      ? invalid('`basePath` must be a path such as "/mapbox"')
      : normalized;
};

export const stripBasePath = (url: string, basePath: string): string | null =>
  basePath === '' || url.startsWith(`${basePath}/`)
    ? url.slice(basePath.length)
    : url === basePath || url.startsWith(`${basePath}?`)
      ? `/${url.slice(basePath.length)}`
      : null;
