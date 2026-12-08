import {
  clientParameters,
  DEFAULT_BASE_PATH,
  isRasterArrayPath,
  maximumTimerMs,
  optionsOf,
  PLACEHOLDER_TOKEN,
  SKU_HEADER,
  TOKEN_HEADER,
  trimTrailingSlashes,
  withoutParameters,
} from '../shared.ts';

export { PLACEHOLDER_TOKEN, SKU_HEADER, TOKEN_HEADER };

/** The `mapbox-gl` default export (`import mapboxgl from 'mapbox-gl'`, or the `mapboxgl` script-tag global). */
export interface MapboxGlProperties {
  version?: string;
  accessToken: string | null | undefined;
  baseApiUrl: string | null | undefined;
  dracoUrl?: string;
  meshoptUrl?: string;
  buildingGenUrl?: string;
}

/** The `mapbox-gl/esm` module (`import * as mapboxgl from 'mapbox-gl/esm'`). */
export interface MapboxGlFunctions {
  version?: string;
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

export type ClientTokenResponse = string | { token: string; expiresAt?: number | string | Date | undefined };

export interface SecureMapboxOptions {
  /** Where your mapbox-secure endpoint is mounted: a path on this origin or an absolute URL. Default `/mapbox`. */
  baseUrl?: string | undefined;
  /** Per-user token mode: fetch a short-lived token from your backend. Omit to use your session cookie. Pass `signal` on to `fetch`. */
  getToken?: ((request: { signal: AbortSignal }) => Promise<ClientTokenResponse>) | undefined;
  /** How long one `getToken` call may take before it counts as failed and is retried. Default 15000. */
  tokenTimeoutMs?: number | undefined;
  /** Called once for each failed background attempt to get a token (the first rejects `ready`). Errors it throws are ignored. */
  onTokenError?: ((error: unknown) => void) | undefined;
  /** The origin GL JS's public WebAssembly decoders load from. Default `https://api.mapbox.com`; `false` leaves GL JS's choice. */
  staticAssetsOrigin?: string | false | undefined;
}

export interface RequestParameters {
  url: string;
  headers?: Record<string, string>;
}

export interface SecureMapbox {
  readonly baseUrl: string;
  /** Settles with the first attempt to get a token: resolves on success (at once in cookie mode), rejects on failure. */
  readonly ready: Promise<void>;
  /** Pass as the Map `transformRequest` option. */
  transformRequest: (
    url: string,
    resourceType?: string,
    request?: { signal?: AbortSignal | undefined },
  ) => RequestParameters | Promise<RequestParameters>;
  refreshToken: () => Promise<void>;
  /** Stops refreshing and forgets the per-user token, e.g. on logout or unmount. */
  stop: () => void;
}

const minimumDelayMs = 1_000;
const expiryMarginMs = 30_000;
const initialBackoffMs = 2_000;
const maximumBackoffMs = 10_000;
const requestRefreshMarginMs = 5_000;
const refreshLeadMs = 2_000;
const reportedSessions = new Map<string, Map<string, number>>();

interface Expiry {
  wall: number;
  monotonic: number;
  skipped: number;
}

const seenTokens = new Map<string, Map<string, Expiry>>();

const seenFor = (baseUrl: string) => {
  const known = seenTokens.get(baseUrl) ?? new Map<string, Expiry>();
  seenTokens.set(baseUrl, known);
  return known;
};

const deviceClock = { offset: Date.now() - performance.now(), skipped: 0, jumps: 0 };

const followDeviceClock = () => {
  const offset = Date.now() - performance.now();
  const shift = offset - deviceClock.offset;
  if (Math.abs(shift) <= clockStepMs) return;
  Object.assign(deviceClock, {
    offset,
    skipped: deviceClock.skipped + Math.max(0, shift),
    jumps: deviceClock.jumps + 1,
  });
};

const expiryAfter = (remainingMs: number): Expiry => ({
  wall: Date.now() + remainingMs,
  monotonic: performance.now() + remainingMs,
  skipped: deviceClock.skipped,
});

const timeLeft = (expiry: Expiry) => {
  followDeviceClock();
  return Math.min(
    expiry.wall - Date.now(),
    expiry.monotonic - (deviceClock.skipped - expiry.skipped) - performance.now(),
  );
};

interface Accepted {
  token: string;
  remaining: number;
  expiry?: Expiry | undefined;
}

interface Delivery {
  response: ClientTokenResponse;
  started: Expiry;
  ignoredSignal: boolean;
}
const millisecondsThreshold = 1e12;
const zoned = /(?:Z|[+-]\d\d:?\d\d|GMT|UTC?|[ECMP][SD]T)\s*(?:\([^)]*\))?$/i;

const sessionsFor = (baseUrl: string) => {
  const known = reportedSessions.get(baseUrl) ?? new Map<string, number>();
  reportedSessions.set(baseUrl, known);
  return known;
};
const defaultTokenTimeoutMs = 15_000;
const sessionReportIntervalMs = 2_000;
const untrustedExpiryLifetimeMs = 30_000;
const minimumLifetimeMs = 2 * requestRefreshMarginMs;
const maximumPendingCalls = 2;
const staleCallTimeouts = 4;
const maximumOpenCalls = 4;
const unknownLifetimeMs = 600_000;
const unsignalledWaitMs = 300_000;
const issuedAtPrecisionMs = 1_000;
const outageMarginMs = 2_000;
const clockStepMs = 1_000;
const maximumRememberedTokens = 256;
const fingerprintLength = 8;
const seenTokenMinimumMs = requestRefreshMarginMs + refreshLeadMs + minimumDelayMs;
const latestPlausibleExpiryMs = 1e14;
const minimumVersion = { major: 3, minor: 26 };
const modelHeadersMinor = 32;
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
  const given = typeof response === 'string' ? response : response?.token;
  const token = typeof given === 'string' ? given.trim() : given;
  if (typeof token !== 'string' || token === '') throw new Error('mapbox-secure: getToken() returned no token');
  if (/^[st]k\./i.test(token)) {
    throw new Error(
      'mapbox-secure: getToken() returned a Mapbox secret or temporary token; return a per-user token from tokens.issue()',
    );
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error('mapbox-secure: getToken() returned a token with characters that cannot go in a request header');
  }
  const stated: unknown = typeof response === 'string' ? undefined : response.expiresAt;
  if (typeof stated === 'string' && /\d:\d\d/.test(stated) && !zoned.test(stated.trim())) {
    throw new Error(
      'mapbox-secure: getToken() returned an expiresAt time without a time zone; add Z or an offset, or use epoch milliseconds',
    );
  }
  const declared =
    stated === undefined || stated === null
      ? undefined
      : stated instanceof Date
        ? stated.getTime()
        : typeof stated === 'string'
          ? Date.parse(stated)
          : stated;
  if (declared !== undefined && !(typeof declared === 'number' && Number.isFinite(declared))) {
    throw new Error('mapbox-secure: getToken() returned an expiresAt that is not a date; use epoch milliseconds');
  }
  if (declared !== undefined && declared < millisecondsThreshold) {
    throw new Error('mapbox-secure: getToken() returned expiresAt in seconds; use epoch milliseconds');
  }
  if (token === PLACEHOLDER_TOKEN) {
    throw new Error('mapbox-secure: getToken() returned the placeholder token; return a per-user token');
  }
  const claims = decodeClaims(token);
  const expiresAt = declared ?? toMilliseconds(claims.exp);
  if (expiresAt !== undefined && expiresAt >= latestPlausibleExpiryMs) {
    throw new Error(
      'mapbox-secure: getToken() returned an expiry far beyond any date; use epoch milliseconds for expiresAt and seconds for exp',
    );
  }
  return { token, issuedAt: toMilliseconds(claims.iat), expiresAt };
};

const refreshDelay = (remaining: number) =>
  Math.min(
    Math.max(remaining / 2, Math.min(remaining * 0.75, remaining - expiryMarginMs)),
    remaining - requestRefreshMarginMs - refreshLeadMs,
  );

const unconfigurable = () =>
  new TypeError(
    "mapbox-secure: could not configure Mapbox GL JS; pass the 'mapbox-gl' default export or the 'mapbox-gl/esm' module",
  );

const configure = (namespace: MapboxGlNamespace) => {
  const unwrapped = (namespace as { default?: unknown } | null | undefined)?.default;
  const gl = (typeof unwrapped === 'object' && unwrapped !== null ? unwrapped : (namespace ?? {})) as Partial<
    MapboxGlProperties & MapboxGlFunctions
  >;
  if (typeof gl.version !== 'string') throw unconfigurable();
  const [major = 0, minor = 0] = /^\d+\.\d+/.test(gl.version) ? gl.version.split('.').map(Number) : [];
  if (major < minimumVersion.major || (major === minimumVersion.major && minor < minimumVersion.minor)) {
    throw new TypeError(`mapbox-secure: Mapbox GL JS ${gl.version} is not supported; use 3.26 or later`);
  }
  const setters = typeof gl.setBaseApiUrl === 'function' && typeof gl.setAccessToken === 'function';
  const assign = (baseUrl: string) => {
    try {
      if (setters) {
        gl.setBaseApiUrl?.(baseUrl);
        gl.setAccessToken?.(PLACEHOLDER_TOKEN);
        return true;
      }
      gl.baseApiUrl = baseUrl;
      gl.accessToken = PLACEHOLDER_TOKEN;
      return gl.baseApiUrl === baseUrl && gl.accessToken === PLACEHOLDER_TOKEN;
    } catch {
      return false;
    }
  };
  return {
    modelHeaders: major > minimumVersion.major || minor >= modelHeadersMinor,
    point: (baseUrl: string) => {
      if (!assign(baseUrl)) throw unconfigurable();
    },
    asset: (key: AssetKey) => {
      try {
        return setters ? gl[assetAccessors[key][0]]?.() : gl[key];
      } catch {
        return undefined;
      }
    },
    setAsset: (key: AssetKey, url: string) => {
      if (setters) gl[assetAccessors[key][1]]?.(url);
      else gl[key] = url;
    },
  };
};

export const secureMapbox = (mapboxgl: MapboxGlNamespace, given: SecureMapboxOptions = {}): SecureMapbox => {
  const options = optionsOf(
    given,
    ['baseUrl', 'getToken', 'tokenTimeoutMs', 'onTokenError', 'staticAssetsOrigin'],
    'secureMapbox()',
  );
  const requested = options.baseUrl ?? DEFAULT_BASE_PATH;
  if (typeof requested !== 'string' || /[?#]|[^\x21-\x7e]/.test(requested)) {
    throw new TypeError('mapbox-secure: baseUrl must be a path such as /mapbox or an http(s) URL, without ? or #');
  }
  const absolute = /^[a-z][a-z\d+.-]*:/i.test(requested);
  if (!absolute && (/^\/[/\\]/.test(requested) || requested.includes('\\'))) {
    throw new TypeError('mapbox-secure: baseUrl must be a path such as /mapbox or an http(s) URL');
  }
  const rooted = absolute || requested.startsWith('/') ? requested : `/${requested}`;
  const resolved = parseUrl(rooted, globalThis.location?.href);
  if (!resolved) {
    throw new TypeError(
      globalThis.location
        ? 'mapbox-secure: baseUrl must be a path such as /mapbox or an http(s) URL'
        : 'mapbox-secure: secureMapbox() must run in the browser (or be given an absolute baseUrl)',
    );
  }
  if (!['http:', 'https:'].includes(resolved.protocol)) {
    throw new TypeError('mapbox-secure: baseUrl must be an http(s) URL');
  }
  const basePath = trimTrailingSlashes(resolved.pathname);
  const baseUrl = `${resolved.origin}${basePath}`;
  const tokenTimeoutMs = options.tokenTimeoutMs ?? defaultTokenTimeoutMs;
  if (!(typeof tokenTimeoutMs === 'number' && tokenTimeoutMs >= 1 && tokenTimeoutMs <= maximumTimerMs)) {
    throw new TypeError(`mapbox-secure: tokenTimeoutMs must be between 1 and ${maximumTimerMs}`);
  }
  const assetsOrigin =
    options.staticAssetsOrigin === false ? undefined : parseUrl(options.staticAssetsOrigin ?? 'https://api.mapbox.com');
  const plainOrigin =
    ['http:', 'https:'].includes(assetsOrigin?.protocol ?? '') && assetsOrigin?.href === `${assetsOrigin?.origin}/`;
  if (options.staticAssetsOrigin !== false && !plainOrigin) {
    throw new TypeError(
      'mapbox-secure: staticAssetsOrigin must be an http(s) origin such as https://cdn.example.com, or false',
    );
  }
  const { getToken } = options;
  if (getToken !== undefined && typeof getToken !== 'function') {
    throw new TypeError('mapbox-secure: getToken must be a function that returns a token');
  }
  if (options.onTokenError !== undefined && typeof options.onTokenError !== 'function') {
    throw new TypeError('mapbox-secure: onTokenError must be a function');
  }
  const gl = configure(mapboxgl);
  gl.point(baseUrl);
  if (assetsOrigin) {
    (Object.keys(assetAccessors) as AssetKey[]).forEach((key) => {
      const current = parseUrl(String(gl.asset(key)));
      if (current?.origin === resolved.origin && current.pathname.startsWith('/mapbox-gl-js/')) {
        gl.setAsset(key, `${assetsOrigin.origin}${current.pathname}`);
      }
    });
  }
  const reportError = (error: unknown) => {
    void new Promise((resolve) => resolve(options.onTokenError?.(error))).catch(() => undefined);
  };
  const browserDocument = globalThis.document;
  const state: {
    token: string;
    expiry?: Expiry | undefined;
    refreshAt: Expiry;
    jumpsSeen: number;
    inflight?: Promise<void> | undefined;
    followUp?: Promise<void> | undefined;
    fetching?: AbortController | undefined;
    timer?: ReturnType<typeof setTimeout> | undefined;
    timerAt: number;
    backoff: number;
    retryAt: number;
    stopped: boolean;
    waiting: (() => void)[];
    sessions: Map<string, number>;
    unclaimed?: Delivery | undefined;
    explicitSince: number;
  } = {
    token: PLACEHOLDER_TOKEN,
    refreshAt: expiryAfter(0),
    jumpsSeen: deviceClock.jumps,
    timerAt: Number.POSITIVE_INFINITY,
    backoff: initialBackoffMs,
    retryAt: 0,
    stopped: false,
    waiting: [],
    sessions: sessionsFor(baseUrl),
    explicitSince: Number.NEGATIVE_INFINITY,
  };
  const remembered = seenFor(baseUrl);

  const creditedWaitMs = Math.min(tokenTimeoutMs, defaultTokenTimeoutMs);

  const valid = (marginMs: number) => {
    followDeviceClock();
    if (deviceClock.jumps !== state.jumpsSeen && marginMs > outageMarginMs) return false;
    return state.token !== PLACEHOLDER_TOKEN && (state.expiry === undefined || timeLeft(state.expiry) >= marginMs);
  };

  const release = () => {
    state.waiting.splice(0).forEach((resume) => {
      resume();
    });
  };

  const schedule = (delay: number) => {
    clearTimeout(state.timer);
    const wait = Math.min(maximumTimerMs, Math.max(minimumDelayMs, delay));
    state.timerAt = state.stopped || !getToken ? Number.POSITIVE_INFINITY : performance.now() + wait;
    state.timer =
      state.stopped || !getToken
        ? undefined
        : setTimeout(() => {
            state.timer = undefined;
            state.timerAt = Number.POSITIVE_INFINITY;
            if (state.inflight === undefined) refreshToken().catch(reportError);
          }, wait);
  };

  const pendingCalls = new Map<Promise<Delivery>, number>();
  const staleCallMs = staleCallTimeouts * tokenTimeoutMs;
  const requestToken = (fetchToken: NonNullable<typeof getToken>): Promise<Accepted> => {
    const { unclaimed, explicitSince: notBefore } = state;
    state.unclaimed = undefined;
    if (unclaimed !== undefined && unclaimed.started.monotonic >= notBefore) {
      return Promise.resolve(unclaimed).then(accept);
    }
    const controller = new AbortController();
    state.fetching = controller;
    const now = performance.now();
    const live = [...pendingCalls.values()].filter((started) => now - started < staleCallMs);
    const room = live.length < maximumPendingCalls && pendingCalls.size < maximumOpenCalls;
    const timedOut = room
      ? `mapbox-secure: getToken() did not finish within ${tokenTimeoutMs} ms`
      : 'mapbox-secure: earlier getToken() calls are still running, so it was not called again; pass `signal` on to fetch';
    const deadline = setTimeout(() => controller.abort(new Error(timedOut)), tokenTimeoutMs);
    const abandoned = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    const newest = room ? startCall(fetchToken, controller.signal) : undefined;
    const eligible = [...pendingCalls].flatMap(([call, started]) => (started >= notBefore ? [call] : []));
    const accepted = new Map(eligible.map((call) => [call, call.then(accept)] as const));
    const newestAccepted = newest === undefined ? undefined : accepted.get(newest);
    const outcome = Promise.race([
      accepted.size === 0
        ? new Promise<never>(() => undefined)
        : Promise.any(accepted.values()).catch((failure: AggregateError) => {
            throw failure.errors.at(-1) ?? failure;
          }),
      ...(newestAccepted === undefined ? [] : [newestAccepted.then(() => new Promise<never>(() => undefined))]),
    ]);
    return Promise.race([outcome, abandoned]).finally(() => {
      clearTimeout(deadline);
      controller.abort(new Error('mapbox-secure: this getToken() call is no longer needed'));
      if (state.fetching === controller) state.fetching = undefined;
    });
  };

  const askAfterAnySleep = (fetchToken: NonNullable<typeof getToken>, signal: AbortSignal): Promise<Delivery> => {
    followDeviceClock();
    const started = expiryAfter(0);
    return Promise.resolve({ signal })
      .then((request) => (signal.aborted ? Promise.reject(signal.reason) : fetchToken(request)))
      .then((response) => {
        followDeviceClock();
        const delivery = { response, started, ignoredSignal: signal.aborted };
        if (deviceClock.skipped === started.skipped) return delivery;
        try {
          accept(delivery);
        } catch {}
        return askAfterAnySleep(fetchToken, signal);
      });
  };

  const startCall = (fetchToken: NonNullable<typeof getToken>, signal: AbortSignal) => {
    const call = askAfterAnySleep(fetchToken, signal);
    pendingCalls.set(call, performance.now());
    call.then(
      (delivery) => {
        pendingCalls.delete(call);
        const notDue = state.retryAt === 0 && valid(requestRefreshMarginMs) && timeLeft(state.refreshAt) > 0;
        if (state.inflight !== undefined || state.stopped || notDue) return;
        state.unclaimed = delivery;
        refreshToken().catch(reportError);
      },
      () => pendingCalls.delete(call),
    );
    return call;
  };

  const recordedFor = new WeakMap<Expiry, Delivery>();

  const answeredLate = ({ started, ignoredSignal }: Delivery) => {
    const tookMs = performance.now() - started.monotonic;
    const after = `after ${Math.round(tookMs / 1000)} s`;
    if (ignoredSignal) {
      return 'mapbox-secure: getToken() answered so late that its token has too little time left; pass `signal` on to fetch';
    }
    return tookMs > tokenTimeoutMs
      ? `mapbox-secure: getToken() answered so late (${after}, as when the device sleeps or the tab is throttled during a call) that its token has too little time left`
      : `mapbox-secure: getToken() answered so late (${after}) that its token has too little time left; issue longer-lived tokens or answer sooner`;
  };

  const firstSeenExpiry = (started: Expiry, lifetime: number): Expiry => {
    followDeviceClock();
    if (deviceClock.skipped !== started.skipped) {
      return {
        ...started,
        wall: started.wall + lifetime - issuedAtPrecisionMs,
        monotonic: started.monotonic + lifetime - issuedAtPrecisionMs,
      };
    }
    const lateness = Math.max(0, performance.now() - started.monotonic - creditedWaitMs);
    return expiryAfter(lifetime - lateness - issuedAtPrecisionMs);
  };

  const accept = (delivery: Delivery): Accepted => {
    const { response, started } = delivery;
    const { token, issuedAt, expiresAt } = parseTokenResponse(response);
    if (issuedAt !== undefined && expiresAt !== undefined) {
      const key = `${issuedAt} ${expiresAt} ${token.slice(-fingerprintLength)}`;
      const lifetime = expiresAt - issuedAt;
      const seen = remembered.get(key);
      if (seen === undefined && lifetime < minimumLifetimeMs) {
        throw new Error(
          'mapbox-secure: getToken() returned a token that lives less than 10 seconds; issue longer-lived tokens',
        );
      }
      const estimate = firstSeenExpiry(started, lifetime);
      const expiry = seen ?? estimate;
      if (expiry === estimate || timeLeft(estimate) < timeLeft(expiry)) {
        Object.assign(expiry, estimate);
        recordedFor.set(expiry, delivery);
      }
      remembered.delete(key);
      remembered.set(key, expiry);
      const [oldest] = remembered.keys();
      if (remembered.size > maximumRememberedTokens && oldest !== undefined) remembered.delete(oldest);
      const remaining = timeLeft(expiry);
      if (remaining >= seenTokenMinimumMs) return { token, remaining, expiry };
      throw new Error(
        recordedFor.get(expiry) === delivery
          ? answeredLate(delivery)
          : 'mapbox-secure: getToken() returned a token it gave before, which has too little time left; return a newly issued token',
      );
    }
    const remaining = (expiresAt ?? Date.now() + unknownLifetimeMs) - Date.now();
    if (remaining >= minimumLifetimeMs) return { token, remaining };
    if (performance.now() - started.monotonic > creditedWaitMs) throw new Error(answeredLate(delivery));
    return { token, remaining: untrustedExpiryLifetimeMs };
  };

  const refreshToken = (): Promise<void> => {
    if (!getToken || state.stopped) return Promise.resolve();
    state.inflight ??= requestToken(getToken)
      .then(
        ({ token, remaining, expiry }) => {
          if (state.stopped) return;
          const delay = refreshDelay(remaining);
          Object.assign(state, {
            token,
            expiry: expiry ?? (Number.isFinite(remaining) ? expiryAfter(remaining) : undefined),
            refreshAt: expiryAfter(delay),
            jumpsSeen: deviceClock.jumps,
            backoff: initialBackoffMs,
            retryAt: 0,
          });
          if (Number.isFinite(delay)) schedule(delay);
          release();
        },
        (error: unknown) => {
          if (state.stopped) return;
          state.retryAt = performance.now() + state.backoff;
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

  const nextToken = (signal?: AbortSignal): Promise<void> => {
    if (state.stopped || signal?.aborted) return Promise.resolve();
    const waiting = new Promise<void>((resume) => {
      const abandon = () => {
        const index = state.waiting.indexOf(settle);
        if (index !== -1) state.waiting.splice(index, 1);
        resume();
      };
      const settle = () => {
        signal?.removeEventListener('abort', abandon);
        resume();
      };
      state.waiting.push(settle);
      signal?.addEventListener('abort', abandon, { once: true });
    });
    const retryIn = Math.max(minimumDelayMs, state.retryAt - performance.now());
    if (state.inflight === undefined && state.timerAt - performance.now() > retryIn) schedule(retryIn);
    return waiting;
  };

  const freshToken = (signal?: AbortSignal): Promise<void> => {
    const fallBack = () => (valid(outageMarginMs) ? undefined : nextToken(signal));
    if (state.retryAt > 0 && valid(outageMarginMs)) {
      if (state.inflight === undefined && performance.now() >= state.retryAt) refreshToken().catch(reportError);
      return Promise.resolve();
    }
    if (state.inflight !== undefined) return state.inflight.catch(fallBack);
    if (performance.now() < state.retryAt) return Promise.resolve(fallBack());
    return refreshToken().catch((error: unknown) => {
      reportError(error);
      return fallBack();
    });
  };

  const onVisible = () => {
    const stale = timeLeft(state.refreshAt) <= 0 || !valid(requestRefreshMarginMs);
    const due = stale && performance.now() >= state.retryAt && state.inflight === undefined;
    if (browserDocument?.visibilityState === 'visible' && due) {
      refreshToken().catch(reportError);
    }
  };

  const ready = refreshToken().then(() => {
    if (getToken && state.stopped) throw new Error('mapbox-secure: stopped before the first token arrived');
  });
  ready.catch(() => undefined);
  if (getToken) browserDocument?.addEventListener('visibilitychange', onVisible);

  const tokenHeaders = (): Record<string, string> =>
    getToken && state.token !== PLACEHOLDER_TOKEN ? { [TOKEN_HEADER]: state.token } : {};

  const reportSession = (sku: string) => {
    if ((state.sessions.get(sku) ?? Number.NEGATIVE_INFINITY) > performance.now()) return;
    state.sessions.set(sku, Number.POSITIVE_INFINITY);
    const retryLater = () => state.sessions.set(sku, performance.now() + sessionReportIntervalMs);
    void Promise.resolve()
      .then(() => fetch(`${baseUrl}/map-sessions/v1?sku=${encodeURIComponent(sku)}`, { headers: tokenHeaders() }))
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

  const build = (parsed: URL, resourceType: string | undefined): RequestParameters => {
    const sku = parsed.searchParams.get('sku');
    if (sku && (!getToken || valid(0))) reportSession(sku);
    const headersIgnored = resourceType === 'Model' && !gl.modelHeaders;
    if (headersIgnored || isRasterArrayPath(parsed.pathname.slice(basePath.length))) {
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
    transformRequest: (url, resourceType, request) => {
      const parsed = endpointUrl(url);
      if (!parsed) return { url };
      if (!getToken || state.stopped || valid(requestRefreshMarginMs)) return build(parsed, resourceType);
      const giveUp = new AbortController();
      const limit = request?.signal ? undefined : setTimeout(() => giveUp.abort(), unsignalledWaitMs);
      const signal = request?.signal ?? giveUp.signal;
      const built = freshToken(signal).then(() => (signal.aborted ? { url } : build(parsed, resourceType)));
      const abandon = { now: (): void => undefined };
      const abandoned = new Promise<RequestParameters>((resolve) => {
        abandon.now = () => resolve({ url });
      });
      if (signal.aborted) abandon.now();
      else signal.addEventListener('abort', abandon.now, { once: true });
      return Promise.race([built, abandoned]).finally(() => {
        clearTimeout(limit);
        signal.removeEventListener('abort', abandon.now);
      });
    },
    refreshToken: () => {
      state.explicitSince = performance.now();
      const running = state.inflight;
      if (running === undefined) return refreshToken();
      state.followUp ??= running
        .catch(() => undefined)
        .then(() => {
          state.followUp = undefined;
          return refreshToken();
        });
      return state.followUp;
    },
    stop: () => {
      state.stopped = true;
      clearTimeout(state.timer);
      state.fetching?.abort(new Error('mapbox-secure: stopped'));
      Object.assign(state, {
        timer: undefined,
        timerAt: Number.POSITIVE_INFINITY,
        token: PLACEHOLDER_TOKEN,
        expiry: undefined,
        unclaimed: undefined,
      });
      browserDocument?.removeEventListener('visibilitychange', onVisible);
      release();
    },
  };
};
