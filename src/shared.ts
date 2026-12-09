export const ignore = (): undefined => undefined;

export const PLACEHOLDER_TOKEN = 'pk.eyJ1IjoibWFwYm94LXNlY3VyZSIsImEiOiJwbGFjZWhvbGRlciJ9.bm90LWEtcmVhbC10b2tlbg';
export const TOKEN_HEADER = 'x-mapbox-secure-token';
export const SKU_HEADER = 'x-mapbox-secure-sku';
export const DEFAULT_BASE_PATH = '/mapbox';
export const endedEarlyMessage = 'Mapbox ended the response early';

export const endedEarly = (cause?: unknown): Error =>
  new Error(endedEarlyMessage, cause === undefined ? undefined : { cause });
export const maximumTimerMs = 2_147_483_647;
export const clientParameters: readonly string[] = ['access_token', 'sku'];

export const decodeEscapes = (text: string, pattern = /%[0-9a-f]{2}/gi): string =>
  text.replace(pattern, (sequence) => String.fromCharCode(Number.parseInt(sequence.slice(1), 16)));

const decodings = (text: string, rounds = 4): string[] => {
  const decoded = decodeEscapes(text);
  return decoded === text || rounds === 0 ? [text] : [text, ...decodings(decoded, rounds - 1)];
};

export const decodeFully = (text: string): string | undefined => {
  const last = decodings(text).at(-1) ?? text;
  return decodeEscapes(last) === last ? last : undefined;
};

export const matchesAnyReading =
  (pattern: RegExp) =>
  (path: string): boolean =>
    decodings(path)
      .flatMap((reading) => [reading, reading.replace(/[/\\]+/g, '/')])
      .some((reading) => pattern.test(reading));

export const isRasterArrayPath = matchesAnyReading(/^\/rasterarrays\/v1\//i);

export const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/, '');

export const prefixed = (message: string): string => `mapbox-secure: ${message}`;

export const failure = (message: string): Error => new Error(prefixed(message));

export const invalid = (message: string): never => {
  throw new TypeError(prefixed(message));
};

export const validTimerMs = (value: unknown, name: string): number =>
  typeof value === 'number' && value >= 1 && value <= maximumTimerMs
    ? value
    : invalid(`\`${name}\` must be between 1 and ${maximumTimerMs}`);

export const plainWebUrl = 'must be an http(s) URL without a query or hash';

export const isWebUrl = (url: URL | null | undefined): url is URL => ['http:', 'https:'].includes(url?.protocol ?? '');

export const onAbort = (signal: AbortSignal | undefined, listener: () => void): (() => void) => {
  if (signal?.aborted) listener();
  if (!signal || signal.aborted) return ignore;
  signal.addEventListener('abort', listener, { once: true });
  return () => signal.removeEventListener('abort', listener);
};

export const attempt = <Value, Fallback>(work: () => Value, fallback: Fallback): Value | Fallback => {
  try {
    return work();
  } catch {
    return fallback;
  }
};

export const isObject = (value: unknown): value is Partial<Record<PropertyKey, unknown>> =>
  typeof value === 'object' && value !== null;

export const propertyOf = (value: unknown, key: PropertyKey): unknown => (isObject(value) ? value[key] : undefined);

export const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export const isVisibleAscii = (text: string): boolean => /^[\x21-\x7e]*$/.test(text);

const kinds = { function: 'a function', boolean: 'true or false', string: 'a string' } as const;

export const optional = <Value>(value: Value, kind: keyof typeof kinds, name: string): Value =>
  value === undefined || typeof value === kind ? value : invalid(`${name} must be ${kinds[kind]}`);

const warned = new Set<string>();

export const warnOnce = (code: string, message: string, occasion = code): void => {
  if (warned.has(occasion)) return;
  warned.add(occasion);
  process.emitWarning(prefixed(message), { code });
};

export const getOrCreate = <Key, Value>(map: Map<Key, Value>, key: Key, create: () => Value): Value => {
  const value = map.get(key) ?? create();
  map.set(key, value);
  return value;
};

export const callSafely = <Value>(callback: ((value: Value) => unknown) | undefined, value: Value): void => {
  void new Promise((resolve) => resolve(callback?.(value))).catch(ignore);
};

export const optionsOf = <Options extends object>(
  options: Options | null | undefined,
  names: Record<keyof Options, true>,
  factory: string,
): Options => {
  const given: object = options ?? {};
  if (typeof given !== 'object') return invalid(`${factory} takes an options object`);
  const unknown = Object.keys(given).filter((name) => !Object.hasOwn(names, name));
  if (unknown.length > 0) invalid(`${factory} has no option ${unknown.map((name) => `\`${name}\``).join(', ')}`);
  return Object.fromEntries(Object.entries(given).filter(([, value]) => value !== null)) as Options;
};

export const decodeComponent = (value: string): string | undefined =>
  attempt(() => decodeURIComponent(value), undefined);

export const withoutParameters = (
  search: string,
  names: readonly string[],
  ...added: readonly (string | false | undefined)[]
): string =>
  [
    ...search
      .replace(/^\?/, '')
      .split('&')
      .filter((pair) => {
        const name = (pair.split('=', 1)[0] ?? '').replaceAll('+', ' ');
        return !names.includes((decodeComponent(name) ?? name).toLowerCase());
      }),
    ...added,
  ]
    .filter(Boolean)
    .join('&');

export const asSearch = (query: string): string => (query ? `?${query}` : '');

export const callEach = (callbacks: Iterable<() => void>): void => {
  [...callbacks].forEach((callback) => {
    callback();
  });
};

export const rejectOnAbort = (signal: AbortSignal): Promise<never> =>
  new Promise((_resolve, reject) => {
    onAbort(signal, () => reject(signal.reason));
  });
