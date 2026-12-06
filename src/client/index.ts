import {
  clientParameters,
  DEFAULT_BASE_PATH,
  isRasterArrayPath,
  PLACEHOLDER_TOKEN,
  SKU_HEADER,
  TOKEN_HEADER,
  trimTrailingSlashes,
  withoutParameters,
} from '../shared.ts';

export { PLACEHOLDER_TOKEN, SKU_HEADER, TOKEN_HEADER };

export interface MapboxGlNamespace {
  accessToken: string | null | undefined;
  baseApiUrl: string | null | undefined;
  dracoUrl?: string;
  meshoptUrl?: string;
  buildingGenUrl?: string;
}

export type ClientTokenResponse = string | { token: string; expiresAt?: number | string };

export interface SecureMapboxOptions {
  /** Where your mapbox-secure endpoint is mounted: a path on this origin or an absolute URL. Default `/mapbox`. */
  baseUrl?: string;
  /** Per-user token mode: fetch a short-lived token from your backend. Omit to use your session cookie. */
  getToken?: () => Promise<ClientTokenResponse>;
  /** Called when a background token refresh fails (it keeps retrying). */
  onTokenError?: (error: unknown) => void;
  /** Where GL JS's public WebAssembly decoders load from. Default `https://api.mapbox.com`; `false` keeps your origin. */
  staticAssetsOrigin?: string | false;
}

export interface RequestParameters {
  url: string;
  headers?: Record<string, string>;
}

export interface SecureMapbox {
  readonly baseUrl: string;
  /** Resolves once the first token is available (immediately in cookie mode). */
  readonly ready: Promise<void>;
  /** Pass as the Map `transformRequest` option. */
  transformRequest: (url: string, resourceType?: string) => RequestParameters | Promise<RequestParameters>;
  refreshToken: () => Promise<void>;
  stop: () => void;
}

const minimumDelayMs = 1_000;
const expiryMarginMs = 30_000;
const initialBackoffMs = 2_000;
const maximumBackoffMs = 60_000;
const requestRefreshMarginMs = 5_000;

const decodeClaims = (token: string): { iat?: unknown; exp?: unknown } => {
  try {
    const payload = (token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, '='))) ?? {};
  } catch {
    return {};
  }
};

const toMilliseconds = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value * 1000 : undefined;

const parseTokenResponse = (response: ClientTokenResponse) => {
  const token = typeof response === 'string' ? response : response?.token;
  if (typeof token !== 'string' || token === '') throw new Error('mapbox-secure: getToken() returned no token');
  if (token.startsWith('s')) {
    throw new Error('mapbox-secure: getToken() returned a token starting with "s", which GL JS refuses');
  }
  const declared = typeof response === 'string' ? undefined : response.expiresAt;
  const declaredAt = typeof declared === 'string' ? Date.parse(declared) : declared;
  const claims = decodeClaims(token);
  const issuedAt = toMilliseconds(claims.iat);
  const expiresAt = Number.isFinite(declaredAt) ? declaredAt : toMilliseconds(claims.exp);
  return {
    token,
    expiresAt: expiresAt !== undefined && issuedAt !== undefined ? Date.now() + expiresAt - issuedAt : expiresAt,
  };
};

export const secureMapbox = (mapboxgl: MapboxGlNamespace, options: SecureMapboxOptions = {}): SecureMapbox => {
  const resolved = URL.parse(options.baseUrl ?? DEFAULT_BASE_PATH, globalThis.location?.href);
  if (!resolved) {
    throw new TypeError('mapbox-secure: secureMapbox() must run in the browser (or be given an absolute baseUrl)');
  }
  if (!['http:', 'https:'].includes(resolved.protocol)) {
    throw new TypeError('mapbox-secure: baseUrl must be an http(s) URL');
  }
  const basePath = trimTrailingSlashes(resolved.pathname);
  const baseUrl = `${resolved.origin}${basePath}`;
  mapboxgl.baseApiUrl = baseUrl;
  mapboxgl.accessToken = PLACEHOLDER_TOKEN;

  if (options.staticAssetsOrigin !== false) {
    const cdn = new URL(options.staticAssetsOrigin ?? 'https://api.mapbox.com').origin;
    (['dracoUrl', 'meshoptUrl', 'buildingGenUrl'] as const).forEach((key) => {
      const current = URL.parse(String(mapboxgl[key]));
      if (current?.origin === resolved.origin && current.pathname.startsWith('/mapbox-gl-js/')) {
        mapboxgl[key] = `${cdn}${current.pathname}`;
      }
    });
  }

  const { getToken } = options;
  const reportError = (error: unknown) => options.onTokenError?.(error);
  const browserDocument = globalThis.document;
  const state: {
    token: string;
    expiresAt?: number | undefined;
    inflight?: Promise<void> | undefined;
    timer?: ReturnType<typeof setTimeout> | undefined;
    backoff: number;
    retryAt: number;
    stopped: boolean;
    reportedSessions: Set<string>;
  } = {
    token: PLACEHOLDER_TOKEN,
    backoff: initialBackoffMs,
    retryAt: 0,
    stopped: false,
    reportedSessions: new Set(),
  };

  const schedule = (delay: number) => {
    clearTimeout(state.timer);
    state.timer =
      state.stopped || !getToken
        ? undefined
        : setTimeout(() => void refreshToken().catch(reportError), Math.max(minimumDelayMs, delay));
  };

  const refreshToken = (): Promise<void> => {
    if (!getToken) return Promise.resolve();
    state.inflight ??= Promise.resolve()
      .then(getToken)
      .then(parseTokenResponse)
      .then(
        ({ token, expiresAt }) => {
          Object.assign(state, { token, expiresAt, backoff: initialBackoffMs, retryAt: 0 });
          mapboxgl.accessToken = token;
          const remaining = (expiresAt ?? Number.POSITIVE_INFINITY) - Date.now();
          if (Number.isFinite(remaining)) schedule(Math.min(remaining * 0.75, remaining - expiryMarginMs));
        },
        (error: unknown) => {
          schedule(state.backoff);
          state.retryAt = Date.now() + state.backoff;
          state.backoff = Math.min(state.backoff * 2, maximumBackoffMs);
          throw error;
        },
      )
      .finally(() => {
        state.inflight = undefined;
      });
    return state.inflight;
  };

  const expiringWithin = (milliseconds: number) =>
    state.expiresAt !== undefined && state.expiresAt - Date.now() < milliseconds;

  const onVisible = () => {
    if (browserDocument?.visibilityState === 'visible' && expiringWithin(expiryMarginMs * 2)) {
      refreshToken().catch(reportError);
    }
  };

  const ready = refreshToken();
  ready.catch(() => undefined);
  if (getToken) browserDocument?.addEventListener('visibilitychange', onVisible);

  const tokenHeaders = (): Record<string, string> =>
    getToken && state.token !== PLACEHOLDER_TOKEN ? { [TOKEN_HEADER]: state.token } : {};

  const reportSession = (sku: string) => {
    if (state.reportedSessions.has(sku)) return;
    state.reportedSessions.add(sku);
    const forget = () => state.reportedSessions.delete(sku);
    void fetch(`${baseUrl}/map-sessions/v1?sku=${encodeURIComponent(sku)}`, { headers: tokenHeaders() }).then(
      (response) => {
        if (response.status >= 500) forget();
      },
      forget,
    );
  };

  const build = (url: string): RequestParameters => {
    const parsed = new URL(url);
    const sku = parsed.searchParams.get('sku');
    if (sku && (!getToken || (state.token !== PLACEHOLDER_TOKEN && !expiringWithin(0)))) reportSession(sku);
    if (isRasterArrayPath(parsed.pathname.slice(basePath.length))) return { url };
    const search = withoutParameters(parsed.search, clientParameters);
    parsed.search = search ? `?${search}` : '';
    return {
      url: parsed.href,
      headers: { ...(sku ? { [SKU_HEADER]: sku } : {}), ...tokenHeaders() },
    };
  };

  return {
    baseUrl,
    ready,
    transformRequest: (url) =>
      url !== baseUrl && !url.startsWith(`${baseUrl}/`)
        ? { url }
        : getToken &&
            Date.now() >= state.retryAt &&
            (state.token === PLACEHOLDER_TOKEN || expiringWithin(requestRefreshMarginMs))
          ? refreshToken().then(
              () => build(url),
              () => build(url),
            )
          : build(url),
    refreshToken,
    stop: () => {
      state.stopped = true;
      clearTimeout(state.timer);
      browserDocument?.removeEventListener('visibilitychange', onVisible);
    },
  };
};
