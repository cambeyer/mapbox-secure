import { finished } from 'node:stream';
import { admit } from './admission.ts';
import { stallWatch, streamBody } from './body.ts';
import { createExchange, type Exchange } from './exchange.ts';
import { upstreamHeaders } from './headers.ts';
import type { Settings } from './options.ts';
import {
  expectsTokenInUrl,
  isMapSessionPath,
  isSkuTilePath,
  isTileJsonPath,
  isValidSku,
  parseTarget,
  pathOf,
  type Target,
} from './paths.ts';
import { type ByteRange, parseRange, widenRange } from './range.ts';
import { BodyError } from './redact.ts';
import { type CoreHandler, type CoreRequest, type CoreResponse, failed, failures } from './respond.ts';
import { planResponse } from './response.ts';
import { suggestRule } from './rules.ts';
import { createScrubber } from './scrub.ts';
import {
  callSafely,
  clientParameters,
  isRasterArrayPath,
  onAbort,
  PLACEHOLDER_TOKEN,
  prefixed,
  propertyOf,
  SKU_HEADER,
  TOKEN_HEADER,
  trimTrailingSlashes,
  warnOnce,
  withoutParameters,
} from './shared.ts';
import type { AuthorizedRequestInfo, MapboxEvent, MapboxRequestInfo } from './types.ts';
import { discard } from './upstream.ts';

const browserIdleAllowance = 4;

const isPlaceholder = (token: string | null) => !token || token === PLACEHOLDER_TOKEN || /^\w{2}\.x+\.x+$/.test(token);

const bypassedClient = (path: string, parameters: URLSearchParams) =>
  parameters.has('access_token') &&
  isPlaceholder(parameters.get('access_token')) &&
  /^\/(?:styles\/v1|fonts\/v1|v4|raster\/v1)\//i.test(path) &&
  !expectsTokenInUrl(path);

const browserLeft = (request: CoreRequest) => request.signal.aborted || request.answeredElsewhere?.() === true;

const refused = (error: unknown) => error instanceof BodyError || propertyOf(error, 'code') === 'Z_DATA_ERROR';

const loggedLines = 100;

const logged = { lines: 0 };

const developmentLog = (line: string) => {
  logged.lines += 1;
  if (logged.lines <= loggedLines) console.warn(line);
  if (logged.lines === loggedLines) {
    console.warn(prefixed(`logged ${loggedLines} denials and errors; pass \`onEvent\` to see the rest`));
  }
};

export const createCore = <Principal>(settings: Settings<Principal>): CoreHandler => {
  const { token, transport, redactor } = settings;
  const upstreamPrefix = trimTrailingSlashes(settings.upstream.pathname);
  const upstreamUrl = (path: string, search: string) =>
    new URL(`${settings.upstream.origin}${upstreamPrefix}${path}?${search}`);
  const exchangeOptions = {
    emit: (event: MapboxEvent<Principal>) => callSafely(settings.onEvent, event),
    reportable: createScrubber(redactor),
    log: settings.logs ? developmentLog : undefined,
  };

  const describe = (request: CoreRequest, target: Target | null, parameters: URLSearchParams): MapboxRequestInfo => {
    const presented = request.headers.get(TOKEN_HEADER) ?? parameters.get('access_token');
    return {
      method: request.method.toUpperCase(),
      path: target?.path ?? pathOf(request.target),
      query: new URLSearchParams(withoutParameters(target?.search ?? '', clientParameters)),
      headers: request.headers,
      clientToken: isPlaceholder(presented) ? undefined : (presented ?? undefined),
      sku: [parameters.get('sku'), request.headers.get(SKU_HEADER)].find(isValidSku),
      ip: request.ip,
      context: request.context,
      signal: request.signal,
    };
  };

  const openUpstream = async (
    exchange: Exchange<Principal>,
    request: CoreRequest,
    authorized: AuthorizedRequestInfo<Principal>,
    target: Target,
    range: ByteRange | undefined,
  ) => {
    const search = withoutParameters(
      target.search,
      [...clientParameters, 'callback'],
      authorized.sku && `sku=${authorized.sku}`,
      `access_token=${encodeURIComponent(token)}`,
    );
    if (browserLeft(request)) return exchange.cancel('authorizing');
    const abort = new AbortController();
    const watch = stallWatch(settings.timeoutMs, () => abort.abort(new Error('No progress from Mapbox')));
    const unlink = onAbort(request.signal, () => abort.abort(request.signal.reason));
    const upstream = await transport(upstreamUrl(target.path, search), {
      method: authorized.method,
      headers: upstreamHeaders(request.headers, settings.referer, range && widenRange(range, redactor.overlap)),
      signal: abort.signal,
    })
      .finally(unlink)
      .catch((error: unknown) => {
        watch.stop();
        if (request.signal.aborted) return exchange.cancel('awaiting-upstream');
        return abort.signal.aborted
          ? exchange.fail(new Error('Mapbox did not respond within `timeoutMs`', { cause: error }), failures.timedOut)
          : exchange.fail(error, failures.unreachable);
      });
    watch.touch();
    return { upstream, stalledSignal: abort.signal, watch };
  };

  const forward = async (
    exchange: Exchange<Principal>,
    request: CoreRequest,
    authorized: AuthorizedRequestInfo<Principal>,
    target: Target,
  ): Promise<CoreResponse> => {
    const range = isRasterArrayPath(target.path) ? parseRange(request.headers.get('range')) : undefined;
    const { upstream, stalledSignal, watch } = await openUpstream(exchange, request, authorized, target, range);
    const abandon = () => {
      watch.stop();
      upstream.cancel();
    };
    const plan = planResponse(upstream, {
      method: authorized.method,
      acceptEncoding: request.uncompressed ? null : request.headers.get('accept-encoding'),
      ifNoneMatch: request.headers.get('if-none-match'),
      range,
      redactor,
      tileJson: isTileJsonPath(target.path),
    });
    if (browserLeft(request)) {
      abandon();
      return exchange.cancel('awaiting-upstream');
    }
    if (typeof plan === 'string') {
      watch.stop();
      discard(upstream);
      const failure = upstream.status === 401 ? failures.refusedToken : failures.unexpected;
      return exchange.fail(new Error(`Unexpected upstream ${plan}`), failure);
    }
    const { status } = plan;
    const delivery: { handedOver: boolean; error?: unknown } = { handedOver: false };
    const failureOf = (error: unknown) =>
      stalledSignal.aborted ? failures.timedOut : refused(error) ? failures.unexpected : failures.endedEarly;
    if (!plan.hasBody) {
      finished(upstream.body.resume(), watch.stop);
      exchange.complete(authorized, status, 0);
      return { status, headers: plan.headers, body: null };
    }
    const settle = (bytes: number, error: unknown, committed: boolean, browserGone: boolean) => {
      if (browserGone) return exchange.cancelled('streaming', bytes);
      if (error !== undefined) return exchange.report(error, committed ? status : failureOf(error)[0]);
      exchange.complete(authorized, status, bytes);
    };
    const { body, streaming } = streamBody(upstream, plan, {
      signal: request.signal,
      stalledSignal,
      onProgress: watch.touch,
      watchOutflow: watch.watchOutflow,
      queuedForBrowser: request.queuedForBrowser,
      browserIdleAllowanceMs: browserIdleAllowance * settings.timeoutMs,
      finish: (bytes, error, committed, browserStopped) => {
        watch.stop();
        delivery.error = error;
        const browserGone = request.signal.aborted || browserStopped;
        queueMicrotask(() => settle(bytes, error, committed && delivery.handedOver, browserGone));
      },
    });
    if ((await streaming) && !body.destroyed) {
      delivery.handedOver = true;
      return { status, headers: plan.headers, body };
    }
    return failed(request.signal.aborted ? failures.closed : failureOf(delivery.error));
  };

  const findRule = (request: AuthorizedRequestInfo<Principal>) =>
    settings.rules.reduce<Promise<string | undefined>>(
      async (previous, rule) => (await previous) ?? ((await rule.test(request)) === true ? rule.name : undefined),
      Promise.resolve(undefined),
    );

  const handle = async (
    exchange: Exchange<Principal>,
    request: CoreRequest,
    details: MapboxRequestInfo,
    parsed: Target | null,
    parameters: URLSearchParams,
  ): Promise<CoreResponse> => {
    const fetchSite = request.headers.get('sec-fetch-site');
    const target = admit(details.method, fetchSite, settings.allowedFetchSites, parsed, parameters);
    if (!('path' in target)) return exchange.deny(...target);
    const bypassed = bypassedClient(target.path, parameters);
    if (bypassed) {
      warnOnce(
        'MAPBOX_SECURE_TRANSFORM_REQUEST',
        'map requests arrive with the placeholder token in the URL: pass transformRequest from secureMapbox() to the Map, or map loads go unreported and per-user tokens are not sent',
      );
    }
    const principal = await exchange.whileConnected(() => settings.authorize(details), 'Authorization failed');
    if (!principal) {
      const hint = bypassed ? ': the request did not go through transformRequest from secureMapbox()' : '';
      return exchange.deny('unauthenticated', 401, `Unauthorized${hint}`);
    }
    const authorized = exchange.authorized(principal);
    if (isMapSessionPath(target.path)) {
      exchange.matched('map-sessions');
      return authorized.sku
        ? forward(exchange, request, authorized, target)
        : exchange.deny('missing-sku', 400, 'Missing sku');
    }
    const rule = await exchange.whileConnected(() => findRule(authorized), 'Allowlist rule failed');
    if (rule === undefined && settings.enforce) {
      const suggested = suggestRule(target.path, authorized.query);
      const hint = suggested ? ` (${suggested} would allow it)` : '';
      return exchange.deny('not-allowlisted', 403, `This resource is not on the allowlist${hint}`);
    }
    exchange.matched(rule ?? null);
    if (settings.requireSku && !authorized.sku && isSkuTilePath(target.path)) {
      const given = parameters.has('sku') || request.headers.has(SKU_HEADER);
      return exchange.deny(
        'missing-sku',
        403,
        `Tile requests must come from Mapbox GL JS (${given ? 'invalid' : 'missing'} sku)`,
      );
    }
    return forward(exchange, request, authorized, target);
  };

  return async (request) => {
    const target = parseTarget(request.target);
    const parameters = new URLSearchParams(target?.search);
    const details = describe(request, target, parameters);
    const exchange = createExchange<Principal>(details, exchangeOptions);
    return handle(exchange, request, details, target, parameters).catch(exchange.settle);
  };
};
