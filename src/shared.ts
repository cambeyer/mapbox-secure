export const PLACEHOLDER_TOKEN = 'pk.eyJ1IjoibWFwYm94LXNlY3VyZSIsImEiOiJwbGFjZWhvbGRlciJ9.bm90LWEtcmVhbC10b2tlbg';
export const TOKEN_HEADER = 'x-mapbox-secure-token';
export const SKU_HEADER = 'x-mapbox-secure-sku';
export const DEFAULT_BASE_PATH = '/mapbox';
export const maximumTimerMs = 2_147_483_647;
export const clientParameters: readonly string[] = ['access_token', 'sku'];

export const isRasterArrayPath = (path: string): boolean => /^\/rasterarrays\/v1\//i.test(path);

export const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/, '');

export const invalid = (message: string): never => {
  throw new TypeError(`mapbox-secure: ${message}`);
};

export const decodeComponent = (value: string): string | undefined => {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
};

export const withoutParameters = (search: string, names: readonly string[]): string =>
  search
    .replace(/^\?/, '')
    .split('&')
    .filter((pair) => {
      const name = (pair.split('=', 1)[0] ?? '').replaceAll('+', ' ');
      return pair !== '' && !names.includes(decodeComponent(name) ?? name);
    })
    .join('&');
