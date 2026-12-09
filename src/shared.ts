export const PLACEHOLDER_TOKEN = 'pk.eyJ1IjoibWFwYm94LXNlY3VyZSIsImEiOiJwbGFjZWhvbGRlciJ9.bm90LWEtcmVhbC10b2tlbg';
export const TOKEN_HEADER = 'x-mapbox-secure-token';
export const SKU_HEADER = 'x-mapbox-secure-sku';
export const DEFAULT_BASE_PATH = '/mapbox';
export const endedEarlyMessage = 'Mapbox ended the response early';

export const endedEarly = (options?: ErrorOptions): Error => new Error(endedEarlyMessage, options);
export const maximumTimerMs = 2_147_483_647;
export const clientParameters: readonly string[] = ['access_token', 'sku'];

export const isRasterArrayPath = (path: string): boolean => /^\/rasterarrays\/v1\//i.test(path);

export const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/, '');

export const failure = (message: string): Error => new Error(`mapbox-secure: ${message}`);

export const invalid = (message: string): never => {
  throw new TypeError(`mapbox-secure: ${message}`);
};

export const validTimerMs = (value: unknown, name: string): number =>
  typeof value === 'number' && value >= 1 && value <= maximumTimerMs
    ? value
    : invalid(`\`${name}\` must be between 1 and ${maximumTimerMs}`);

export const plainWebUrl = 'must be an http(s) URL without a query or hash';

export const isWebUrl = (url: URL | null | undefined): url is URL => ['http:', 'https:'].includes(url?.protocol ?? '');

export const callSafely = <Value>(callback: ((value: Value) => unknown) | undefined, value: Value): void => {
  void new Promise((resolve) => resolve(callback?.(value))).catch(() => undefined);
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
