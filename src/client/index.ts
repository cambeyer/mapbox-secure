import {
  asSearch,
  clientParameters,
  DEFAULT_BASE_PATH,
  failure,
  getOrCreate,
  invalid,
  isRasterArrayPath,
  isVisibleAscii,
  isWebUrl,
  optional,
  optionsOf,
  PLACEHOLDER_TOKEN,
  SKU_HEADER,
  TOKEN_HEADER,
  trimTrailingSlashes,
  validTimerMs,
  withoutParameters,
} from '../shared.ts';
import { configure, type MapboxGlNamespace, parseUrl } from './gl.ts';
import { createKeeper, defaultTokenTimeoutMs } from './keeper.ts';
import type { ClientTokenResponse } from './token-response.ts';

export type { MapboxGlFunctions, MapboxGlNamespace, MapboxGlProperties } from './gl.ts';
export type { ClientTokenResponse } from './token-response.ts';
export { PLACEHOLDER_TOKEN, SKU_HEADER, TOKEN_HEADER };

export interface SecureMapboxOptions {
  /** Where your mapbox-secure endpoint is mounted: a path on this origin or an absolute URL. Default `/mapbox`. */
  baseUrl?: string | undefined;
  /** Per-user token mode: fetch a short-lived token from your backend. Omit to use your session cookie. Pass `signal` on to `fetch`. */
  getToken?: ((request: { signal: AbortSignal }) => Promise<ClientTokenResponse>) | undefined;
  /** How long one `getToken` call may take before it counts as failed and is retried. Default 15000. */
  tokenTimeoutMs?: number | undefined;
  /** Called once for each failed background attempt to get a token (the first rejects `ready`); errors it throws are ignored. Default: `console.warn` for the first failure until a token arrives again. */
  onTokenError?: ((error: unknown) => void) | undefined;
  /** The origin GL JS's public WebAssembly decoders (and, with the default export, its RTL shaper and PMTiles plugin) load from. Default `https://api.mapbox.com`; `false` leaves them on the endpoint's origin. */
  staticAssetsOrigin?: string | false | undefined;
}

export interface RequestParameters {
  url: string;
  headers?: Record<string, string>;
}

export interface SecureMapbox {
  readonly baseUrl: string;
  /** Settles with the first attempt to get a token: resolves on success (at once in cookie mode), rejects on failure or `stop()`. */
  readonly ready: Promise<void>;
  /** Pass as the Map `transformRequest` option. */
  transformRequest: (
    url: string,
    resourceType?: string,
    request?: { signal?: AbortSignal | undefined },
  ) => RequestParameters | Promise<RequestParameters>;
  refreshToken: () => Promise<void>;
  /** Forgets the token, ignores `getToken` calls in flight and fetches a new token, e.g. on switching users; settles like `ready`. */
  reset: () => Promise<void>;
  /** A `fetch` for plugins: sends `https://api.mapbox.com` URLs and endpoint URLs through the endpoint with the token, and passes other URLs on. It may replace `globalThis.fetch`. */
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Stops refreshing and forgets the per-user token, e.g. on logout or unmount. */
  stop: () => void;
}

const sessionReportIntervalMs = 2_000;
const mapboxApiOrigin = 'https://api.mapbox.com';
const baseUrlMessage = '`baseUrl` must be a path such as "/mapbox" or an http(s) URL';
const requestFields = [
  'method',
  'signal',
  'credentials',
  'cache',
  'redirect',
  'referrer',
  'referrerPolicy',
  'integrity',
  'keepalive',
  'mode',
] as const;

const reportedSessions = new Map<string, Map<string, number>>();
const passedOn = new WeakMap<typeof fetch, typeof fetch>();
const platformFetch = globalThis.fetch;
const forwardedBy = new WeakMap<RequestInit, ReadonlySet<object>>();
const looped = new WeakSet<RequestInit>();
const markable = (init?: RequestInit): RequestInit =>
  new Proxy(init ?? {}, { get: (target, key) => Reflect.get(target, key) });
const loopMessage =
  'the global fetch leads back into secure.fetch; install fetch wrappers that call secure.fetch after importing mapbox-secure/client';

const without = (url: URL, names: readonly string[], ...added: string[]) => {
  url.search = asSearch(withoutParameters(url.search, names, ...added));
  return url;
};

export const secureMapbox = (mapboxgl: MapboxGlNamespace, given: SecureMapboxOptions = {}): SecureMapbox => {
  const options = optionsOf(
    given,
    { baseUrl: true, getToken: true, tokenTimeoutMs: true, onTokenError: true, staticAssetsOrigin: true },
    'secureMapbox()',
  );
  const requested = options.baseUrl ?? DEFAULT_BASE_PATH;
  if (typeof requested !== 'string' || /[?#]/.test(requested) || !isVisibleAscii(requested)) {
    invalid(`${baseUrlMessage}, without ? or #`);
  }
  const absolute = /^[a-z][a-z\d+.-]*:/i.test(requested);
  if (!absolute && (/^\/[/\\]/.test(requested) || requested.includes('\\'))) {
    invalid(baseUrlMessage);
  }
  const rooted = absolute || requested.startsWith('/') ? requested : `/${requested}`;
  const resolved = parseUrl(rooted, globalThis.location?.href);
  if (!resolved) {
    return invalid(
      globalThis.location
        ? baseUrlMessage
        : 'secureMapbox() ran outside the browser (during server rendering?); call it in the browser, for example in useEffect or a component loaded with next/dynamic and { ssr: false }, or pass an absolute baseUrl',
    );
  }
  if (!isWebUrl(resolved)) invalid('`baseUrl` must be an http(s) URL');
  const basePath = trimTrailingSlashes(resolved.pathname);
  const baseUrl = `${resolved.origin}${basePath}`;
  const tokenTimeoutMs = validTimerMs(options.tokenTimeoutMs ?? defaultTokenTimeoutMs, 'tokenTimeoutMs');
  const assetsOrigin =
    options.staticAssetsOrigin === false ? undefined : parseUrl(options.staticAssetsOrigin ?? mapboxApiOrigin);
  const plainOrigin = isWebUrl(assetsOrigin) && assetsOrigin.href === `${assetsOrigin.origin}/`;
  if (options.staticAssetsOrigin !== false && !plainOrigin) {
    invalid('`staticAssetsOrigin` must be an http(s) origin such as https://cdn.example.com, or false');
  }
  const getToken = optional(options.getToken, 'function', '`getToken`');
  const onTokenError = optional(options.onTokenError, 'function', '`onTokenError`');
  const gl = configure(mapboxgl);
  gl.point(baseUrl);
  if (assetsOrigin) gl.rehome(resolved.origin, assetsOrigin.origin);
  const keeper = createKeeper({ getToken, tokenTimeoutMs, onTokenError, baseUrl });
  const sessions = getOrCreate(reportedSessions, baseUrl, () => new Map<string, number>());
  const captured = passedOn.get(globalThis.fetch) ?? globalThis.fetch;
  const passing = { active: false };
  const passOn = (input: RequestInfo | URL, init?: RequestInit, seen: ReadonlySet<object> = new Set()) => {
    const marked = markable(init);
    forwardedBy.set(marked, new Set([...seen, passing]));
    passing.active = true;
    try {
      return captured(input, marked);
    } finally {
      passing.active = false;
    }
  };

  const tokenHeaders = (token: string | undefined): Record<string, string> => (token ? { [TOKEN_HEADER]: token } : {});

  const reportSession = (sku: string) => {
    if ((sessions.get(sku) ?? Number.NEGATIVE_INFINITY) > performance.now()) return;
    sessions.set(sku, Number.POSITIVE_INFINITY);
    const retryLater = () => sessions.set(sku, performance.now() + sessionReportIntervalMs);
    void Promise.resolve()
      .then(() =>
        passOn(`${baseUrl}/map-sessions/v1?sku=${encodeURIComponent(sku)}`, {
          headers: tokenHeaders(keeper.token()),
        }),
      )
      .then((response) => {
        if (!response.ok) retryLater();
      }, retryLater);
  };

  const endpointUrl = (url: string) => {
    const parsed = parseUrl(url, globalThis.location?.href);
    return parsed?.origin === resolved.origin &&
      (parsed.pathname === basePath || parsed.pathname.startsWith(`${basePath}/`))
      ? parsed
      : undefined;
  };

  const endpointTarget = (href: string) => {
    const parsed = parseUrl(href, globalThis.location?.href ?? resolved.href);
    return parsed?.origin === mapboxApiOrigin
      ? new URL(`${baseUrl}${parsed.pathname}${parsed.search}`)
      : parsed && endpointUrl(parsed.href);
  };

  const build = (parsed: URL, resourceType: string | undefined, token: string | undefined): RequestParameters => {
    const sku = parsed.searchParams.get('sku');
    if (sku && keeper.valid(0)) reportSession(sku);
    const headersIgnored = resourceType === 'Model' && !gl.modelHeaders;
    if (headersIgnored || isRasterArrayPath(parsed.pathname.slice(basePath.length))) {
      return {
        url: (token ? without(parsed, ['access_token'], `access_token=${encodeURIComponent(token)}`) : parsed).href,
      };
    }
    return {
      url: without(parsed, clientParameters).href,
      headers: { ...(sku ? { [SKU_HEADER]: sku } : {}), ...tokenHeaders(token) },
    };
  };

  const secure: SecureMapbox = {
    baseUrl,
    ready: keeper.ready,
    transformRequest: (url, resourceType, request) => {
      const parsed = endpointUrl(url);
      return parsed
        ? keeper.fresh(
            request?.signal,
            () => build(parsed, resourceType, keeper.token()),
            () => build(parsed, resourceType, undefined),
          )
        : { url };
    },
    fetch: (input, init) => {
      const seen = init && forwardedBy.get(init);
      if (init && looped.has(init)) return Promise.reject(failure(loopMessage));
      if (passing.active || seen?.has(passing)) {
        const marked = markable(init);
        looped.add(marked);
        return platformFetch(input, marked);
      }
      if (seen) return passOn(input, init, seen);
      return Promise.resolve().then(() => {
        const original = typeof input === 'object' && 'url' in input ? input : undefined;
        const target = endpointTarget(original?.url ?? String(input));
        if (!target) return passOn(input, init);
        const destination = without(target, ['access_token']);
        const send = async (token: string | undefined) => {
          const source = new Request(original ?? destination, init);
          return passOn(destination, {
            ...Object.fromEntries(requestFields.map((field) => [field, source[field]])),
            headers: { ...Object.fromEntries(source.headers), ...tokenHeaders(token) },
            body: source.body && (await source.arrayBuffer()),
            ...(init?.priority ? { priority: init.priority } : {}),
          });
        };
        return keeper.fresh(
          init?.signal ?? original?.signal,
          () => send(keeper.token()),
          () => send(undefined),
        );
      });
    },
    refreshToken: keeper.refresh,
    reset: keeper.reset,
    stop: keeper.stop,
  };
  passedOn.set(secure.fetch, captured);
  return secure;
};
