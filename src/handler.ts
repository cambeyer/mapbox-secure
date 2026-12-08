import http from 'node:http';
import https from 'node:https';
import { finished, pipeline, type Readable, Transform } from 'node:stream';
import { types } from 'node:util';
import { upstreamHeaders } from './headers.ts';
import { isBlockedPath, isMapSessionPath, isSkuTilePath, isValidSku, parseTarget, type Target } from './paths.ts';
import { type ByteRange, parseRange, widenRange } from './range.ts';
import {
  createRedactor,
  OversizedBodyError,
  streamBufferBytes,
  TokenInBodyError,
  TrailingDataError,
  UnproductiveBodyError,
} from './redact.ts';
import { planResponse, type ResponsePlan } from './response.ts';
import { compileRules } from './rules.ts';
import {
  clientParameters,
  invalid,
  isRasterArrayPath,
  maximumTimerMs,
  PLACEHOLDER_TOKEN,
  SKU_HEADER,
  TOKEN_HEADER,
  trimTrailingSlashes,
  withoutParameters,
} from './shared.ts';
import { isTileJsonPath } from './tilejson.ts';
import {
  type AuthorizedRequestInfo,
  type Awaitable,
  type CancelStage,
  type DenyReason,
  type FetchSite,
  fetchSiteValues,
  type MapboxEvent,
  type MapboxHandlerOptions,
  type MapboxRequestInfo,
} from './types.ts';
import { afterPendingInput, createHttp1Transport, createHttp2Transport, type UpstreamResponse } from './upstream.ts';

interface CoreRequest {
  method: string;
  target: string;
  headers: Headers;
  ip: string | undefined;
  context: unknown;
  signal: AbortSignal;
  uncompressed: boolean;
  queuedForBrowser?: (() => number) | undefined;
  answeredElsewhere?: (() => boolean) | undefined;
}

export interface CoreResponse {
  status: number;
  headers: Headers;
  body: Buffer | Readable | null;
}

export type CoreHandler = (request: CoreRequest) => Promise<CoreResponse>;

const warned = { secretToken: false };
const validFetchSites = (sites: readonly FetchSite[]) =>
  Array.isArray(sites) && sites.length > 0 && sites.every((site) => fetchSiteValues.includes(site))
    ? sites
    : invalid(
        `\`allowedFetchSites\` must be a non-empty array of ${fetchSiteValues.map((site) => `'${site}'`).join(', ')}`,
      );

export const jsonResponse = (status: number, message: string, headers: Record<string, string> = {}): CoreResponse => {
  const body = Buffer.from(JSON.stringify({ message }));
  return {
    status,
    body,
    headers: new Headers({
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    }),
  };
};

class Outcome extends Error {
  readonly response: CoreResponse;
  constructor(response: CoreResponse) {
    super(`mapbox-secure responded ${response.status}`);
    this.response = response;
  }
}

const isOutcome = (value: unknown): value is Outcome => {
  try {
    return value instanceof Outcome;
  } catch {
    return false;
  }
};

const whileConnected = <Value>(signal: AbortSignal, work: () => Awaitable<Value>, onCancel: () => Outcome) =>
  new Promise<Value>((resolve, reject) => {
    const cancel = () => reject(onCancel());
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    void Promise.resolve()
      .then(work)
      .finally(() => signal.removeEventListener('abort', cancel))
      .then(resolve, reject);
  });

const maximumScrubDepth = 8;
const maximumCopiedItems = 100;
const maximumCopiedObjects = 1_000;
const browserIdleAllowance = 4;
const outflowChecksPerTimeout = 4;
const headerSafe = /^[\x20-\x7e]*$/;
const nestedErrorFields: readonly PropertyKey[] = ['cause', 'errors'];

const isPrimitive = (value: unknown) =>
  value === null || ['string', 'number', 'boolean', 'bigint', 'undefined'].includes(typeof value);

const readField = (source: object, key: PropertyKey): unknown => {
  try {
    return Reflect.get(source, key);
  } catch {
    return undefined;
  }
};

const hasRepeatedParameters = (query: URLSearchParams) => new Set(query.keys()).size !== [...query.keys()].length;

const hasBracketedNames = (query: URLSearchParams) => [...query.keys()].some((name) => /[[\]]/.test(name));

const maximumParameters = 200;

const misreadPair = /^\?|(?:\]|%5d)=/i;

const hasMisreadPairs = (search: string) => search.split('&').some((pair) => misreadPair.test(pair));

const errorPrototypes: readonly unknown[] = [
  Error,
  TypeError,
  RangeError,
  SyntaxError,
  ReferenceError,
  EvalError,
  URIError,
  AggregateError,
  DOMException,
  OversizedBodyError,
  TokenInBodyError,
  TrailingDataError,
  UnproductiveBodyError,
].map((type) => type.prototype);

const knownErrorPrototype = (value: object): object => {
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === null || typeof prototype !== 'object') return Error.prototype;
  return errorPrototypes.includes(prototype) ? prototype : knownErrorPrototype(prototype);
};

const allowlistFields = (rule: string | null | undefined) =>
  rule === undefined ? {} : { rule, allowlisted: rule !== null };

const refused = (error: unknown) =>
  error instanceof OversizedBodyError ||
  error instanceof TokenInBodyError ||
  error instanceof TrailingDataError ||
  error instanceof UnproductiveBodyError ||
  (error as { code?: unknown } | undefined)?.code === 'Z_DATA_ERROR';

type Outflow = 'taking' | 'stopped' | 'caught-up';

const stallWatch = (timeoutMs: number, onStall: () => void) => {
  const watch: { lastProgress: number; cancel: () => void; outflow: () => Outflow } = {
    lastProgress: performance.now(),
    cancel: () => undefined,
    outflow: () => 'caught-up',
  };
  const arm = (delayMs: number): void => {
    watch.cancel = afterPendingInput(
      delayMs,
      () => {
        const quiet = performance.now() - watch.lastProgress;
        const browser = watch.outflow();
        if (browser === 'stopped') return onStall();
        if (quiet < timeoutMs) return arm(Math.min(timeoutMs - quiet, timeoutMs / outflowChecksPerTimeout));
        if (browser === 'caught-up') return onStall();
        arm(timeoutMs / outflowChecksPerTimeout);
      },
      { keepAlive: true },
    );
  };
  arm(timeoutMs / outflowChecksPerTimeout);
  return {
    touch: () => {
      watch.lastProgress = performance.now();
    },
    stop: () => watch.cancel(),
    watchOutflow: (outflow: () => Outflow) => {
      watch.outflow = outflow;
    },
  };
};

export const streamBody = (
  upstream: UpstreamResponse,
  plan: ResponsePlan,
  options: {
    signal: AbortSignal;
    stalledSignal: AbortSignal;
    onProgress: () => void;
    watchOutflow: (outflow: () => Outflow) => void;
    queuedForBrowser?: (() => number) | undefined;
    browserIdleAllowanceMs: number;
    finish: (bytes: number, error: unknown, committed: boolean, browserStopped: boolean) => void;
  },
): { body: Readable; streaming: Promise<boolean> } => {
  const { body: source } = upstream;
  const tally: {
    settled: boolean;
    committed: boolean;
    browserStopped: boolean;
    received: number;
    sent: number;
    error?: unknown;
  } = {
    settled: false,
    committed: false,
    browserStopped: false,
    received: 0,
    sent: 0,
  };
  const start = Promise.withResolvers<boolean>();
  const commit = () => {
    if (tally.committed) return;
    tally.committed = true;
    start.resolve(true);
  };
  const cancel = () => counter.destroy();
  const owedToBrowser = (queued: number) =>
    counter.readableLength > 0 || queued > 0 || (counter.writableFinished && !counter.readableEnded);
  const stall = () => {
    tally.browserStopped = owedToBrowser(options.queuedForBrowser?.() ?? 0);
    counter.destroy(
      tally.browserStopped
        ? new DOMException('The browser stopped reading for timeoutMs', 'AbortError')
        : new Error('No progress for timeoutMs'),
    );
  };
  const settle = () => {
    if (tally.settled) return;
    tally.settled = true;
    start.resolve(false);
    options.signal.removeEventListener('abort', cancel);
    options.stalledSignal.removeEventListener('abort', stall);
    options.finish(tally.sent - counter.readableLength, tally.error, tally.committed, tally.browserStopped);
  };
  const cancelUnfinished = () => {
    if (!source.readableEnded && !source.destroyed) upstream.cancel();
  };
  const progress = new Transform({
    highWaterMark: streamBufferBytes,
    transform(chunk: Buffer, _encoding, callback) {
      options.onProgress();
      tally.received += chunk.length;
      callback(null, chunk);
    },
    flush(callback) {
      const whole = upstream.complete() && (plan.expectedLength ?? tally.received) === tally.received;
      if (whole && tally.received === 0 && plan.emptyEncodedBody) this.push(plan.emptyEncodedBody);
      callback(whole ? null : new Error('Mapbox ended the response early'));
    },
  });
  const counter = new Transform({
    highWaterMark: streamBufferBytes,
    transform(chunk: Buffer, _encoding, callback) {
      commit();
      options.onProgress();
      tally.sent += chunk.length;
      callback(null, chunk);
    },
    flush(callback) {
      commit();
      callback();
    },
  });
  counter
    .once('error', (error) => {
      tally.error ??= error;
    })
    .once('end', settle)
    .once('close', () => {
      if (!counter.readableEnded) tally.error ??= new Error('Response closed before it finished');
      settle();
    });
  const outflow = { taken: 0, queued: options.queuedForBrowser?.() ?? 0, movedAt: performance.now() };
  options.watchOutflow(() => {
    const taken = tally.sent - counter.readableLength;
    const queued = options.queuedForBrowser?.() ?? 0;
    const caughtUp = !owedToBrowser(queued);
    const moved = taken > outflow.taken || queued < outflow.queued;
    Object.assign(outflow, { taken, queued, movedAt: moved ? performance.now() : outflow.movedAt });
    if (caughtUp) return 'caught-up';
    return performance.now() - outflow.movedAt < options.browserIdleAllowanceMs ? 'taking' : 'stopped';
  });
  pipeline([progress, ...plan.transforms(), counter], () => undefined);
  finished(source, (error) => {
    if (error || !source.readableEnded) progress.destroy(error ?? new Error('Mapbox ended the response early'));
  });
  progress.once('close', cancelUnfinished);
  options.signal.addEventListener('abort', cancel, { once: true });
  options.stalledSignal.addEventListener('abort', stall, { once: true });
  source.pipe(progress);
  return { body: counter, streaming: start.promise };
};

const resolveOptions = <Principal>(options: MapboxHandlerOptions<Principal>) => {
  const token = typeof options?.accessToken === 'string' ? options.accessToken.trim() : '';
  if (token === '') invalid('`accessToken` (your real Mapbox token) is required');
  if (token === PLACEHOLDER_TOKEN) invalid('`accessToken` is the placeholder token; pass your real Mapbox token');
  if (typeof options.authorize !== 'function') {
    invalid('`authorize` is required: return the signed-in user to allow a request, or false to refuse it');
  }
  if (!['enforce', 'report', undefined].includes(options.allowlistMode)) {
    invalid("`allowlistMode` must be 'enforce' or 'report'");
  }
  const upstream = URL.parse(options.upstream ?? 'https://api.mapbox.com') ?? invalid('`upstream` must be a URL');
  if (!['https:', 'http:'].includes(upstream.protocol) || upstream.search || upstream.hash) {
    invalid('`upstream` must be an http(s) URL without a query or hash');
  }
  if (upstream.protocol === 'http:' && /(?:^|\.)mapbox\.(?:com|cn)\.?$/i.test(upstream.hostname)) {
    invalid("`upstream` must use https for Mapbox's own hosts, or the token would be sent in cleartext");
  }
  if (upstream.username || upstream.password) {
    invalid('`upstream` must not contain credentials; give an `agent` to reach a gateway that needs them');
  }
  const refererUrl = typeof options.referer === 'string' ? URL.parse(options.referer) : null;
  const webReferer = refererUrl !== null && ['http:', 'https:'].includes(refererUrl.protocol);
  if (options.referer !== undefined && !(webReferer && headerSafe.test(String(options.referer)))) {
    invalid('`referer` must be a URL string without control characters');
  }
  if (options.onEvent !== undefined && typeof options.onEvent !== 'function') invalid('`onEvent` must be a function');
  if (![options.requireSku, options.http2].every((flag) => flag === undefined || typeof flag === 'boolean')) {
    invalid('`requireSku` and `http2` must be true or false');
  }
  if (options.agent !== undefined && typeof (options.agent as { addRequest?: unknown })?.addRequest !== 'function') {
    invalid('`agent` must be an http.Agent or https.Agent');
  }
  const plainAgentForHttps = upstream.protocol === 'https:' && options.agent?.constructor === http.Agent;
  const secureAgentForHttp = upstream.protocol === 'http:' && options.agent instanceof https.Agent;
  if (plainAgentForHttps || secureAgentForHttp) {
    invalid('`agent` must match `upstream`: an https.Agent for https, an http.Agent for http');
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!(typeof timeoutMs === 'number' && timeoutMs >= 1 && timeoutMs <= maximumTimerMs)) {
    invalid(`\`timeoutMs\` must be between 1 and ${maximumTimerMs}`);
  }
  if (token.startsWith('sk.') && !warned.secretToken) {
    warned.secretToken = true;
    process.emitWarning('A secret (sk.) Mapbox token is configured; maps only need a public (pk.) token.', {
      code: 'MAPBOX_SECURE_SECRET_TOKEN',
    });
  }
  return {
    token,
    upstream,
    timeoutMs,
    rules: compileRules(options.allow),
    enforce: options.allowlistMode !== 'report',
    requireSku: options.requireSku ?? true,
    allowedFetchSites: validFetchSites(options.allowedFetchSites ?? ['same-origin', 'none']),
    transport:
      (options.http2 ?? upstream.protocol === 'https:') && !options.agent
        ? createHttp2Transport({ healthCheckMs: Math.min(timeoutMs / 4, 5_000), connectTimeoutMs: timeoutMs })
        : createHttp1Transport(options.agent),
  };
};

export const createCore = <Principal>(options: MapboxHandlerOptions<Principal>): CoreHandler => {
  const settings = resolveOptions(options);
  const { token, transport } = settings;
  const redactor = createRedactor(token);
  const upstreamPrefix = trimTrailingSlashes(settings.upstream.pathname);
  const upstreamUrl = (path: string, search: string) =>
    new URL(`${settings.upstream.origin}${upstreamPrefix}${path}?${search}`);
  const elapsed = (started: number) => Math.round(performance.now() - started);

  const emit = (event: MapboxEvent<Principal>) => {
    void new Promise((resolve) => resolve(options.onEvent?.(event))).catch(() => undefined);
  };
  const copyOf = (value: unknown, depth: number, budget: { left: number }): unknown => {
    if (typeof value === 'string') return redactor.text(value);
    if (isPrimitive(value)) return value;
    if (depth > maximumScrubDepth || typeof value !== 'object' || value === null) return undefined;
    budget.left -= 1;
    if (budget.left < 0) return undefined;
    if (Array.isArray(value)) {
      return value.slice(0, maximumCopiedItems).map((item) => scrub(item, depth + 1, budget));
    }
    if (value instanceof URL) return redactor.text(value.href);
    const error = value instanceof Error || types.isNativeError(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if (!error && prototype !== Object.prototype && prototype !== null) return undefined;
    const copy: object = Object.create(error ? knownErrorPrototype(value) : Object.prototype);
    const keys = error
      ? ['name', 'message', 'stack', 'code', ...Object.getOwnPropertyNames(value)]
      : Object.keys(value);
    new Set(keys.filter((key) => redactor.text(key) === key)).forEach((key) => {
      const field = readField(value, key);
      const cleaned =
        error && nestedErrorFields.includes(key) ? scrub(field, depth + 1, budget) : primitiveOnly(field, budget);
      if (cleaned === undefined) return;
      const enumerable = Object.prototype.propertyIsEnumerable.call(value, key);
      Object.defineProperty(copy, key, { value: cleaned, enumerable, writable: true, configurable: true });
    });
    return copy;
  };
  const scrub = (value: unknown, depth = 0, budget = { left: maximumCopiedObjects }): unknown => {
    try {
      return copyOf(value, depth, budget);
    } catch {
      return undefined;
    }
  };
  const reportable = (error: unknown) => {
    const copy = scrub(error);
    return copy === undefined && error !== undefined
      ? new Error('mapbox-secure: the thrown value could not be copied safely')
      : copy;
  };
  const primitiveOnly = (value: unknown, budget: { left: number }) =>
    isPrimitive(value) ? scrub(value, 0, budget) : undefined;
  const reportError = (request: MapboxRequestInfo | undefined, error: unknown, status: number, rule?: string | null) =>
    emit({ type: 'error', request, error: reportable(error), status, ...allowlistFields(rule) });
  const reportCancelled = (
    request: MapboxRequestInfo,
    stage: CancelStage,
    started: number,
    bytes = 0,
    rule?: string | null,
  ) => emit({ type: 'cancelled', request, stage, bytes, durationMs: elapsed(started), ...allowlistFields(rule) });

  const deny = (
    request: MapboxRequestInfo,
    reason: DenyReason,
    status: number,
    message: string,
    headers?: Record<string, string>,
  ): CoreResponse => {
    emit({ type: 'denied', request, reason, status });
    return jsonResponse(status, message, headers);
  };

  const fail = (request: MapboxRequestInfo, error: unknown, status: number, message: string, rule?: string | null) => {
    reportError(request, error, status, rule);
    return new Outcome(jsonResponse(status, message));
  };

  const cancelled = (request: MapboxRequestInfo, stage: CancelStage, started: number, rule?: string | null) => {
    reportCancelled(request, stage, started, 0, rule);
    return new Outcome(jsonResponse(499, 'Client closed request'));
  };

  const guarded = async <Value>(
    request: MapboxRequestInfo,
    message: string,
    started: number,
    operation: () => Awaitable<Value>,
  ) => {
    try {
      return await whileConnected(request.signal, operation, () => cancelled(request, 'authorizing', started));
    } catch (error) {
      throw isOutcome(error) ? error : fail(request, error, 500, message);
    }
  };

  const describe = (request: CoreRequest, target: Target | null): MapboxRequestInfo => {
    const parameters = new URLSearchParams(target?.search ?? '');
    const presented = request.headers.get(TOKEN_HEADER) ?? parameters.get('access_token');
    const placeholder = !presented || presented === PLACEHOLDER_TOKEN || /^\w{2}\.x+\.x+$/.test(presented);
    return {
      method: request.method.toUpperCase(),
      path: target?.path ?? request.target.split('?')[0] ?? '',
      query: new URLSearchParams(withoutParameters(target?.search ?? '', clientParameters)),
      headers: request.headers,
      clientToken: placeholder ? undefined : presented,
      sku: [parameters.get('sku'), request.headers.get(SKU_HEADER)].find(isValidSku),
      ip: request.ip,
      context: request.context,
      signal: request.signal,
    };
  };

  const openUpstream = async (
    request: CoreRequest,
    authorized: AuthorizedRequestInfo<Principal>,
    target: Target,
    range: ByteRange | undefined,
    rule: string | null,
    started: number,
  ) => {
    const search = [
      withoutParameters(target.search, [...clientParameters, 'callback']),
      authorized.sku && `sku=${authorized.sku}`,
      `access_token=${encodeURIComponent(token)}`,
    ]
      .filter(Boolean)
      .join('&');
    if (request.signal.aborted || request.answeredElsewhere?.()) {
      throw cancelled(authorized, 'authorizing', started, rule);
    }
    const abort = new AbortController();
    const watch = stallWatch(settings.timeoutMs, () => abort.abort(new Error('No progress from Mapbox')));
    const onClientAbort = () => abort.abort(request.signal.reason);
    request.signal.addEventListener('abort', onClientAbort, { once: true });
    const upstream = await transport(upstreamUrl(target.path, search), {
      method: authorized.method,
      headers: upstreamHeaders(request.headers, options.referer, range && widenRange(range, redactor.overlap)),
      signal: abort.signal,
    })
      .finally(() => request.signal.removeEventListener('abort', onClientAbort))
      .catch((error: unknown) => {
        watch.stop();
        throw request.signal.aborted
          ? cancelled(authorized, 'awaiting-upstream', started, rule)
          : abort.signal.aborted
            ? fail(
                authorized,
                new Error('Mapbox did not respond within timeoutMs', { cause: error }),
                504,
                'Mapbox did not respond in time',
                rule,
              )
            : fail(authorized, error, 502, 'Could not reach Mapbox', rule);
      });
    watch.touch();
    return {
      upstream,
      stalledSignal: abort.signal,
      release: watch.stop,
      touch: watch.touch,
      watchOutflow: watch.watchOutflow,
    };
  };

  const forward = async (
    request: CoreRequest,
    authorized: AuthorizedRequestInfo<Principal>,
    target: Target,
    rule: string | null,
    started: number,
  ): Promise<CoreResponse> => {
    const range = isRasterArrayPath(target.path) ? parseRange(request.headers.get('range')) : undefined;
    const { upstream, stalledSignal, release, touch, watchOutflow } = await openUpstream(
      request,
      authorized,
      target,
      range,
      rule,
      started,
    );
    if (request.answeredElsewhere?.()) {
      release();
      upstream.cancel();
      throw cancelled(authorized, 'awaiting-upstream', started, rule);
    }
    const plan = planResponse(upstream, {
      method: authorized.method,
      acceptEncoding: request.uncompressed ? null : request.headers.get('accept-encoding'),
      ifNoneMatch: request.headers.get('if-none-match'),
      range,
      redactor,
      tileJson: isTileJsonPath(target.path),
    });
    if (typeof plan === 'string') {
      release();
      upstream.cancel();
      throw fail(authorized, new Error(`Unexpected upstream ${plan}`), 502, 'Unexpected response from Mapbox', rule);
    }
    const { status } = plan;
    const delivery: { handedOver: boolean; error?: unknown } = { handedOver: false };
    const failedStatus = (committed: boolean) => (committed ? status : stalledSignal.aborted ? 504 : 502);
    const report = (bytes: number, error: unknown, committed: boolean, cancelled = request.signal.aborted) => {
      if (cancelled) return reportCancelled(authorized, 'streaming', started, bytes, rule);
      if (error !== undefined) return reportError(authorized, error, failedStatus(committed), rule);
      emit({
        type: 'completed',
        request: authorized,
        rule,
        allowlisted: rule !== null,
        status,
        bytes,
        durationMs: elapsed(started),
      });
    };
    if (!plan.hasBody) {
      finished(upstream.body.resume(), release);
      report(0, undefined, true);
      return { status, headers: plan.headers, body: null };
    }
    const { body, streaming } = streamBody(upstream, plan, {
      signal: request.signal,
      stalledSignal,
      onProgress: touch,
      watchOutflow,
      queuedForBrowser: request.queuedForBrowser,
      browserIdleAllowanceMs: browserIdleAllowance * settings.timeoutMs,
      finish: (bytes, error, committed, browserStopped) => {
        release();
        delivery.error = error;
        const cancelled = request.signal.aborted || browserStopped;
        setImmediate(() => report(bytes, error, committed && delivery.handedOver, cancelled));
      },
    });
    if ((await streaming) && !body.destroyed) {
      delivery.handedOver = true;
      return { status, headers: plan.headers, body };
    }
    if (request.signal.aborted) return jsonResponse(499, 'Client closed request');
    if (stalledSignal.aborted) return jsonResponse(504, 'Mapbox did not respond in time');
    return refused(delivery.error)
      ? jsonResponse(502, 'Unexpected response from Mapbox')
      : jsonResponse(502, 'Mapbox ended the response early');
  };

  const findRule = (request: AuthorizedRequestInfo<Principal>) =>
    settings.rules.reduce<Promise<string | undefined>>(
      async (previous, rule) => (await previous) ?? ((await rule.test(request)) === true ? rule.name : undefined),
      Promise.resolve(undefined),
    );

  const handle = async (request: CoreRequest, started: number): Promise<CoreResponse> => {
    const target = parseTarget(request.target);
    const details = describe(request, target);
    const fetchSite = request.headers.get('sec-fetch-site');
    if (details.method !== 'GET' && details.method !== 'HEAD') {
      return deny(details, 'method-not-allowed', 405, 'Method not allowed', { allow: 'GET, HEAD' });
    }
    if (fetchSite !== null && !settings.allowedFetchSites.some((site) => site === fetchSite)) {
      return deny(details, 'cross-site', 403, `Requests with Sec-Fetch-Site "${fetchSite}" are not allowed`);
    }
    if (!target) return deny(details, 'invalid-path', 400, 'Invalid path');
    if (hasRepeatedParameters(new URLSearchParams(target.search))) {
      return deny(details, 'invalid-path', 400, 'Repeated query parameters are not allowed');
    }
    if (target.search.split('&').length > maximumParameters) {
      return deny(details, 'invalid-path', 400, `More than ${maximumParameters} query parameters are not allowed`);
    }
    if (hasMisreadPairs(target.search)) {
      return deny(details, 'invalid-path', 400, 'Query parameters that Mapbox would read differently are not allowed');
    }
    if (hasBracketedNames(details.query)) {
      return deny(details, 'invalid-path', 400, 'Query parameter names with brackets are not allowed');
    }
    if (isBlockedPath(target.path)) return deny(details, 'blocked-path', 403, 'This Mapbox API is not available here');

    const principal = await guarded(details, 'Authorization failed', started, () => options.authorize(details));
    if (!principal) return deny(details, 'unauthenticated', 401, 'Unauthorized');
    const authorized: AuthorizedRequestInfo<Principal> = { ...details, principal };
    if (isMapSessionPath(target.path)) {
      return authorized.sku
        ? forward(request, authorized, target, 'map-sessions', started)
        : deny(authorized, 'missing-sku', 400, 'Missing sku');
    }

    const rule = await guarded(authorized, 'Allowlist rule failed', started, () => findRule(authorized));
    if (rule === undefined && settings.enforce) {
      return deny(authorized, 'not-allowlisted', 403, 'This resource is not on the allowlist');
    }
    if (settings.requireSku && !authorized.sku && isSkuTilePath(target.path)) {
      return deny(authorized, 'missing-sku', 403, 'Tile requests must come from Mapbox GL JS (missing sku)');
    }
    return forward(request, authorized, target, rule ?? null, started);
  };

  return (request) => {
    const started = performance.now();
    return handle(request, started).catch((error: unknown) => {
      if (isOutcome(error)) return error.response;
      reportError(undefined, error, 500);
      return jsonResponse(500, 'Internal error');
    });
  };
};
