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

export const optionsOf = <Options extends object>(
  options: Options | null | undefined,
  names: readonly (keyof Options & string)[],
  factory: string,
): Options => {
  if (options === undefined || options === null) return {} as Options;
  if (typeof options !== 'object') return invalid(`${factory} takes an options object`);
  const unknown = Object.keys(options).filter((name) => !(names as readonly string[]).includes(name));
  if (unknown.length > 0) invalid(`${factory} has no option ${unknown.map((name) => `"${name}"`).join(', ')}`);
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== null)) as Options;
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
