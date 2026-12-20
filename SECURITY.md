# Security

## Reporting a vulnerability

Please report vulnerabilities privately through [GitHub's private vulnerability reporting](https://github.com/cambeyer/mapbox-secure/security/advisories/new), not in a public issue.

## Security model

mapbox-secure keeps your Mapbox token on the server. The browser talks only to your own endpoint, which checks who is asking (`authorize`) and what they ask for (the allowlist) before it calls Mapbox with the real token. The [README](https://github.com/cambeyer/mapbox-secure#security-summary) has a short summary; this page has the detail.

| Threat                                               | Mitigation                                                                                                                                                                                                                                               |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token copied from page source or DevTools            | The browser only ever has a placeholder, or a short-lived token that only your server accepts. Rotate the token you used before adopting this.                                                                                                           |
| Anonymous use of your quota                          | `authorize` is required, and anything falsy gets `401` before Mapbox is contacted. If it throws, the request fails closed with `500`.                                                                                                                    |
| Using your token for other APIs                      | Default-deny allowlist. Account APIs are blocked even under a catch-all rule (see below). Only `GET` and `HEAD` are forwarded.                                                                                                                           |
| Mapbox echoing your token                            | Bodies and headers are scrubbed as they stream; compressed tiles that contain it are aborted before any of it is released. See [token scrubbing](https://github.com/cambeyer/mapbox-secure/blob/main/docs/internals.md#token-scrubbing).                 |
| Your users' credentials reaching Mapbox              | Only an exact allowlist of request headers is forwarded (see below). Cookies and `Authorization` never reach Mapbox.                                                                                                                                     |
| A CDN serving authenticated content to anyone        | Forwarded responses with content are always `Cache-Control: private`. See [caching](https://github.com/cambeyer/mapbox-secure/blob/main/docs/billing.md#caching-and-mapboxs-terms).                                                                      |
| Content from Mapbox running script on your origin    | Every forwarded response carries `Content-Security-Policy: sandbox; default-src 'none'` and `nosniff`. A JSONP `callback` parameter is never forwarded, and a Mapbox response typed as JavaScript is refused with `502`.                                 |
| Path tricks (`..`, `%2e%2e`, `\`, `//`, `/%74okens`) | Paths are decoded and checked before anything is forwarded (see below). Anything ambiguous is refused with `400`.                                                                                                                                        |
| Other sites making your users' browsers load maps    | Requests whose `Sec-Fetch-Site` isn't `same-origin` (or `none`) are refused by default, including sibling subdomains and other localhost ports. See `allowedFetchSites`.                                                                                 |
| Signed-in users running up your bill                 | Every request needs `authorize`, tiles need GL JS's `sku`, and every request is attributable to a user through `onEvent`. Add your framework's rate limiter in front if you need hard caps.                                                              |
| Upstream misbehaviour                                | Redirects, unknown encodings, unexpected partial responses and statuses outside 200–599 are refused (`502`). Bodies cut short end with an error. Timeouts give `504`. See below.                                                                         |
| Monitoring tools recording your token                | Mapbox only accepts the token in the URL, so Node's diagnostics channels, which HTTP instrumentation such as OpenTelemetry reads, see it in the request to Mapbox. Configure your monitoring to redact the `access_token` query parameter.               |
| Crashes                                              | Throwing or rejecting `authorize` or rule functions become `500` responses and `error` events; errors from `onEvent` are ignored. Malformed requests get `400`, and a corrupt upstream body ends only that response. None of them take the process down. |

## Blocked APIs

These are refused with `403 blocked-path` even if a rule matches, and even in report mode: `/tokens`, `/uploads`, `/datasets`, `/tilesets`, `/analytics`, `/scopes`, `/statistics`, `/billing`, `/account` and `/accounts`, and account listings such as `/styles/v1/{owner}` and `/fonts/v1/{owner}`.

## Paths

- Percent-encoded letters, digits and `-._~` are decoded first, so `/%74okens` is `/tokens` and `%61cme` is `acme`. Put access rules in `authorize` and `allow`, not in path-matching middleware in front of the handler: only the handler's own checks see the path exactly as it is forwarded.
- An encoded `/` (`%2F`) or `\` (`%5C`) inside a segment is allowed, and forwarded still encoded. Static Images overlays, geocoding queries such as `Unit 3%2F45`, and Address Autofill need this.
- A segment is refused (`400 invalid-path`) if, fully decoded (`%252F` counts as `/`), it is empty, starts with `/` or `\`, has a `.` or `..` piece, contains NUL, or is escaped more than 4 levels deep.
- Also refused: `//`, a raw `\`, malformed `%` escapes, `#`, characters outside printable ASCII, and targets over 4096 characters.
- Blocked APIs, the `sku` requirement and map-session handling are checked against three readings: the path as forwarded, the fully decoded path, and the decoded path with separators collapsed. So `/tokens%2Fv2` stays blocked. (Live probes showed Mapbox doesn't decode `%2F` when routing, so this is defence in depth.)
- Allowlist rules match the path as forwarded. A glob's `*` matches within one segment, including `%2F`.
- The path and query that are checked are what is forwarded, except that Node's URL parser percent-encodes a few characters such as `"` and `{`, which doesn't change what they mean.
- Express 4 itself collapses a `//` straight after the mount path, so there the request is served as the single-slash path.
- `handleRequest` gets a web `Request`, whose URL has already resolved `.` and `..` segments (even encoded) and turned `\` into `/`. There the request is served as the resolved path, which is the path that is checked and forwarded, so it is never refused for them.

## Query parameters

Rules see the parameters Mapbox gets, apart from a JSONP `callback`, which is never forwarded. Requests are refused with `400 invalid-path` if they:

- repeat a query parameter;
- use a bracketed name such as `limit[]` (which Mapbox reads as `limit`);
- start a name with `?`;
- contain `]=` (which Mapbox reads as the end of a name);
- have more than 200 parameters;
- contain `%00` or a malformed `%` escape.

`access_token` and `sku` from the browser are removed, and a JSONP `callback` is never forwarded, whatever their letter case. Other query parameters are forwarded unchanged (Mapbox APIs need them), so don't put your app's own credentials in map URLs.

## Request headers sent to Mapbox

Only these are forwarded: `accept`, `accept-language`, `if-none-match`, `if-modified-since` and `user-agent`; `range` and `if-range` for raster-array tiles; `accept-encoding`; and `referer` if you configure one.

Cookies, `Authorization`, `Proxy-Authorization`, CSRF headers, `Origin`, the browser's `Referer` and `X-Forwarded-*` are dropped.

Browser headers such as `user-agent` are passed through on purpose: Mapbox refuses requests that look like they come from a backend.

## Response headers

- `Set-Cookie`, CORS and CDN headers from Mapbox are dropped.
- Every forwarded response carries `Content-Security-Policy: sandbox; default-src 'none'` and `X-Content-Type-Options: nosniff`, so nothing from Mapbox can run script on your origin, even if opened as a page or loaded with `<script src>`.

## Upstream misbehaviour

- Redirects, unknown encodings, unexpected partial responses and statuses outside 200–599 are refused with `502`.
- Mapbox refusing your server's token (`401`) becomes `502` with the message "Mapbox refused the server's access token", so your sign-in handling isn't triggered for signed-in users.
- A body cut short ends with an error instead of looking complete whenever that can be detected. Over HTTP/1.0, such as nginx's default `proxy_pass`, a body without a length can't be ended with an error, so set `proxy_http_version 1.1;`.
- Errors before the first byte become a clean `502` or `504`.
- Compressed bodies that fail to decode end with an error, as do compressed responses that produce no output for over 1 MB.
- Silent connections are detected with a ping and replaced. If the browser disconnects, the upstream request is aborted.
- An HTTP/2 framing violation makes Node close the whole connection, failing the other responses on it as errors, never as complete.

Details: [docs/internals.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/internals.md).

## Not in scope

- A signed-in user can still use your map within the limits you set. That's your product working as intended.
- Map data a user already loaded may stay viewable in that browser's cache after sign-out (at most 30 days of freshness, plus Mapbox's short stale windows).
- Per-user tokens are bearer tokens until they expire, so keep the TTL short.
- A malicious upstream receives your token anyway; scrubbing guards against Mapbox echoing it, not against a hostile Mapbox.
