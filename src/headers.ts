import type { IncomingHttpHeaders } from 'node:http';

const forwardedRequestHeaders = ['accept', 'accept-language', 'if-none-match', 'if-modified-since', 'user-agent'];
const forwardedResponseHeaders = [
  'content-type',
  'etag',
  'last-modified',
  'expires',
  'content-range',
  'accept-ranges',
  'retry-after',
  'content-language',
];
const sharedCacheDirectives = ['public', 'private', 's-maxage', 'proxy-revalidate'];
export const decodableEncodings = ['br', 'gzip', 'deflate'];
const maximumCacheSeconds = 2_592_000;
const binaryContentType =
  /^(?:image\/|font\/|model\/|application\/(?:x-protobuf|protobuf|vnd\.mapbox-vector-tile|octet-stream|x-font-|font-))/i;

export const acceptsEncoding = (header: string | null, encoding: string): boolean => {
  const entries = (header ?? '').split(',').map((entry) => {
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
  const encodings = decodableEncodings.filter((encoding) => acceptsEncoding(incoming.get('accept-encoding'), encoding));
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

const privateCacheControl = (value: string | undefined): string =>
  [
    'private',
    ...(value ?? '')
      .split(',')
      .map((directive) => directive.trim())
      .flatMap((directive) => {
        const [name = '', argument = ''] = directive.split('=').map((part) => part.trim().toLowerCase());
        if (name === '' || sharedCacheDirectives.includes(name)) return [];
        if (name !== 'max-age') return [directive];
        const seconds = Number.parseInt(argument.replaceAll('"', ''), 10);
        return Number.isFinite(seconds) && seconds >= 0 ? [`max-age=${Math.min(seconds, maximumCacheSeconds)}`] : [];
      }),
  ].join(', ');

export const responseHeaders = (upstream: IncomingHttpHeaders, redact: (value: string) => string): Headers =>
  new Headers([
    ...forwardedResponseHeaders.flatMap((name): [string, string][] => {
      const value = upstream[name];
      return typeof value === 'string' ? [[name, redact(value)]] : [];
    }),
    ['cache-control', redact(privateCacheControl(upstream['cache-control']))],
    ['x-content-type-options', 'nosniff'],
    ['content-security-policy', "sandbox; default-src 'none'"],
  ]);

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
