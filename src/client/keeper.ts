import {
  attempt,
  callEach,
  callSafely,
  failure,
  getOrCreate,
  ignore,
  maximumTimerMs,
  onAbort,
  PLACEHOLDER_TOKEN,
  prefixed,
  rejectOnAbort,
} from '../shared.ts';
import { deviceClock, type Expiry, expiryAfter, followDeviceClock, timeLeft } from './clock.ts';
import { type ClientTokenResponse, parseTokenResponse } from './token-response.ts';

type TokenSource = (request: { signal: AbortSignal }) => Promise<ClientTokenResponse>;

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

interface TokenState {
  token: string;
  expiry: Expiry | undefined;
  refreshAt: Expiry;
  jumpsSeen: number;
  inflight: Promise<void> | undefined;
  followUp: Promise<void> | undefined;
  fetching: AbortController | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  timerAt: number;
  backoff: number;
  retryAt: number;
  unclaimed: Delivery | undefined;
  explicitSince: number;
  calls: Map<Promise<Delivery>, Call>;
  logged: boolean;
}

interface Call {
  started: number;
  accepted: Promise<Accepted>;
}

const minimumDelayMs = 1_000;
const expiryMarginMs = 30_000;
const initialBackoffMs = 2_000;
const maximumBackoffMs = 10_000;
const requestRefreshMarginMs = 5_000;
const refreshLeadMs = 2_000;
export const defaultTokenTimeoutMs = 15_000;
const untrustedExpiryLifetimeMs = 30_000;
const minimumLifetimeMs = 2 * requestRefreshMarginMs;
const maximumPendingCalls = 2;
const staleCallTimeouts = 4;
const maximumOpenCalls = 4;
const unknownLifetimeMs = 600_000;
const maximumWaitMs = 300_000;
const issuedAtPrecisionMs = 1_000;
const outageMarginMs = 2_000;
const maximumRememberedTokens = 256;
const fingerprintLength = 8;
const seenTokenMinimumMs = requestRefreshMarginMs + refreshLeadMs + minimumDelayMs;

const seenTokens = new Map<string, Map<string, Expiry>>();

const refreshDelay = (remaining: number) =>
  Math.min(
    Math.max(remaining / 2, Math.min(remaining * 0.75, remaining - expiryMarginMs)),
    remaining - requestRefreshMarginMs - refreshLeadMs,
  );

const initialState = (): TokenState => ({
  token: PLACEHOLDER_TOKEN,
  expiry: undefined,
  refreshAt: expiryAfter(0),
  jumpsSeen: deviceClock.jumps,
  inflight: undefined,
  followUp: undefined,
  fetching: undefined,
  timer: undefined,
  timerAt: Number.POSITIVE_INFINITY,
  backoff: initialBackoffMs,
  retryAt: 0,
  unclaimed: undefined,
  explicitSince: Number.NEGATIVE_INFINITY,
  calls: new Map(),
  logged: false,
});

export const createKeeper = ({
  getToken,
  tokenTimeoutMs,
  onTokenError,
  baseUrl,
}: {
  getToken: TokenSource | undefined;
  tokenTimeoutMs: number;
  onTokenError: ((error: unknown) => void) | undefined;
  baseUrl: string;
}) => {
  const reportError = (error: unknown) => callSafely(onTokenError, error);
  const reportUnlessReset = () => {
    const { calls } = state;
    return (error: unknown) => {
      if (calls === state.calls) reportError(error);
    };
  };
  const refreshInBackground = () => {
    refreshToken().catch(reportUnlessReset());
  };
  const pending = () => new Promise<never>(ignore);
  const browserDocument = globalThis.document;
  const state = { stopped: false, ignoredSignalReported: false, ...initialState() };
  const openCalls = new Set<Promise<Delivery>>();
  const waiting: (() => void)[] = [];
  const remembered = getOrCreate(seenTokens, baseUrl, () => new Map<string, Expiry>());
  const creditedWaitMs = Math.min(tokenTimeoutMs, defaultTokenTimeoutMs);
  const staleCallMs = staleCallTimeouts * tokenTimeoutMs;
  const longestWaitMs = Math.max(maximumWaitMs, tokenTimeoutMs + refreshLeadMs);

  const valid = (marginMs: number) => {
    if (!getToken) return true;
    followDeviceClock();
    if (deviceClock.jumps !== state.jumpsSeen && marginMs > outageMarginMs) return false;
    return state.token !== PLACEHOLDER_TOKEN && (state.expiry === undefined || timeLeft(state.expiry) >= marginMs);
  };

  const release = () => callEach(waiting.splice(0));

  const schedule = (delay: number) => {
    clearTimeout(state.timer);
    const wait = Math.min(maximumTimerMs, Math.max(minimumDelayMs, delay));
    const idle = state.stopped || !getToken;
    state.timerAt = idle ? Number.POSITIVE_INFINITY : performance.now() + wait;
    state.timer = idle
      ? undefined
      : setTimeout(() => {
          state.timer = undefined;
          state.timerAt = Number.POSITIVE_INFINITY;
          if (state.inflight === undefined) refreshInBackground();
        }, wait);
  };

  const requestToken = (fetchToken: TokenSource): Promise<Accepted> => {
    const { unclaimed, explicitSince: notBefore, calls } = state;
    state.unclaimed = undefined;
    if (unclaimed !== undefined && unclaimed.started.monotonic >= notBefore) {
      return Promise.resolve(unclaimed).then(accept);
    }
    const controller = new AbortController();
    state.fetching = controller;
    const now = performance.now();
    const recent = [...calls.values()].filter(({ started }) => now - started < staleCallMs);
    const room = recent.length < maximumPendingCalls && openCalls.size < maximumOpenCalls;
    const timedOut = room
      ? `getToken() did not finish within ${tokenTimeoutMs} ms`
      : 'earlier getToken() calls are still running, so it was not called again; pass `signal` on to fetch';
    const deadline = setTimeout(() => controller.abort(failure(timedOut)), tokenTimeoutMs);
    const abandoned = rejectOnAbort(controller.signal);
    const newest = room ? startCall(fetchToken, controller.signal) : undefined;
    const eligible = [...calls.values()].flatMap(({ started, accepted }) => (started >= notBefore ? [accepted] : []));
    const outcome = Promise.race([
      eligible.length === 0
        ? pending()
        : Promise.any(eligible).catch((aggregate: AggregateError) => {
            throw aggregate.errors.at(-1) ?? aggregate;
          }),
      ...(newest === undefined ? [] : [newest.then(pending)]),
    ]);
    return Promise.race([outcome, abandoned]).finally(() => {
      clearTimeout(deadline);
      controller.abort(failure('this getToken() call is no longer needed'));
      if (state.fetching === controller) state.fetching = undefined;
    });
  };

  const askAfterAnySleep = (fetchToken: TokenSource, signal: AbortSignal): Promise<Delivery> => {
    followDeviceClock();
    const started = expiryAfter(0);
    const { jumps } = deviceClock;
    return Promise.resolve({ signal })
      .then((request) => (signal.aborted ? Promise.reject(signal.reason) : fetchToken(request)))
      .then((response) => {
        followDeviceClock();
        const delivery = { response, started, ignoredSignal: signal.aborted };
        if (deviceClock.jumps === jumps) return delivery;
        attempt(() => accept(delivery), undefined);
        return askAfterAnySleep(fetchToken, signal);
      });
  };

  const reportIgnoredSignal = (call: Promise<Delivery>) => () => {
    if (!openCalls.has(call) || state.stopped || state.ignoredSignalReported) return;
    state.ignoredSignalReported = true;
    console.warn(prefixed('getToken() ignores its `signal`; pass it on to fetch so stuck calls are cancelled'));
  };

  const startCall = (fetchToken: TokenSource, signal: AbortSignal) => {
    const { calls } = state;
    const call = askAfterAnySleep(fetchToken, signal);
    const unlink = onAbort(signal, () => setTimeout(reportIgnoredSignal(call), minimumDelayMs));
    const settle = () => {
      unlink();
      openCalls.delete(call);
      calls.delete(call);
    };
    openCalls.add(call);
    call.then((delivery) => {
      settle();
      const notDue = state.retryAt === 0 && valid(requestRefreshMarginMs) && timeLeft(state.refreshAt) > 0;
      if (calls !== state.calls || state.inflight !== undefined || notDue) return;
      state.unclaimed = delivery;
      refreshInBackground();
    }, settle);
    const accepted = call.then(accept);
    calls.set(call, { started: performance.now(), accepted });
    return accepted;
  };

  const recordedFor = new WeakMap<Expiry, Delivery>();

  const answeredLate = ({ started, ignoredSignal }: Delivery) => {
    const tookMs = performance.now() - started.monotonic;
    const after = `after ${Math.round(tookMs / 1000)} s`;
    if (ignoredSignal) {
      return 'getToken() answered so late that its token has too little time left; pass `signal` on to fetch';
    }
    return tookMs > tokenTimeoutMs
      ? `getToken() answered so late (${after}, as when the device sleeps or the tab is throttled during a call) that its token has too little time left`
      : `getToken() answered so late (${after}) that its token has too little time left; issue longer-lived tokens or answer sooner`;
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
        throw failure('getToken() returned a token that lives less than 10 seconds; issue longer-lived tokens');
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
      throw failure(
        recordedFor.get(expiry) === delivery
          ? answeredLate(delivery)
          : 'getToken() returned a token it gave before, which has too little time left; return a newly issued token',
      );
    }
    const remaining = (expiresAt ?? Date.now() + unknownLifetimeMs) - Date.now();
    if (remaining >= minimumLifetimeMs) return { token, remaining };
    if (performance.now() - started.monotonic > creditedWaitMs) throw failure(answeredLate(delivery));
    return { token, remaining: untrustedExpiryLifetimeMs };
  };

  const refreshToken = (): Promise<void> => {
    if (!getToken || state.stopped) return Promise.resolve();
    if (state.inflight !== undefined) return state.inflight;
    const { calls } = state;
    const current =
      <Value>(settle: (value: Value) => Promise<void> | undefined) =>
      (value: Value) =>
        calls === state.calls ? settle(value) : state.inflight;
    const running: Promise<void> = requestToken(getToken)
      .then(
        current(({ token, remaining, expiry }: Accepted) => {
          const delay = refreshDelay(remaining);
          Object.assign(state, {
            token,
            expiry: expiry ?? (Number.isFinite(remaining) ? expiryAfter(remaining) : undefined),
            refreshAt: expiryAfter(delay),
            jumpsSeen: deviceClock.jumps,
            backoff: initialBackoffMs,
            retryAt: 0,
            logged: false,
          });
          if (Number.isFinite(delay)) schedule(delay);
          release();
          return undefined;
        }),
        current((error: unknown) => {
          if (!(onTokenError || state.logged)) {
            const meanwhile = valid(outageMarginMs) ? 'keep the current one until it expires' : 'wait for one';
            console.warn(
              prefixed(
                `could not get a token, so map requests ${meanwhile}; pass \`onTokenError\` to handle this yourself`,
              ),
              error,
            );
          }
          state.logged = true;
          state.retryAt = performance.now() + state.backoff;
          if (waiting.length > 0 || valid(0)) schedule(state.backoff);
          state.backoff = Math.min(state.backoff * 2, maximumBackoffMs);
          throw error;
        }),
      )
      .finally(() => {
        if (state.inflight === running) state.inflight = undefined;
      });
    state.inflight = running;
    return running;
  };

  const nextToken = (signal?: AbortSignal): Promise<void> => {
    if (state.stopped || signal?.aborted) return Promise.resolve();
    const next = new Promise<void>((resume) => {
      const settle = () => {
        unlink();
        resume();
      };
      waiting.push(settle);
      const unlink = onAbort(signal, () => {
        const index = waiting.indexOf(settle);
        if (index !== -1) waiting.splice(index, 1);
        resume();
      });
    });
    const retryIn = Math.max(minimumDelayMs, state.retryAt - performance.now());
    if (state.inflight === undefined && state.timerAt - performance.now() > retryIn) schedule(retryIn);
    return next;
  };

  const freshToken = (signal?: AbortSignal): Promise<void> => {
    const fallBack = () => (valid(outageMarginMs) ? undefined : nextToken(signal));
    if (state.retryAt > 0 && valid(outageMarginMs)) {
      if (state.inflight === undefined && performance.now() >= state.retryAt) refreshInBackground();
      return Promise.resolve();
    }
    if (state.inflight !== undefined) return state.inflight.catch(fallBack);
    if (performance.now() < state.retryAt) return Promise.resolve(fallBack());
    const report = reportUnlessReset();
    return refreshToken().catch((error: unknown) => {
      report(error);
      return fallBack();
    });
  };

  const onVisible = () => {
    const stale = timeLeft(state.refreshAt) <= 0 || !valid(requestRefreshMarginMs);
    const due = stale && performance.now() >= state.retryAt && state.inflight === undefined;
    if (browserDocument?.visibilityState === 'visible' && due) refreshInBackground();
  };

  const restart = (reason: string) => {
    clearTimeout(state.timer);
    state.fetching?.abort(failure(reason));
    Object.assign(state, initialState());
  };

  const firstToken = () => {
    const ready = refreshToken().then(() => {
      if (getToken && state.stopped) throw failure('stopped before the first token arrived');
    });
    ready.catch(ignore);
    return ready;
  };

  const ready = firstToken();
  if (getToken) browserDocument?.addEventListener('visibilitychange', onVisible);

  return {
    ready,
    valid,
    token: () => (getToken && state.token !== PLACEHOLDER_TOKEN ? state.token : undefined),
    fresh: <Value>(
      signal: AbortSignal | undefined,
      send: () => Value | Promise<Value>,
      giveUp: () => Value | Promise<Value>,
    ): Value | Promise<Value> => {
      if (state.stopped || valid(requestRefreshMarginMs)) return send();
      const limit = new AbortController();
      const timer = setTimeout(() => limit.abort(), longestWaitMs);
      const unlinkCaller = onAbort(signal, () => limit.abort());
      const watched = limit.signal;
      const watch = { unlink: (): void => undefined };
      const abandoned = new Promise<boolean>((resolve) => {
        watch.unlink = onAbort(watched, () => resolve(false));
      });
      return Promise.race([freshToken(watched).then(() => !watched.aborted), abandoned])
        .finally(() => {
          clearTimeout(timer);
          unlinkCaller();
          watch.unlink();
        })
        .then((current) => (current ? send() : giveUp()));
    },
    refresh: () => {
      state.explicitSince = performance.now();
      const running = state.inflight;
      if (running === undefined) return refreshToken();
      if (state.followUp !== undefined) return state.followUp;
      const followUp = running.catch(ignore).then(() => {
        if (state.followUp !== followUp) return state.inflight;
        state.followUp = undefined;
        return refreshToken();
      });
      state.followUp = followUp;
      return followUp;
    },
    reset: (): Promise<void> => {
      if (state.stopped) return Promise.resolve();
      restart('reset');
      return firstToken();
    },
    stop: () => {
      state.stopped = true;
      restart('stopped');
      browserDocument?.removeEventListener('visibilitychange', onVisible);
      release();
    },
  };
};
