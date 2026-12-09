import type { Agent } from 'node:http';

export type Awaitable<Value> = Value | Promise<Value>;

export interface MapboxRequestInfo {
  /** `GET` or `HEAD` (anything else is refused before `authorize` runs). */
  readonly method: string;
  /** Mapbox API path without your mount path or query, e.g. `/styles/v1/mapbox/streets-v12`. Percent-encoded, with encoded letters and digits decoded (`%61cme` is `acme`), as forwarded; Node's URL parser may further percent-encode characters such as `"` and `{`. */
  readonly path: string;
  /** Query parameters from the browser, minus `access_token` and `sku`. Read-only: changing it doesn't change what is forwarded. */
  readonly query: URLSearchParams;
  /** Incoming request headers. Read-only. */
  readonly headers: Headers;
  /** Per-user token sent by the browser (header or `access_token`), or `undefined` for none/the placeholder. */
  readonly clientToken: string | undefined;
  /** GL JS billing-session token, if present. */
  readonly sku: string | undefined;
  readonly ip: string | undefined;
  /** Your framework's request object (Express `req`, Fastify `request`, web `Request`, …). */
  readonly context: unknown;
  /** Aborts when the browser cancels the request. Pass it to slow work in `authorize` or rules. */
  readonly signal: AbortSignal;
}

export interface AuthorizedRequestInfo<Principal = unknown> extends MapboxRequestInfo {
  /** Whatever `authorize` returned. */
  readonly principal: Principal;
}

/** The request as far as it got: `principal` is set once `authorize` has allowed it. */
export type ReportedRequestInfo<Principal = unknown> = MapboxRequestInfo & { readonly principal?: Principal };

export type AuthorizeFunction<Principal = unknown> = (
  request: MapboxRequestInfo,
) => Awaitable<Principal | false | null | undefined>;

export interface RuleObject<Principal = unknown> {
  name?: string | undefined;
  /** Glob (`*` = one segment, `**` = any) or `^`-anchored RegExp, matched against `path`. */
  path?: string | RegExp | undefined;
  when?: ((request: AuthorizedRequestInfo<Principal>) => Awaitable<boolean>) | undefined;
}

export type AllowRule<Principal = unknown> =
  | string
  | RegExp
  | ((request: AuthorizedRequestInfo<Principal>) => Awaitable<boolean>)
  | RuleObject<Principal>;

export type DenyReason =
  | 'method-not-allowed'
  | 'cross-site'
  | 'invalid-path'
  | 'blocked-path'
  | 'unauthenticated'
  | 'not-allowlisted'
  | 'missing-sku';

export type CancelStage = 'authorizing' | 'awaiting-upstream' | 'streaming';

export const fetchSiteValues = ['same-origin', 'same-site', 'cross-site', 'none'] as const;

export type FetchSite = (typeof fetchSiteValues)[number];

export type MapboxEvent<Principal = unknown> =
  | {
      type: 'completed';
      request: AuthorizedRequestInfo<Principal>;
      rule: string | null;
      allowlisted: boolean;
      status: number;
      bytes: number;
      durationMs: number;
    }
  | {
      type: 'cancelled';
      request: ReportedRequestInfo<Principal>;
      stage: CancelStage;
      /** Bytes written to the response before the browser went away (some may not have reached it). */
      bytes: number;
      durationMs: number;
      /** Set once the allowlist was checked, as on `completed`. */
      rule?: string | null;
      allowlisted?: boolean;
    }
  | { type: 'denied'; request: ReportedRequestInfo<Principal>; reason: DenyReason; status: number; durationMs: number }
  | {
      type: 'error';
      request: ReportedRequestInfo<Principal>;
      error: unknown;
      status: number;
      durationMs: number;
      /** Set once the allowlist was checked, as on `completed`. */
      rule?: string | null;
      allowlisted?: boolean;
    };

export interface MapboxHandlerOptions<Principal = unknown> {
  /** Your real Mapbox token. Never leaves the server. */
  accessToken: string;
  /** Return the signed-in user (or `true`) to allow, falsy to answer 401. */
  authorize: AuthorizeFunction<Principal>;
  /** What may be fetched; everything else gets 403. */
  allow: readonly AllowRule<Principal>[];
  /** Where the handler is mounted. Default `/mapbox`. */
  basePath?: string | undefined;
  /** `report` forwards non-allowlisted requests and flags them in events. Default `enforce`. */
  allowlistMode?: 'enforce' | 'report' | undefined;
  /** Refuse tile requests without GL JS's `sku` (they would bill per request). Default `true`. */
  requireSku?: boolean | undefined;
  /** `Sec-Fetch-Site` values to accept (requests without the header are judged by `authorize` alone). Default `['same-origin', 'none']`. */
  allowedFetchSites?: readonly FetchSite[] | undefined;
  /** Default `https://api.mapbox.com`. */
  upstream?: string | undefined;
  /** Talk to Mapbox over pooled HTTP/2 connections (cheap cancellation). Default: `true` for https without an `agent`. */
  http2?: boolean | undefined;
  /** `Referer` sent upstream, for URL-restricted tokens. */
  referer?: string | undefined;
  /** Abort when nothing moves (no response headers, or no data in either direction, where compressed data counts once it decodes to something) for this long; a browser that is behind gets four times as long. Default 15000. */
  timeoutMs?: number | undefined;
  /** HTTP/1.1 agent (implies `http2: false`). */
  agent?: Agent | undefined;
  /** One event per request: completed, cancelled, denied or error. */
  onEvent?: ((event: MapboxEvent<Principal>) => unknown) | undefined;
}
