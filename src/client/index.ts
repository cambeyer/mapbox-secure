import {
  clientParameters,
  DEFAULT_BASE_PATH,
  isRasterArrayPath,
  maximumTimerMs,
  PLACEHOLDER_TOKEN,
  SKU_HEADER,
  TOKEN_HEADER,
  trimTrailingSlashes,
  withoutParameters,
} from '../shared.ts';

export { PLACEHOLDER_TOKEN, SKU_HEADER, TOKEN_HEADER };

/** The `mapbox-gl` default export (`import mapboxgl from 'mapbox-gl'`, or the `mapboxgl` script-tag global). */
export interface MapboxGlProperties {
  accessToken: string | null | undefined;
  baseApiUrl: string | null | undefined;
  dracoUrl?: string;
  meshoptUrl?: string;
  buildingGenUrl?: string;
}

/** The `mapbox-gl/esm` module (`import * as mapboxgl from 'mapbox-gl/esm'`). */
export interface MapboxGlFunctions {
  setAccessToken: (token: string) => void;
  setBaseApiUrl: (url: string) => void;
  getDracoUrl?: () => string;
  setDracoUrl?: (url: string) => void;
  getMeshoptUrl?: () => string;
  setMeshoptUrl?: (url: string) => void;
  getBuildingGenUrl?: () => string;
  setBuildingGenUrl?: (url: string) => void;
}

export type MapboxGlNamespace = MapboxGlProperties | MapboxGlFunctions | { default: MapboxGlProperties };

export type ClientTokenResponse = string | { token: string; expiresAt?: number | string };

export interface SecureMapboxOptions {
  /** Where your mapbox-secure endpoint is mounted: a path on this origin or an absolute URL. Default `/mapbox`. */
  baseUrl?: string;
  /** Per-user token mode: fetch a short-lived token from your backend. Omit to use your session cookie. */
  getToken?: () => Promise<ClientTokenResponse>;
  /** Called whenever fetching a token in the background fails. */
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
  /** Stops refreshing and forgets the per-user token, e.g. on logout or unmount. */
  stop: () => void;
}

const minimumDelayMs = 1_000;
const expiryMarginMs = 30_000;
const initialBackoffMs = 2_000;
const maximumBackoffMs = 10_000;
const requestRefreshMarginMs = 5_000;
const assetAccessors = {
  dracoUrl: ['getDracoUrl', 'setDracoUrl'],
  meshoptUrl: ['getMeshoptUrl', 'setMeshoptUrl'],
  buildingGenUrl: ['getBuildingGenUrl', 'setBuildingGenUrl'],
} as const;

type AssetKey = keyof typeof assetAccessors;

const parseUrl = (value: string, base?: string): URL | undefined => {
  try {
    return new URL(value, base);
  } catch {
    return undefined;
  }
};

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
    throw new Error('mapbox-secure: getToken() returned a secret token; return a per-user token from tokens.issue()');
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

const refreshDelay = (remaining: number) =>
  Math.max(remaining / 2, Math.min(remaining * 0.75, remaining - expiryMarginMs));

const configure = (namespace: MapboxGlNamespace) => {
  const { default: unwrapped } = namespace as { default?: unknown };
  const gl = (typeof unwrapped === 'object' && unwrapped !== null ? unwrapped : namespace) as Partial<
    MapboxGlProperties & MapboxGlFunctions
  >;
  const setters = typeof gl.setBaseApiUrl === 'function' && typeof gl.setAccessToken === 'function';
  return {
    point: (baseUrl: string) => {
      if (setters) {
        gl.setBaseApiUrl?.(baseUrl);
        gl.setAccessToken?.(PLACEHOLDER_TOKEN);
        return;
      }
      gl.baseApiUrl = baseUrl;
      gl.accessToken = PLACEHOLDER_TOKEN;
      if (gl.baseApiUrl !== baseUrl || gl.accessToken !== PLACEHOLDER_TOKEN) {
        throw new TypeError(
          "mapbox-secure: could not configure Mapbox GL JS; pass the 'mapbox-gl' default export or the 'mapbox-gl/esm' module",
        );
      }
    },
    asset: (key: AssetKey) => (setters ? gl[assetAccessors[key][0]]?.() : gl[key]),
    setAsset: (key: AssetKey, url: string) => {
      if (setters) gl[assetAccessors[key][1]]?.(url);
      else gl[key] = url;
    },
  };
};

export const secureMapbox = (mapboxgl: MapboxGlNamespace, options: SecureMapboxOptions = {}): SecureMapbox => {
  const resolved = parseUrl(options.baseUrl ?? DEFAULT_BASE_PATH, globalThis.location?.href);
  if (!resolved) {
    throw new TypeError('mapbox-secure: secureMapbox() must run in the browser (or be given an absolute baseUrl)');
  }
  if (!['http:', 'https:'].includes(resolved.protocol)) {
    throw new TypeError('mapbox-secure: baseUrl must be an http(s) URL');
  }
  const basePath = trimTrailingSlashes(resolved.pathname);
  const baseUrl = `${resolved.origin}${basePath}`;
  const gl = configure(mapboxgl);
  gl.point(baseUrl);

  if (options.staticAssetsOrigin !== false) {
    const cdn = new URL(options.staticAssetsOrigin ?? 'https://api.mapbox.com').origin;
    (Object.keys(assetAccessors) as AssetKey[]).forEach((key) => {
      const current = parseUrl(String(gl.asset(key)));
      if (current?.origin === resolved.origin && current.pathname.startsWith('/mapbox-gl-js/')) {
        gl.setAsset(key, `${cdn}${current.pathname}`);
      }
    });
  }

  const { getToken } = options;
  const reportError = (error: unknown) => options.onTokenError?.(error);
  const browserDocument = globalThis.document;
  const state: {
    token: string;
    expiresAt?: number | undefined;
    refreshAt: number;
    inflight?: Promise<void> | undefined;
    timer?: ReturnType<typeof setTimeout> | undefined;
    backoff: number;
    retryAt: number;
    stopped: boolean;
    waiting: (() => void)[];
    reportedSessions: Set<string>;
  } = {
    token: PLACEHOLDER_TOKEN,
    refreshAt: 0,
    backoff: initialBackoffMs,
    retryAt: 0,
    stopped: false,
    waiting: [],
    reportedSessions: new Set(),
  };

  const valid = (marginMs: number) =>
    state.token !== PLACEHOLDER_TOKEN && (state.expiresAt === undefined || state.expiresAt - Date.now() >= marginMs);

  const release = () => {
    state.waiting.splice(0).forEach((resume) => {
      resume();
    });
  };

  const schedule = (delay: number) => {
    clearTimeout(state.timer);
    state.timer =
      state.stopped || !getToken
        ? undefined
        : setTimeout(
            () => {
              state.timer = undefined;
              refreshToken().catch(reportError);
            },
            Math.min(maximumTimerMs, Math.max(minimumDelayMs, delay)),
          );
  };

  const refreshToken = (): Promise<void> => {
    if (!getToken || state.stopped) return Promise.resolve();
    state.inflight ??= Promise.resolve()
      .then(getToken)
      .then(parseTokenResponse)
      .then(
        ({ token, expiresAt }) => {
          if (state.stopped) return;
          const delay = refreshDelay((expiresAt ?? Number.POSITIVE_INFINITY) - Date.now());
          Object.assign(state, {
            token,
            expiresAt,
            refreshAt: Date.now() + delay,
            backoff: initialBackoffMs,
            retryAt: 0,
          });
          if (Number.isFinite(delay)) schedule(delay);
          release();
        },
        (error: unknown) => {
          state.retryAt = Date.now() + state.backoff;
          if (state.waiting.length > 0 || valid(0)) schedule(state.backoff);
          state.backoff = Math.min(state.backoff * 2, maximumBackoffMs);
          throw error;
        },
      )
      .finally(() => {
        state.inflight = undefined;
      });
    return state.inflight;
  };

  const nextToken = (): Promise<void> => {
    if (state.stopped) return Promise.resolve();
    const waiting = new Promise<void>((resume) => state.waiting.push(resume));
    if (state.timer === undefined && state.inflight === undefined) schedule(state.retryAt - Date.now());
    return waiting;
  };

  const freshToken = (): Promise<void> => {
    const fallBack = () => (valid(0) ? undefined : nextToken());
    if (state.inflight !== undefined) return state.inflight.catch(fallBack);
    if (Date.now() < state.retryAt) return Promise.resolve(fallBack());
    return refreshToken().catch((error: unknown) => {
      reportError(error);
      return fallBack();
    });
  };

  const onVisible = () => {
    const now = Date.now();
    if (browserDocument?.visibilityState === 'visible' && now >= state.refreshAt && now >= state.retryAt) {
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

  const endpointUrl = (url: string) => {
    const parsed = parseUrl(url);
    return parsed?.origin === resolved.origin &&
      (parsed.pathname === basePath || parsed.pathname.startsWith(`${basePath}/`))
      ? parsed
      : undefined;
  };

  const build = (parsed: URL): RequestParameters => {
    const sku = parsed.searchParams.get('sku');
    if (sku && (!getToken || valid(0))) reportSession(sku);
    if (isRasterArrayPath(parsed.pathname.slice(basePath.length))) {
      if (getToken && state.token !== PLACEHOLDER_TOKEN) {
        const search = withoutParameters(parsed.search, ['access_token']);
        parsed.search = `?${[search, `access_token=${encodeURIComponent(state.token)}`].filter(Boolean).join('&')}`;
      }
      return { url: parsed.href };
    }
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
    transformRequest: (url) => {
      const parsed = endpointUrl(url);
      if (!parsed) return { url };
      if (!getToken || state.stopped || valid(requestRefreshMarginMs)) return build(parsed);
      return freshToken().then(() => build(parsed));
    },
    refreshToken,
    stop: () => {
      state.stopped = true;
      clearTimeout(state.timer);
      Object.assign(state, { timer: undefined, token: PLACEHOLDER_TOKEN, expiresAt: undefined });
      browserDocument?.removeEventListener('visibilitychange', onVisible);
      release();
    },
  };
};
