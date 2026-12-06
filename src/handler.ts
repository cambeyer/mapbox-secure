import { finished, pipeline, type Readable, Transform } from 'node:stream';
import { upstreamHeaders } from './headers.ts';
import { isBlockedPath, isMapSessionPath, isSkuTilePath, isValidSku, parseTarget, type Target } from './paths.ts';
import { createRedactor, streamBufferBytes } from './redact.ts';
import { planResponse, type ResponsePlan } from './response.ts';
import { compileRules } from './rules.ts';
import {
  clientParameters,
  invalid,
  isRasterArrayPath,
  PLACEHOLDER_TOKEN,
  SKU_HEADER,
  TOKEN_HEADER,
  trimTrailingSlashes,
  withoutParameters,
} from './shared.ts';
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
import { createHttp1Transport, createHttp2Transport, type UpstreamResponse } from './upstream.ts';

interface CoreRequest {
  method: string;
  target: string;
  headers: Headers;
  ip: string | undefined;
  context: unknown;
  signal: AbortSignal;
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
const maximumTimerMs = 2_147_483_647;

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

const hasRepeatedParameters = (query: URLSearchParams) => new Set(query.keys()).size !== [...query.keys()].length;

const streamBody = (
  upstream: UpstreamResponse,
  plan: ResponsePlan,
  options: {
    signal: AbortSignal;
    stalledSignal: AbortSignal;
    onProgress: () => void;
    finish: (bytes: number, error: unknown) => void;
  },
): Readable => {
  const { body: source } = upstream;
  const tally: { settled: boolean; received: number; sent: number; error?: unknown } = {
    settled: false,
    received: 0,
    sent: 0,
  };
  const cancel = () => counter.destroy();
  const stall = () => counter.destroy(new Error('No progress for timeoutMs'));
  const settle = () => {
    if (tally.settled) return;
    tally.settled = true;
    options.signal.removeEventListener('abort', cancel);
    options.stalledSignal.removeEventListener('abort', stall);
    options.finish(tally.sent, tally.error);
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
      options.onProgress();
      tally.sent += chunk.length;
      callback(null, chunk);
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
  pipeline([progress, ...plan.transforms(), counter], () => undefined);
  finished(source, (error) => {
    if (error) progress.destroy(error);
  });
  progress.once('close', cancelUnfinished);
  options.signal.addEventListener('abort', cancel, { once: true });
  options.stalledSignal.addEventListener('abort', stall, { once: true });
  source.pipe(progress);
  return counter;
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
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!(timeoutMs > 0 && timeoutMs <= maximumTimerMs)) invalid(`\`timeoutMs\` must be between 1 and ${maximumTimerMs}`);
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
  const reportError = (request: MapboxRequestInfo | undefined, error: unknown, status: number) =>
    emit({ type: 'error', request, error, status });
  const reportCancelled = (request: MapboxRequestInfo, stage: CancelStage, started: number, bytes = 0) =>
    emit({ type: 'cancelled', request, stage, bytes, durationMs: elapsed(started) });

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

  const fail = (request: MapboxRequestInfo, error: unknown, status: number, message: string) => {
    reportError(request, error, status);
    return new Outcome(jsonResponse(status, message));
  };

  const cancelled = (request: MapboxRequestInfo, stage: CancelStage, started: number) => {
    reportCancelled(request, stage, started);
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
      throw error instanceof Outcome ? error : fail(request, error, 500, message);
    }
  };

  const describe = (request: CoreRequest, target: Target | null): MapboxRequestInfo => {
    const parameters = new URLSearchParams(target?.search ?? '');
    const presented = request.headers.get(TOKEN_HEADER) || parameters.get('access_token');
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
    allowRange: boolean,
    started: number,
  ) => {
    const search = [
      withoutParameters(target.search, clientParameters),
      authorized.sku && `sku=${authorized.sku}`,
      `access_token=${encodeURIComponent(token)}`,
    ]
      .filter(Boolean)
      .join('&');
    if (request.signal.aborted) throw cancelled(authorized, 'authorizing', started);
    const abort = new AbortController();
    const stalled = setTimeout(() => abort.abort(new Error('No progress from Mapbox')), settings.timeoutMs);
    const onClientAbort = () => abort.abort(request.signal.reason);
    request.signal.addEventListener('abort', onClientAbort, { once: true });
    const upstream = await transport(upstreamUrl(target.path, search), {
      method: authorized.method,
      headers: upstreamHeaders(request.headers, options.referer, allowRange),
      signal: abort.signal,
    })
      .finally(() => request.signal.removeEventListener('abort', onClientAbort))
      .catch((error: unknown) => {
        clearTimeout(stalled);
        throw request.signal.aborted
          ? cancelled(authorized, 'awaiting-upstream', started)
          : abort.signal.aborted
            ? fail(authorized, error, 504, 'Mapbox did not respond in time')
            : fail(authorized, error, 502, 'Could not reach Mapbox');
      });
    stalled.refresh();
    return {
      upstream,
      stalledSignal: abort.signal,
      release: () => clearTimeout(stalled),
      refresh: () => stalled.refresh(),
    };
  };

  const forward = async (
    request: CoreRequest,
    authorized: AuthorizedRequestInfo<Principal>,
    target: Target,
    rule: string | null,
    started: number,
  ): Promise<CoreResponse> => {
    const allowRange = isRasterArrayPath(target.path);
    const { upstream, stalledSignal, release, refresh } = await openUpstream(
      request,
      authorized,
      target,
      allowRange,
      started,
    );
    const { status } = upstream;
    const plan = planResponse(
      upstream,
      authorized.method,
      request.headers.get('accept-encoding'),
      allowRange,
      redactor,
    );
    if (typeof plan === 'string') {
      release();
      upstream.cancel();
      throw fail(authorized, new Error(`Unexpected upstream ${plan}`), 502, 'Unexpected response from Mapbox');
    }
    const report = (bytes: number, error: unknown) => {
      if (request.signal.aborted) return reportCancelled(authorized, 'streaming', started, bytes);
      if (error !== undefined) return reportError(authorized, error, status);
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
    const finish = (bytes: number, error: unknown) => {
      release();
      report(bytes, error);
    };
    if (!plan.hasBody) {
      finished(upstream.body.resume(), release);
      report(0, undefined);
      return { status, headers: plan.headers, body: null };
    }
    return {
      status,
      headers: plan.headers,
      body: streamBody(upstream, plan, {
        signal: request.signal,
        stalledSignal,
        onProgress: refresh,
        finish,
      }),
    };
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
    if (hasRepeatedParameters(details.query)) {
      return deny(details, 'invalid-path', 400, 'Repeated query parameters are not allowed');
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
      if (error instanceof Outcome) return error.response;
      reportError(undefined, error, 500);
      return jsonResponse(500, 'Internal error');
    });
  };
};
