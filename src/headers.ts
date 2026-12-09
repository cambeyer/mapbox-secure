import type { IncomingHttpHeaders } from 'node:http';

const forwardedRequestHeaders = ['accept', 'accept-language', 'if-none-match', 'if-modified-since', 'user-agent'];
const forwardedResponseHeaders = [
  'content-type',
  'etag',
  'last-modified',
  'date',
  'content-range',
  'accept-ranges',
  'retry-after',
  'content-language',
];
const sharedCacheDirectives = ['public', 'private', 's-maxage', 'proxy-revalidate'];
const upstreamEncodings = ['gzip'];
const maximumCacheSeconds = 2_592_000;
const maximumAgeSeconds = 2_147_483_648;
const heuristicFraction = 10;
const heuristicStatuses = [200, 203, 206];
const revalidatingDirectives = ['no-cache', 'no-store', 'must-revalidate'];
const staleDirectives = ['stale-while-revalidate', 'stale-if-error'];
const wellQuoted = /^(?:[^"]|"(?:[^"\\]|\\.)*")*$/;
const binaryContentType =
  /^(?:image\/|font\/|model\/|application\/(?:x-protobuf|protobuf|vnd\.mapbox-vector-tile|octet-stream|x-font-|font-))/i;

export const headerList = (value: unknown): string[] =>
  String(value ?? '')
    .split(',')
    .map((item) => item.trim());

export const acceptsEncoding = (header: string | null, encoding: string): boolean => {
  const entries = headerList(header).map((entry) => {
    const [name = '', ...parameters] = entry.split(';').map((part) => part.trim().toLowerCase());
    return { name, refused: parameters.some((parameter) => /^q=0(?:\.0*)?$/.test(parameter)) };
  });
  const match = entries.find(({ name }) => name === encoding) ?? entries.find(({ name }) => name === '*');
  return match?.refused === false;
};

export const upstreamHeaders = (
  incoming: Headers,
  referer: string | undefined,
  range: string | undefined,
): Record<string, string> => {
  const encodings = upstreamEncodings.filter((encoding) => acceptsEncoding(incoming.get('accept-encoding'), encoding));
  return Object.fromEntries([
    ...[...forwardedRequestHeaders, ...(range === undefined ? [] : ['if-range'])].flatMap((name) => {
      const value = incoming.get(name);
      return value === null ? [] : [[name, value]];
    }),
    ...(range === undefined ? [] : [['range', range]]),
    ['accept-encoding', encodings.length ? encodings.join(', ') : 'identity'],
    ...(referer ? [['referer', referer]] : []),
  ]);
};

const validAge = (value: string | undefined): number | undefined =>
  value !== undefined && /^\s*\d+\s*$/.test(value) ? Math.min(Number(value), maximumAgeSeconds) : undefined;

const months = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
const clockTime = '\\d{2}:\\d{2}:\\d{2}';
const zonedHttpDate = new RegExp(
  `^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \\d{2} (?:${months}) \\d{4}|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, \\d{2}-(?:${months})-\\d{2}) ${clockTime} GMT$`,
);
const asctimeDate = new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:${months}) [ \\d]\\d ${clockTime} \\d{4}$`);

const parseHttpDate = (value: string | undefined): number => {
  const text = value?.trim() ?? '';
  if (zonedHttpDate.test(text)) return Date.parse(text);
  return asctimeDate.test(text) ? Date.parse(`${text} GMT`) : Number.NaN;
};

const responseDate = (date: string | undefined) => parseHttpDate(date) || Date.now();

const wholeSeconds = (milliseconds: number) =>
  Number.isFinite(milliseconds) ? Math.max(0, Math.floor(milliseconds / 1000)) : 0;

const expiresLifetime = ({ expires, date }: IncomingHttpHeaders): number | undefined =>
  expires === undefined ? undefined : wholeSeconds(parseHttpDate(expires) - responseDate(date));

const apparentAge = ({ date }: IncomingHttpHeaders): number => wholeSeconds(Date.now() - parseHttpDate(date));

const heuristicLifetime = ({ 'last-modified': lastModified, date }: IncomingHttpHeaders): number | undefined =>
  lastModified === undefined
    ? undefined
    : wholeSeconds((responseDate(date) - parseHttpDate(lastModified)) / heuristicFraction);

const alwaysRevalidate = (upstream: IncomingHttpHeaders, status: number) =>
  status >= 400 || headerList(upstream.vary).includes('*') || /\bno-cache\b/i.test(String(upstream.pragma ?? ''));

interface Directive {
  name: string;
  text: string;
  capped?: boolean;
}

const privateCacheControl = (
  upstream: IncomingHttpHeaders,
  status: number,
  age: number,
): { value: string; capped: boolean } => {
  const cacheControl = upstream['cache-control'] ?? '';
  if (alwaysRevalidate(upstream, status)) {
    const noStore = /\bno-store\b/i.test(cacheControl);
    return { value: noStore ? 'private, no-store' : 'private, no-cache', capped: false };
  }
  if (!wellQuoted.test(cacheControl)) return { value: 'private, no-cache', capped: false };
  const limit = maximumCacheSeconds + age;
  const maxAge = (seconds: number): Directive => ({
    name: 'max-age',
    text: `max-age=${Math.min(seconds, limit)}`,
    capped: seconds > limit,
  });
  const directives = (cacheControl.match(/(?:[^,"]|"(?:[^"\\]|\\.)*")+/g) ?? [])
    .map((directive) => directive.trim())
    .flatMap((directive): Directive[] => {
      const [rawName = '', ...rest] = directive.split('=');
      const name = rawName.trim().toLowerCase();
      const argument = rest.join('=');
      if (name === '' || sharedCacheDirectives.includes(name)) return [];
      const seconds = /^\d+$/.test(argument) ? Number(argument) : undefined;
      if (staleDirectives.includes(name)) {
        return seconds === undefined ? [] : [{ name, text: `${name}=${Math.min(seconds, maximumCacheSeconds)}` }];
      }
      return [name === 'max-age' ? maxAge(seconds ?? 0) : { name, text: directive }];
    });
  const heuristic =
    heuristicStatuses.includes(status) && !directives.some(({ name }) => revalidatingDirectives.includes(name));
  const lifetime = directives.some(({ name }) => name === 'max-age')
    ? undefined
    : (expiresLifetime(upstream) ?? (heuristic ? heuristicLifetime(upstream) : undefined));
  const all = lifetime === undefined ? directives : [...directives, maxAge(lifetime)];
  return { value: ['private', ...all.map(({ text }) => text)].join(', '), capped: all.some(({ capped }) => capped) };
};

export const responseHeaders = (
  upstream: IncomingHttpHeaders,
  status: number,
  redact: (value: string) => string,
): Headers => {
  const age = validAge(upstream.age);
  const cache = privateCacheControl(upstream, status, Math.max(age ?? 0, apparentAge(upstream)));
  const givesFreshness = /(?:^|,\s*)(?:max-age=|no-cache|no-store)/i.test(cache.value);
  const keepsStoredFreshness = status === 304 && (upstream['cache-control'] === undefined || !givesFreshness);
  const sendsAge = !keepsStoredFreshness && (status !== 304 || age !== undefined || cache.capped);
  return new Headers({
    ...Object.fromEntries(
      forwardedResponseHeaders.flatMap((name): [string, string][] => {
        const value = upstream[name];
        return typeof value === 'string' ? [[name, redact(value)]] : [];
      }),
    ),
    ...(sendsAge ? { age: String(age ?? 0) } : {}),
    ...(keepsStoredFreshness ? {} : { 'cache-control': redact(cache.value) }),
    'x-content-type-options': 'nosniff',
    'content-security-policy': "sandbox; default-src 'none'",
  });
};

const javaScriptContentType =
  /^\s*(?:(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))\s*(?:;|$)/i;

export const isJavaScriptContentType = (contentType: string | undefined): boolean =>
  headerList(contentType).some((piece) => javaScriptContentType.test(piece));

export const isBinaryContentType = (contentType: string | undefined): boolean =>
  binaryContentType.test(contentType ?? '');

export const nodeHeadersToWeb = (headers: IncomingHttpHeaders): Headers =>
  new Headers(
    Object.entries(headers)
      .filter(([name]) => /^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name))
      .flatMap(([name, value]) =>
        (Array.isArray(value) ? value : value === undefined ? [] : [value])
          .filter((item) => !/[\0\r\n]/.test(item))
          .map((item): [string, string] => [name, item]),
      ),
  );
