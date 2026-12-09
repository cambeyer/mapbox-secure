import {
  decodeEscapes,
  decodeFully,
  invalid,
  isRasterArrayPath,
  isVisibleAscii,
  matchesAnyReading,
  trimTrailingSlashes,
} from './shared.ts';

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
const malformedEscape = /%(?![0-9a-f]{2})/i;
const unreservedEscape = /%(?:[46][1-9a-f]|[57][0-9a]|3[0-9]|2[de]|5f|7e)/gi;

const isSafeSegment = (segment: string) => {
  const decoded = decodeFully(segment);
  return (
    decoded !== undefined &&
    !decoded.includes('\0') &&
    !/^$|^[/\\]/.test(decoded) &&
    decoded.split(/[/\\]/).every((piece) => piece !== '.' && piece !== '..')
  );
};

export const parseTarget = (target: string): Target | null => {
  const separator = target.indexOf('?');
  const raw = separator === -1 ? target : target.slice(0, separator);
  const search = separator === -1 ? '' : target.slice(separator + 1);
  const path = decodeEscapes(raw, unreservedEscape).replace(/(?<=.)\/$/, '');
  const valid =
    target.length <= 4096 &&
    !malformedEscape.test(raw) &&
    /^\/./.test(path) &&
    isVisibleAscii(`${path}${search}`) &&
    !target.includes('#') &&
    !path.includes('\\') &&
    path.slice(1).split('/').every(isSafeSegment);
  return valid ? { path, search } : null;
};

export const isBlockedPath = matchesAnyReading(blockedPath);

export const isSkuTilePath = matchesAnyReading(skuTilePath);

export const isMapSessionPath = matchesAnyReading(/^\/map-sessions\/v1$/);

export const isTileJsonPath = (path: string): boolean => /^\/v4\/[^/]+\.json$/i.test(path);

export const expectsTokenInUrl = (path: string): boolean =>
  isRasterArrayPath(path) || /^\/(?:models|3dtiles)\//i.test(path);

export const pathOf = (target: string): string => target.split('?', 1)[0] ?? '';

export const isValidSku = (sku: unknown): sku is string => typeof sku === 'string' && /^[0-9A-Za-z]{8,64}$/.test(sku);

export const normalizeBasePath = (basePath: string): string => {
  const trimmed = typeof basePath === 'string' ? basePath.trim() : '';
  const normalized = trimTrailingSlashes(trimmed.replace(/^(?!\/)/, '/'));
  const valid =
    basePath === '' ||
    (trimmed !== '' &&
      isVisibleAscii(trimmed) &&
      !/[?#\\*:]|\/\//.test(trimmed) &&
      normalized
        .split('/')
        .slice(1)
        .every((segment) => !['', '.', '..'].includes(segment)));
  return valid ? normalized : invalid('`basePath` must be a path such as "/mapbox"');
};

export const stripBasePath = (url: string, basePath: string): string | null =>
  basePath === '' || url.startsWith(`${basePath}/`)
    ? url.slice(basePath.length)
    : url === basePath || url.startsWith(`${basePath}?`)
      ? `/${url.slice(basePath.length)}`
      : null;
