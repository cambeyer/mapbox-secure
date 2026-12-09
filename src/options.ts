import http from 'node:http';
import https from 'node:https';
import { normalizeBasePath } from './paths.ts';
import { createRedactor } from './redact.ts';
import { compileRules } from './rules.ts';
import {
  DEFAULT_BASE_PATH,
  invalid,
  isWebUrl,
  optional,
  optionsOf,
  PLACEHOLDER_TOKEN,
  plainWebUrl,
  propertyOf,
  validTimerMs,
  warnOnce,
} from './shared.ts';
import { type FetchSite, fetchSiteValues, type MapboxHandlerOptions } from './types.ts';
import { createHttp1Transport, createHttp2Transport } from './upstream.ts';

const headerSafe = /^[\x20-\x7e]*$/;

const validFetchSites = (sites: readonly FetchSite[]) =>
  Array.isArray(sites) && sites.length > 0 && sites.every((site) => fetchSiteValues.includes(site))
    ? sites
    : invalid(
        `\`allowedFetchSites\` must be a non-empty array of ${fetchSiteValues.map((site) => `'${site}'`).join(', ')}`,
      );

const validUpstream = (given: string | undefined) => {
  const upstream = URL.parse(given ?? 'https://api.mapbox.com') ?? invalid('`upstream` must be a URL');
  if (!isWebUrl(upstream) || upstream.search || upstream.hash) invalid(`\`upstream\` ${plainWebUrl}`);
  if (upstream.protocol === 'http:' && /(?:^|\.)mapbox\.(?:com|cn)\.?$/i.test(upstream.hostname)) {
    invalid("`upstream` must use https for Mapbox's own hosts, or the token would be sent in cleartext");
  }
  if (upstream.username || upstream.password) {
    invalid('`upstream` must not contain credentials; give an `agent` to reach a gateway that needs them');
  }
  return upstream;
};

const validAgent = (agent: http.Agent | undefined, upstream: URL, http2: boolean | undefined) => {
  if (agent === undefined) return undefined;
  if (typeof propertyOf(agent, 'addRequest') !== 'function') {
    invalid('`agent` must be an http.Agent or https.Agent');
  }
  const plainAgentForHttps = upstream.protocol === 'https:' && agent.constructor === http.Agent;
  const secureAgentForHttp = upstream.protocol === 'http:' && agent instanceof https.Agent;
  if (plainAgentForHttps || secureAgentForHttp) {
    invalid('`agent` must match `upstream`: an https.Agent for https, an http.Agent for http');
  }
  if (http2 === true) invalid('`agent` is for HTTP/1.1; remove it or `http2: true`');
  return agent;
};

const quietEnvironment = () => !['development', '', undefined].includes(globalThis.process?.env?.NODE_ENV);

export const resolveSettings = <Principal>(given: MapboxHandlerOptions<Principal>) => {
  const options = optionsOf(
    given,
    {
      accessToken: true,
      authorize: true,
      allow: true,
      basePath: true,
      allowlistMode: true,
      requireSku: true,
      allowedFetchSites: true,
      upstream: true,
      referer: true,
      timeoutMs: true,
      http2: true,
      agent: true,
      onEvent: true,
    },
    'createMapboxHandler()',
  );
  const token = typeof options.accessToken === 'string' ? options.accessToken.trim() : '';
  if (token === '') invalid('`accessToken` (your real Mapbox token) is required');
  if (token === PLACEHOLDER_TOKEN) invalid('`accessToken` is the placeholder token; pass your real Mapbox token');
  if (typeof options.authorize !== 'function') {
    invalid('`authorize` is required: return the signed-in user to allow a request, or false to refuse it');
  }
  if (!['enforce', 'report', undefined].includes(options.allowlistMode)) {
    invalid("`allowlistMode` must be 'enforce' or 'report'");
  }
  const upstream = validUpstream(options.upstream);
  const refererUrl = typeof options.referer === 'string' ? URL.parse(options.referer) : null;
  if (options.referer !== undefined && !(isWebUrl(refererUrl) && headerSafe.test(String(options.referer)))) {
    invalid('`referer` must be a URL string without control characters');
  }
  optional(options.onEvent, 'function', '`onEvent`');
  optional(options.requireSku, 'boolean', '`requireSku`');
  optional(options.http2, 'boolean', '`http2`');
  const agent = validAgent(options.agent, upstream, options.http2);
  const timeoutMs = validTimerMs(options.timeoutMs ?? 15_000, 'timeoutMs');
  if (token.startsWith('sk.')) {
    warnOnce(
      'MAPBOX_SECURE_SECRET_TOKEN',
      'a secret (sk.) Mapbox token is configured; maps only need a public (pk.) token',
    );
  }
  return {
    token,
    upstream,
    timeoutMs,
    basePath: normalizeBasePath(options.basePath ?? DEFAULT_BASE_PATH),
    authorize: options.authorize,
    onEvent: options.onEvent,
    referer: options.referer,
    logs: options.onEvent === undefined && !quietEnvironment(),
    redactor: createRedactor(token),
    rules: compileRules(options.allow),
    enforce: options.allowlistMode !== 'report',
    requireSku: options.requireSku ?? true,
    allowedFetchSites: validFetchSites(options.allowedFetchSites ?? ['same-origin', 'none']),
    transport:
      (options.http2 ?? upstream.protocol === 'https:') && !agent
        ? createHttp2Transport({ healthCheckMs: Math.min(timeoutMs / 4, 5_000), connectTimeoutMs: timeoutMs })
        : createHttp1Transport(agent),
  };
};

export type Settings<Principal> = ReturnType<typeof resolveSettings<Principal>>;
