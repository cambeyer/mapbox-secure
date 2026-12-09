<h1 align="center">mapbox-secure</h1>

<p align="center">
  <strong>Keep your Mapbox access token off the client.</strong><br />
  Serve Mapbox GL JS through your own authenticated, allowlisted endpoint, with optional short-lived per-user tokens.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/mapbox-secure"><img alt="npm" src="https://img.shields.io/npm/v/mapbox-secure.svg" /></a>
  <a href="https://github.com/cambeyer/mapbox-secure/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/cambeyer/mapbox-secure/actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="Node.js" src="https://img.shields.io/badge/node-%E2%89%A522.23.5-339933" />
  <img alt="Dependencies" src="https://img.shields.io/badge/runtime%20dependencies-0-brightgreen" />
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg" /></a>
</p>

---

```ts
// server
app.use(
  '/mapbox',
  createMapboxHandler({
    accessToken: process.env.MAPBOX_ACCESS_TOKEN!,
    authorize: (request) => (request.context as express.Request).user ?? false, // req.user from Passport
    allow: [rules.mapRendering()],
  }).middleware,
);

// browser
const secure = secureMapbox(mapboxgl);
new mapboxgl.Map({
  container: 'map',
  style: 'mapbox://styles/mapbox/standard',
  transformRequest: secure.transformRequest,
});
```

Your real token never reaches the browser. Only signed-in users can load map data, and only the map data you allow.

## Contents

- [Why](#why)
- [How it works](#how-it-works)
- [Features](#features)
- [Quick start](#quick-start)
- [Cookie mode or per-user token mode](#cookie-mode-or-per-user-token-mode)
- [Allowlist rules](#allowlist-rules)
- [Browser client](#browser-client)
- [Framework recipes](#framework-recipes)
- [Cancellation](#cancellation)
- [Billing and map sessions](#billing-and-map-sessions)
- [Security model](#security-model)
- [Logging and per-user usage](#logging-and-per-user-usage)
- [Scaling and rate limiting](#scaling-and-rate-limiting)
- [Configuration reference](#configuration-reference)
- [Integration checklist (for humans and AI coding agents)](#integration-checklist-for-humans-and-ai-coding-agents)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Why

Mapbox GL JS needs an access token in the browser, and Mapbox calls these `pk.` tokens "public". But anything in your page source belongs to whoever opens DevTools.

- **URL restrictions are a Referer check.** They stop someone pasting your token into their own website. They don't stop a script or server, which can send any `Referer` it likes. [Mapbox's own docs](https://docs.mapbox.com/accounts/guides/tokens/#url-restrictions) call them "a best-effort mitigation technique".
- **Scopes are coarse.** A token that can render maps can load any style, tileset or font, as often as anyone likes.
- **You pay for whatever the token is used for.** Under Mapbox's Product Terms you are responsible for usage "whether or not authorized by Customer".

`mapbox-secure` swaps the long-lived public token for your app's own authentication. The browser talks only to your server. Your server checks who is asking and what they're asking for, and then makes the call to Mapbox with a token that never leaves the server.

## How it works

```mermaid
sequenceDiagram
    participant Browser as Browser (Mapbox GL JS)
    participant Server as Your server (mapbox-secure)
    participant Mapbox as api.mapbox.com
    Browser->>Server: GET /mapbox/v4/…/15/9649/12314.vector.pbf<br/>session cookie or x-mapbox-secure-token
    Server->>Server: authorize → allowlist
    Server->>Mapbox: same request + your real token<br/>(allowlisted headers only)
    Mapbox-->>Server: tile (compressed)
    Server-->>Browser: streamed back, token scrubbed, Cache-Control: private
```

1. `secureMapbox(mapboxgl)` sets GL JS's `baseApiUrl` to your own origin (`/mapbox`) and gives it a placeholder token. Every style, tile, font and sprite request now goes to your server, carrying your normal session cookie.
2. mapbox-secure runs your `authorize` function, so it uses your auth, whatever that is. It then checks the request against a default-deny allowlist, injects your real token, and forwards only an exact allowlist of headers to Mapbox.
3. The response streams back. If Mapbox echoes your token in a body or header (it does, in TileJSON tile URLs), the token is redacted on the fly, in any compression format.

## Features

- 🔐 **No usable token in the browser.** A placeholder in cookie mode, or a short-lived HMAC-signed per-user token that only your server accepts.
- 🪪 **Bring your own auth.** Sessions, Passport, Auth.js, JWTs: `authorize` gets the request and your framework's request object.
- 🚦 **Default-deny allowlist.** Rule helpers are checked against the exact requests real GL JS makes for `streets-v12` and `standard`. They also accept globs, anchored regexes and principal-aware functions (e.g. "satellite only for paying users").
- 🧽 **Thorough token scrubbing.** Every response body and header is checked for your token, in every compression format Mapbox uses and across chunk boundaries:
  - Text responses (styles, TileJSON) have it replaced with the same number of bytes.
  - In TileJSON, absolute 3D tile URLs (which Mapbox returns for some 3D tilesets, and for others when a map sets `language` or `worldview`, and which GL JS would otherwise fetch straight from Mapbox) are rewritten to `mapbox://3dtiles/…` (in documents up to 1 MB, far larger than real TileJSON), so GL JS sends them through the endpoint too.
  - Compressed tiles pass through untouched while a decoded copy is scanned. If the token ever appeared in one, the response would be aborted before any of the token was released.
- 🧾 **Billing-aware.** When `baseApiUrl` points at your server, GL JS silently skips its map-session (billing) call. mapbox-secure reports each session to Mapbox instead, and refuses tile requests that would be billed per request.
- 🪶 **Stateless.** No stores, caches or shared state: run as many instances as you like behind a load balancer.
- 🛡️ **Hardened by default:**
  - Account APIs (`/tokens`, `/uploads`, …) are always blocked.
  - Path tricks (`..`, `%2e%2e`, `%2f`, percent-encoded letters) are refused or decoded before checks.
  - Requests from other sites, including sibling subdomains, are refused.
  - `Range` is forwarded only for raster-array tiles (elsewhere it's ignored), and each range is scrubbed together with the bytes around it, so a token can't be pieced together from partial responses.
  - Cookies and `Authorization` never reach Mapbox.
  - Every forwarded response with content is marked `Cache-Control: private`, so a CDN can't serve authenticated map content to anyone. (A `304` from Mapbox without `Cache-Control`, or with one that gives no freshness, is passed on without `Cache-Control` or `Age`, so the browser keeps the headers it stored.)
- 🛑 **Cancellation-aware.** GL JS abandons tiles constantly while you pan. The moment it does, the request to Mapbox is cancelled, at whatever stage it has reached. Over HTTP/2 that's a single stream reset, and the connection to Mapbox stays warm.
- 🌊 **Streams everything over HTTP/2.** Nothing is buffered beyond what the token check needs (normally one chunk of a compressed tile, never more than 1 MB) and what a slow browser hasn't read yet (about 3 MB at most, plus a few MB of compression state while text is being re-encoded); TileJSON documents, which are small, are rewritten whole, and everything is multiplexed over pooled, health-checked HTTP/2 connections. HTTP/1.1 is used when a server doesn't support HTTP/2. Compressed tiles pass through untouched whenever the browser accepts their encoding (every browser accepts gzip), and text is re-encoded with fast Brotli (or fast gzip for browsers without Brotli). Tiles the browser can't take in their encoding are sent uncompressed.
- 🧩 **Works with Express, Fastify, Next.js, Hono, Koa, NestJS and plain `node:http`.** Fully typed, zero runtime dependencies.
- 📈 **Per-user usage events** for logging and metrics.

## Quick start

**Requirements:**

- Node.js 22.23.5 or later on the server (earlier 22.x releases have HTTP/2 bugs that can crash the process or stall requests). The package is ESM, and `require()` works too.
- Mapbox GL JS 3.26 or later in the browser (tested with 3.36), on any browser GL JS supports. Older versions are refused with a clear error.
- TypeScript 5.0 or later. In a CommonJS project, use `"module": "commonjs"`, `"nodenext"` (TypeScript 5.8+) or `"node20"` (5.9+); `node16` can't load ES modules. For Jest, use its ESM mode (`node --experimental-vm-modules`) with `@jest-environment node` for server tests (its jsdom environment loads the browser build), or Vitest.

### 1. Install

```bash
npm install mapbox-secure
```

### 2. Add the endpoint to your server

```ts
import express from 'express';
import { createMapboxHandler, rules } from 'mapbox-secure';

const app = express();
// …your existing session/auth middleware (express-session, passport, …)

const mapboxHandler = createMapboxHandler({
  accessToken: process.env.MAPBOX_ACCESS_TOKEN!, // server-side only
  authorize: (request) => (request.context as express.Request).user ?? false, // req.user from Passport
  allow: [rules.mapRendering()],
});

app.use('/mapbox', mapboxHandler.middleware);
```

### 3. Point Mapbox GL JS at it

```ts
import mapboxgl from 'mapbox-gl';
import { secureMapbox } from 'mapbox-secure/client';

const secure = secureMapbox(mapboxgl);

const map = new mapboxgl.Map({
  container: 'map',
  style: 'mapbox://styles/mapbox/standard',
  transformRequest: secure.transformRequest,
});
```

That's it. Remove your token from client code and environment variables (`VITE_…`, `NEXT_PUBLIC_…`, `REACT_APP_…`), then **rotate it**: it was public until now.

### Try the example app

```bash
git clone https://github.com/cambeyer/mapbox-secure.git && cd mapbox-secure
npm install
MAPBOX_ACCESS_TOKEN=pk.your-token npm run example
```

Open <http://localhost:3000>, sign in with any name, and switch between cookie mode and per-user token mode. The server log shows every completed, cancelled, denied and billed request ([`examples/express`](examples/express)).

## Cookie mode or per-user token mode

|                    | **Cookie mode** (default)                                                                   | **Per-user token mode**                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Use when           | Your login is a cookie on the same site (most server-rendered apps and cookie-session SPAs) | Your SPA authenticates with bearer tokens, or the map page is on another origin ([see below](#serving-maps-to-another-origin)) |
| Browser holds      | A useless placeholder token                                                                 | A short-lived (default 15 min) token, valid only on your endpoint                                                              |
| `authorize` checks | Your session, e.g. `request.context.user`                                                   | `tokens.verify(request.clientToken)`                                                                                           |
| Extra setup        | None                                                                                        | One endpoint that issues tokens to signed-in users                                                                             |

### Per-user token mode

```ts
import { createClientTokens, createMapboxHandler, rules } from 'mapbox-secure';

const tokens = createClientTokens({ secret: process.env.MAPBOX_SECURE_SIGNING_SECRET! }); // `openssl rand -base64 48`

app.get('/api/mapbox-token', requireLogin, (request, response) => {
  // behind your existing auth
  response.json(tokens.issue({ sub: request.user!.id })); // { token, expiresAt }; Passport: declare global { namespace Express { interface User { id: string } } }
});

app.use(
  '/mapbox',
  createMapboxHandler({
    accessToken: process.env.MAPBOX_ACCESS_TOKEN!,
    authorize: (request) => tokens.verify(request.clientToken), // claims or null
    allow: [rules.mapRendering()],
  }).middleware,
);
```

```ts
const secure = secureMapbox(mapboxgl, {
  getToken: async ({ signal }) => {
    const response = await fetch('/api/mapbox-token', {
      headers: { authorization: `Bearer ${await getAppToken()}` },
      signal, // abandons a request that hangs (after tokenTimeoutMs, 15 seconds by default)
      cache: 'no-store', // return a newly issued token every time, never a cached one
    });
    if (!response.ok) throw new Error(`mapbox token: HTTP ${response.status}`);
    return response.json();
  },
});
await secure.ready; // optional: transformRequest also waits for the first token. Rejects if getToken fails (e.g. signed out)

new mapboxgl.Map({
  container: 'map',
  style: 'mapbox://styles/mapbox/standard',
  transformRequest: secure.transformRequest,
});
```

How the tokens behave:

- **Refresh:** they refresh automatically at 75% of their lifetime (for tokens shorter than two minutes, 30 seconds before expiry but not before half of it, and always at least 7 seconds before expiry, so map requests don't wait for a refresh as long as `getToken` answers within a couple of seconds), and as soon as a tab or device that slept past that point becomes visible again. For tokens with `iat` and `exp` claims, such as those from `createClientTokens`, timing is based on the token's own lifetime, so a wrong clock on the user's device doesn't matter. The client treats a token it hasn't seen as issued when it arrives (or at most `tokenTimeoutMs` after its `getToken` call started, and never more than 15 seconds), and remembers the expiry of the last 256 tokens it has seen for each `baseUrl`, so a token handed back again, even to a new `secureMapbox` after a remount or a device sleep, keeps its real expiry. It can't tell how old a token it sees for the first time is, though, so `getToken` should return a newly issued token every time. For other tokens, `expiresAt` is compared with the device's clock. If the device's clock jumps (it is changed, or the device sleeps), map requests wait for a new token instead of trusting the current one, unless the token endpoint is down. A `getToken` call the device slept through is made again, since its token may have been issued before the sleep.
- **Outages:** if a refresh fails, map requests keep using the current token until it has less than 2 seconds left, then wait for the next token instead of going out with an expired one and leaving holes in the map. The client retries after 2 seconds, doubling up to 10, while a map is waiting or the current token is still valid. A `getToken` call that hasn't finished after `tokenTimeoutMs` (15 seconds by default) is abandoned through its `signal` and counts as a failure. Pass the `signal` on to `fetch`: a call that ignores it keeps a connection open. The client then starts a new call only while fewer than two are recent (younger than four timeouts) and fewer than four are open in all (an attempt made while none can start waits out its own timeout), takes the first usable token any of them returns, and reports a call that fails at once (such as a `401`) right away. A token with `iat` and an expiry must live at least 10 seconds (`exp` minus `iat`); shorter ones count as failures, and so does one handed back again with less than 8 seconds left. A token without one that has less than 10 seconds left by the device's clock, or already looks expired, is used for 30 seconds at a time, because the device's clock may be wrong, unless its `getToken` call took longer than 15 seconds (or `tokenTimeoutMs`, if shorter), in which case it is refused as late. A token with no expiry at all (no `exp` claim and no `expiresAt`) is treated as lasting 10 minutes. Every failure of a background refresh goes to `onTokenError` once (the first attempt rejects `ready` instead). Requests that GL JS sends without an abort signal (such as glyphs, 3D models and images) and calls to `transformRequest` without one wait at most 5 minutes, then go out without a token.
- **Transport:** they travel in a request header, not the URL. GL JS itself only ever holds the placeholder, so its own links (such as "Improve this map") can't leak them. The exceptions are raster-array tiles, where GL JS replaces all request headers, and 3D models on GL JS 3.26–3.31, which drop them; there the token goes in the URL. A custom `.gltf` model that references separate buffer or image files needs GL JS 3.35 or later (or cookie mode), because earlier versions fetch those files without `transformRequest`; `.glb` models, which is what Mapbox serves, are self-contained. GL JS keeps a raster-array tile's first URL for its later band requests, so a weather map that stays open past the token's lifetime gets `401` when the band changes; use cookie mode, or a longer `ttlSeconds`, for long-running raster-array animations.
- **Validation:** they are HMAC-SHA256 signed, checked with constant-time comparison, and allow for clock skew. Pass `secret` an array to rotate keys.
- **Claims:** add extra claims (`tokens.issue({ sub, plan: 'pro' })`) and use them in rules. Keep them small: `issue` refuses tokens longer than 2048 characters. `issue` sets `typ`, `iat`, `exp` and a random `jti` (so no two tokens are alike), replacing any of your own; `verify` returns your other claims with `iat` and `exp`.

### Serving maps to another origin

If the map page and the endpoint are on different origins, for example `app.example.com` and `api.example.com`, a few things change:

- Use per-user token mode, because cookies don't follow cross-origin requests.
- Allow CORS for the two headers the client sends.
- Accept that `Sec-Fetch-Site` value.
- If you need right-to-left labels, mount `mapboxGlAssets()` on the endpoint's origin too ([Right-to-left labels](#right-to-left-labels)).
- Expect a CORS preflight (`OPTIONS`) before each tile: the token header makes every tile request a non-simple one, and each tile URL is new to the browser's preflight cache.

```ts
import cors from 'cors';
import { SKU_HEADER, TOKEN_HEADER } from 'mapbox-secure';

app.use(
  '/mapbox',
  cors({
    origin: 'https://app.example.com',
    methods: ['GET', 'HEAD'],
    allowedHeaders: [TOKEN_HEADER, SKU_HEADER], // 'x-mapbox-secure-token', 'x-mapbox-secure-sku'
  }),
  createMapboxHandler({
    accessToken: process.env.MAPBOX_ACCESS_TOKEN!,
    authorize: (request) => tokens.verify(request.clientToken),
    allow: [rules.mapRendering()],
    allowedFetchSites: ['same-origin', 'same-site'], // use 'cross-site' if the domains differ entirely
  }).middleware,
);

// in the browser
const secure = secureMapbox(mapboxgl, { baseUrl: 'https://api.example.com/mapbox', getToken });
```

## Allowlist rules

Everything not explicitly allowed gets `403`. The one exception is `/map-sessions/v1`, the billing report the browser helper sends once per map, which is forwarded for any signed-in user (a user sending extra reports costs what reloading the page would). Rules are checked in order against the Mapbox API path, for example `/styles/v1/mapbox/standard` or `/v4/mapbox.mapbox-streets-v8/15/9649/12314.vector.pbf`.

| Helper                               | Allows                                                                                                                                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rules.mapRendering()`               | Everything GL JS needs to render **any** style: style documents, sprites, icon sets, fonts, vector/raster/raster-array/3D tiles and models. Nothing else: no geocoding, directions or static images. |
| `rules.styles('owner/id', …)`        | The style document, sprites and icon sets of those styles. `*` is a wildcard (`'acme/*'`).                                                                                                           |
| `rules.tilesets('owner.tileset', …)` | TileJSON and tiles of those tilesets. A composite request (`a,b`) is allowed only if every member is. `'mapbox.*'` = all Mapbox-owned tilesets.                                                      |
| `rules.fonts('owner', …)`            | Glyph ranges for labels. Default `mapbox`.                                                                                                                                                           |
| `rules.models('owner', …)`           | 3D models (trees, landmarks). Default `mapbox`.                                                                                                                                                      |
| `rules.geocoding()`                  | Geocoding v5 `mapbox.places` and v6 forward/reverse. Not `places-permanent`, v6 `permanent=true` (Permanent Geocoding has no free tier) or batch.                                                    |
| `rules.searchBox()`                  | Search Box API.                                                                                                                                                                                      |
| `rules.directions('walking', …)`     | Directions API for the given profiles. Default: `driving`, `driving-traffic`, `walking` and `cycling`.                                                                                               |

### Narrow allowlists for common styles

These are tested against every request real GL JS 3.36 makes for each style:

```ts
// mapbox://styles/mapbox/streets-v12
const streetsAllowlist = [rules.styles('mapbox/streets-v12'), rules.tilesets('mapbox.*'), rules.fonts()];

// mapbox://styles/mapbox/standard (3D buildings, landmarks, trees)
const standardAllowlist = [rules.styles('mapbox/standard'), rules.tilesets('mapbox.*'), rules.fonts(), rules.models()];
```

### Custom rules

```ts
const satellite = rules.tilesets('mapbox.satellite'); // helpers can be reused inside your own rules
const geocoding = rules.geocoding();

const allow: AllowRule<User>[] = [
  '/styles/v1/acme/*', // glob: * = one segment, ** = anything
  /^\/fonts\/v1\/acme\//, // RegExp: must start with ^, and every alternative is matched from the start
  rules.tilesets('acme.*'), // tilesets: use the helper, not a path prefix or glob (see below)
  (request) => request.path === '/styles/v1/acme-pro/winter' && request.principal.plan === 'pro', // function
  {
    name: 'satellite-for-pro', // shown in events
    when: (request) => request.principal.plan === 'pro' && satellite.when(request), // principal = what authorize returned
  },
  {
    name: 'small-geocoding',
    when: (request) => {
      const limit = request.query.get('limit');
      return geocoding.when(request) && (limit === null || (/^\d+$/.test(limit) && Number(limit) <= 5));
    },
  },
];
```

Tile and TileJSON paths can name several tilesets at once, separated by commas (`/v4/acme.roads,mapbox.satellite/…`), and GL JS requests them that way. A path prefix or glob such as `/v4/acme.*/**` would therefore also allow every other tileset your token can read. `rules.tilesets(…)` checks each one.

Put access rules in `authorize` and `allow`, not in path-matching middleware in front of the handler: the handler decodes percent-encoded letters before checking (so `%61cme` is `acme`), and only its own checks see the path exactly as it is forwarded.

A request is allowed if any rule allows it, so a narrower rule can't restrict what a broader one already allows. A function rule or `when` allows a request only if it returns `true` (or a promise of `true`). Read numbers strictly, as Mapbox does: `Number('9e-1')` is `0.9`, but Mapbox reads `limit=9e-1` as `9`. A rule that throws fails closed with `500`. Requests that repeat a query parameter, use a bracketed name such as `limit[]` (which Mapbox reads as `limit`), start a name with `?`, contain `]=` (which Mapbox reads as the end of a name), or number over 200, are refused with `400`, so rules always see exactly the parameters Mapbox gets. Call the helpers: `rules.mapRendering()`, not `rules.mapRendering`. The handler refuses to start if you forget the parentheses.

### Finding out what your map needs

Use report mode: nothing is refused for being off the allowlist (authorization is still enforced), and every request that would have been refused is flagged with `allowlisted: false`, whether it completed, was cancelled or failed:

```ts
createMapboxHandler({
  // …
  allow: [rules.styles('acme/clx1abc')],
  allowlistMode: 'report',
  onEvent: (event) => {
    if ('allowlisted' in event && event.allowlisted === false) console.warn('would deny', event.request?.path);
  },
});
```

Some APIs are refused even if a rule matches: `/tokens`, `/uploads`, `/datasets`, `/tilesets`, `/analytics`, `/scopes`, `/statistics`, `/billing`, `/account(s)`, and account listings such as `/styles/v1/{owner}` and `/fonts/v1/{owner}`.

## Browser client

```ts
import { secureMapbox } from 'mapbox-secure/client';

const secure = secureMapbox(mapboxgl, {
  baseUrl: '/mapbox', // where the endpoint is mounted (path or absolute URL)
  getToken, // optional: per-user token mode
  tokenTimeoutMs, // optional: how long one getToken call may take (default 15000)
  onTokenError, // optional: background refresh failures
  staticAssetsOrigin, // optional: the origin GL JS's WebAssembly decoders load from (default api.mapbox.com)
});
```

Call it once, before creating any map. Pass GL JS's default export (`import mapboxgl from 'mapbox-gl'`, or the `mapboxgl` script-tag global) or its ES module (`import * as mapboxgl from 'mapbox-gl/esm'`). It returns:

| Member             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`          | The resolved endpoint URL, for example `https://app.example.com/mapbox`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `transformRequest` | Pass it as the map's `transformRequest` option. It moves the token and GL JS's per-map `sku` out of URLs into headers, so the browser can cache tiles across page loads and token refreshes (raster-array tiles excepted: GL JS needs both in their URL). It is required: it is also what reports each map session to Mapbox (see [Billing](#billing-and-map-sessions)). It adds the token header only to requests for the endpoint itself, whether the URL is absolute or relative to the page. In token mode, a request waits for a fresh token rather than going out with an expired one. |
| `ready`            | Settles with the first attempt to get a token: resolves when it succeeds (at once in cookie mode), and rejects when it fails or `stop()` comes first. Later tokens don't affect it.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `refreshToken()`   | Fetches a new token now; if a refresh is already under way, fetches another once it settles, so the token reflects changes made since.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `stop()`           | Stops refreshing and forgets the per-user token, e.g. on logout or unmount. It can't be restarted: call `secureMapbox` again. A map keeps the `transformRequest` it was created with, so recreate the map too, or give it the stable wrapper below. Requests still waiting for a token when `stop()` is called are released without one.                                                                                                                                                                                                                                                     |

To keep a map across a new `secureMapbox` instance (after a sign-in, say), send its requests through whichever instance is current, and ask again if the instance changed while a request waited:

```ts
let current = secureMapbox(mapboxgl, options); // replace it, and stop() the old one, to switch users
const transformRequest: typeof current.transformRequest = async (url, type, request) => {
  const instance = current;
  const result = await instance.transformRequest(url, type, request);
  return instance === current || request?.signal?.aborted ? result : transformRequest(url, type, request);
};
const map = new mapboxgl.Map({ container: 'map', style: 'mapbox://styles/mapbox/standard', transformRequest });
```

Call `secureMapbox` in the browser only. During server rendering (Next.js, Remix) there is no page URL, so it throws "must run in the browser". Call it inside `useEffect`, or in a module that only loads on the client.

In cookie mode `ready` resolves at once, and a signed-out user's map requests get `401`. To show a sign-in prompt, listen for it: `map.on('error', (event) => { if ((event.error as { status?: number }).status === 401) showSignIn(); })`. The event fires once for each refused request, so show the prompt only once. GL JS doesn't retry requests that failed, so create the map again after the user signs in.

### Calling Mapbox APIs from the browser

For Mapbox APIs you call yourself, such as geocoding, search or directions, allow them on the server (`rules.geocoding()`, `rules.searchBox()`, `rules.directions(…)`) and send the request through the endpoint with `transformRequest`, which adds the token header in per-user token mode:

```ts
const signal = AbortSignal.timeout(10_000); // don't wait long for a token
const { url, headers = {} } = await secure.transformRequest(
  `${secure.baseUrl}/search/geocode/v6/forward?q=${encodeURIComponent(query)}`,
  'Unknown',
  { signal },
);
const results = await fetch(url, { headers, signal }).then((response) => response.json());
```

Plugins built on `@mapbox/mapbox-sdk`, such as `@mapbox/mapbox-gl-geocoder`, take an `origin` option: `new MapboxGeocoder({ accessToken: PLACEHOLDER_TOKEN, origin: secure.baseUrl, mapboxgl: mapboxgl as unknown as typeof import('mapbox-gl') })`, with `PLACEHOLDER_TOKEN` imported from `mapbox-secure/client`. Use them in cookie mode only. Geocoding v5 puts the query in the path, so queries containing `/` are refused (`400 invalid-path`). In per-user token mode, or if users may type `/`, use the v6 `fetch` pattern above.

Requests reach Mapbox from your server, so `proximity=ip` would bias results toward your server's location. Pass the user's coordinates instead.

For custom sources, use `mapbox://` URLs (`url: 'mapbox://mapbox.satellite'`, or `tiles: ['mapbox://tiles/acme.roads/{z}/{x}/{y}.vector.pbf']`) rather than `${secure.baseUrl}/v4/…` templates. GL JS adds its billing `sku` only to `mapbox://` URLs, and tiles without one are refused (`403 missing-sku`).

For Static Images, point `<img src>` at `${secure.baseUrl}/styles/v1/{owner}/{style}/static/…` and allow it with a custom rule such as `'/styles/v1/mapbox/streets-v12/static/**'`. No helper covers it, and Mapbox bills it per request. In per-user token mode an `<img>` can't send the token header, so fetch the image with the headers from `secure.transformRequest(url)` and show it with `URL.createObjectURL(await response.blob())`.

To combine with your own `transformRequest`:

```ts
transformRequest: async (url, resourceType, options) => {
  const request = await secure.transformRequest(url, resourceType, options); // options carries GL JS's abort signal, when it gives one
  return url.startsWith('https://tiles.example.com/') ? { ...request, headers: { ...request.headers, 'x-api-key': key } } : request;
},
```

### React

```tsx
import mapboxgl from 'mapbox-gl';
import { secureMapbox } from 'mapbox-secure/client';
import { useEffect, useRef } from 'react';

export function MapView() {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const secure = secureMapbox(mapboxgl);
    const map = new mapboxgl.Map({
      container: container.current!,
      style: 'mapbox://styles/mapbox/standard',
      transformRequest: secure.transformRequest,
    });
    return () => {
      map.remove();
      secure.stop();
    };
  }, []);
  return <div ref={container} style={{ height: 480 }} />;
}
```

### react-map-gl

```tsx
import mapboxgl from 'mapbox-gl';
import Map from 'react-map-gl/mapbox';
import { secureMapbox } from 'mapbox-secure/client';

const secure = secureMapbox(mapboxgl); // in a browser-only module

<Map
  mapLib={mapboxgl}
  transformRequest={secure.transformRequest}
  mapStyle="mapbox://styles/mapbox/standard"
  initialViewState={{ longitude: -73.98, latitude: 40.75, zoom: 14 }}
/>;
```

These rules come from react-map-gl 8.1's source:

- Don't pass `mapboxAccessToken` or `baseApiUrl`.
- Make sure no `MapboxAccessToken` or `REACT_APP_MAPBOX_ACCESS_TOKEN` environment variable is bundled, and that the page URL has no `access_token=` parameter.

react-map-gl turns a token in any of those into a per-map token, which means a real token is in your bundle or URL, where anyone can read it; a `baseApiUrl` prop overrides the endpoint `secureMapbox` set. It reads `transformRequest` once, when the map mounts.

## Framework recipes

`createMapboxHandler()` returns three equivalent handlers:

| Handler                                                        | For                                                                         |
| -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `middleware(request, response, next?)`                         | Express, Connect (and Vite's dev server), plain `node:http` or `node:http2` |
| `handleNode(request, response, { context, ip, uncompressed })` | Frameworks that expose raw Node objects (Fastify, Koa, NestJS)              |
| `handleRequest(request, { context, ip, uncompressed })`        | Web-standard `Request` → `Response` (Next.js route handlers, Hono)          |

`context` becomes `request.context` in your hooks. It defaults to the Node request or web `Request`. In the recipes below, `mapbox` is your `createMapboxHandler({ … })` result, and `request.context` is that framework's request (for example Hono's `Context` or Koa's `ctx`). Pass `uncompressed: true` as well where the host strips `Content-Encoding` from responses, as Next.js route handlers do.

- **Mount path.** The handler answers only under `basePath` (default `/mapbox`), and the client's `baseUrl` must point at the same path. Mounting with Express's or Connect's `app.use('/mapbox', …)` (or Fastify's `@fastify/middie`) works as is. Under middie, `request.context` is Node's raw request, not Fastify's, so read the signed-in user from there (or use the Fastify recipe). Headers that Fastify plugins set with `reply.header()`, such as `@fastify/cors`, never reach the handler's responses under middie; put the `cors` package in front instead (`fastify.use('/mapbox', cors({ … }), mapbox.middleware)`), or use the Fastify recipe, which copies them. Anywhere else, set both, for example `basePath: '/api/mapbox'` and `baseUrl: '/api/mapbox'`; under `koa-mount`, which hides its prefix, set `basePath: '/'`. `basePath` is the full path your server receives, even when a parent mount such as `app.use('/api', router)` strips part of it. Behind a reverse proxy that strips a prefix (the public `/api/mapbox/…` arrives as `/mapbox/…`), keep `basePath: '/mapbox'` and set the client's `baseUrl` to the public `'/api/mapbox'`. Behind nginx, set `proxy_http_version 1.1;`: over nginx's default HTTP/1.0, a response without a length can only end by closing the connection, so one that Mapbox cuts off looks complete to nginx, and the browser may cache it. Also set `proxy_buffering off;` for the endpoint: otherwise nginx reads whole responses from the handler, so a browser that stops reading is never noticed. Under Connect or Vite, middleware that rewrites `req.url` before the handler must update `req.originalUrl` too. On a mismatch, `middleware` passes the request on to your other routes (in Express, usually ending in its own `Cannot GET` 404); the other handlers answer with a 404 that names the expected path.
- **Keep `authorize` cheap.** It runs on every tile, so use a session lookup you already have. With express-session, avoid `rolling`/`resave` writes on every request.

<details open>
<summary><strong>Express</strong> (with express-session / Passport)</summary>

```ts
app.use(
  '/mapbox',
  createMapboxHandler({
    accessToken: process.env.MAPBOX_ACCESS_TOKEN!,
    authorize: (request) => (request.context as express.Request).user ?? false, // Passport
    // authorize: (request) => (request.context as express.Request).session.user ?? false, // express-session; needs declare module 'express-session' { interface SessionData { user?: User } }
    allow: [rules.mapRendering()],
  }).middleware,
);
```

`app.use(mapbox.middleware)` at the root also works, and passes other routes through. If you mount it anywhere other than `/mapbox`, set `basePath` (and the client's `baseUrl`) to match.

</details>

<details>
<summary><strong>Fastify</strong></summary>

```ts
const mapbox = createMapboxHandler({
  accessToken: process.env.MAPBOX_ACCESS_TOKEN!,
  authorize: (request) => (request.context as FastifyRequest).user ?? false, // user from your auth plugin, e.g. @fastify/passport
  allow: [rules.mapRendering()],
});

fastify.route({
  method: ['GET', 'HEAD'],
  url: '/mapbox/*',
  handler: (request, reply) => {
    // reply.hijack() skips headers set with reply.header(), e.g. by @fastify/cors, so copy them first
    Object.entries(reply.getHeaders()).forEach(([name, value]) => {
      if (value !== undefined) reply.raw.setHeader(name, value);
    });
    reply.hijack();
    return mapbox.handleNode(request.raw, reply.raw, { context: request, ip: request.ip });
  },
});
```

</details>

<details>
<summary><strong>Next.js</strong> (App Router)</summary>

```ts
// app/mapbox/[...path]/route.ts
import { createMapboxHandler, type MapboxHandler, rules } from 'mapbox-secure';
import { auth } from '@/auth'; // your auth, e.g. Auth.js

export const runtime = 'nodejs';

let mapbox: MapboxHandler | undefined; // created on the first request, so `next build` doesn't need the token

const handle = (request: Request) => {
  mapbox ??= createMapboxHandler({
    accessToken: process.env.MAPBOX_ACCESS_TOKEN!, // not NEXT_PUBLIC_
    authorize: async () => (await auth())?.user ?? false,
    allow: [rules.mapRendering()],
  });
  return mapbox.handleRequest(request, { uncompressed: true }); // Next.js drops Content-Encoding from route handlers
};

export const GET = handle;
export const HEAD = handle;
```

With `cacheComponents` (Next.js 16), leave out `export const runtime`; route handlers already run on Node.js.

Route handlers don't expose the client's address, so events carry no `ip` unless you pass one from `x-forwarded-for`. Take the entry your own proxy added: the last one behind proxies that append to the header (nginx, AWS load balancers), as in `ip: request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()`, or the first one where the proxy replaces it (Vercel). Any other entry can be forged by the client.

If `next.config` sets `basePath` (say `'/app'`), Next.js removes it before your route handler runs: keep the handler's `basePath` at `'/mapbox'` and set the client's `baseUrl` to `'/app/mapbox'`. A `rewrites()` rule works the other way round: the handler sees the URL from before the rewrite, so set its `basePath` to that public path. With `trailingSlash: true`, Next.js answers requests that lack a trailing slash (styles, map sessions) with a `308` redirect first; they still work, at the cost of one extra round trip.

Next.js 16 compresses JSON responses itself, but not vector tiles, so tiles are sent uncompressed (roughly twice the size). Next.js 15 compresses neither; turn on compression in your CDN or load balancer.

Keep the endpoint out of app-wide `headers()` rules in `next.config` (for example `source: '/((?!mapbox/).*)'`): Next.js applies them after the handler returns, so they would replace its `Cache-Control: private` and `Content-Security-Policy`.

Mapbox GL JS needs `window`, so create the map in a client component (`'use client'`, inside `useEffect`).

</details>

<details>
<summary><strong>Hono</strong> (on Node)</summary>

```ts
import { getConnInfo } from '@hono/node-server/conninfo';

app.on(['GET', 'HEAD'], '/mapbox/*', (context) =>
  mapbox.handleRequest(context.req.raw, { context, ip: getConnInfo(context).remote.address }),
);
```

Register app-wide header middleware such as `secureHeaders()` for your other routes only: it replaces the handler's `Content-Security-Policy`. Keep `etag()` off the endpoint too: it buffers whole responses, so a browser that cancels no longer cancels the request to Mapbox.

</details>

<details>
<summary><strong>Koa</strong></summary>

```ts
app.use(async (context, next) => {
  if (!context.path.startsWith('/mapbox/')) return next();
  context.respond = false;
  await mapbox.handleNode(context.req, context.res, { context, ip: context.ip });
});
```

Koa itself logs `EPIPE` and `ECONNRESET` for any streamed response a browser cancels, and the handler already reports those as `cancelled`. To keep them out of your logs:

```ts
app.on('error', (error) => {
  if (!['EPIPE', 'ECONNRESET'].includes(error.code)) console.error(error);
});
```

</details>

<details>
<summary><strong>NestJS</strong></summary>

A controller runs after your Nest middleware and guards, so `authorize` sees the signed-in user:

```ts
import { Controller, Get, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

@Controller('mapbox')
@UseGuards(AuthenticatedGuard) // your guard; throw UnauthorizedException in it, so signed-out users get 401, not 403
export class MapboxController {
  @Get('*path') // NestJS 11+; on NestJS 10, @Get('*'). GET also answers HEAD
  serve(@Req() request: Request, @Res() response: Response) {
    return mapbox.handleNode(request, response);
  }
}
```

With a global prefix (`app.setGlobalPrefix('api')`), set `basePath: '/api/mapbox'` and the client's `baseUrl` to match. With the Fastify adapter, use `@Get('*')`, copy the headers Fastify plugins set (such as `app.enableCors()` on NestJS 10) with `Object.entries(response.getHeaders()).forEach(([name, value]) => { if (value !== undefined) response.raw.setHeader(name, value); })`, and call `mapbox.handleNode(request.raw, response.raw, { context: request, ip: request.ip })`: Passport and other guards put the user on Fastify's request, not the raw one, and `request.ip` follows Fastify's `trustProxy`.

</details>

<details>
<summary><strong>Plain node:http</strong></summary>

```ts
http.createServer(mapbox.middleware).listen(3000); // serves /mapbox/*, 404 elsewhere
```

</details>

### Right-to-left labels

GL JS loads the PMTiles plugin (for `.pmtiles` sources) and, from 3.33, its RTL text shaper from `/mapbox-gl-js/…` at the root of the endpoint's origin (the origin of `baseUrl`). If your maps show Arabic or Hebrew labels or use PMTiles, add the bundled redirect. GL JS 3.26–3.32 load no shaper by themselves: call `mapboxgl.setRTLTextPlugin()` with the plugin's path under `/mapbox-gl-js/plugins/…` on your origin (react-map-gl: its `RTLTextPlugin` prop, which otherwise points at api.mapbox.com), and allow `https://api.mapbox.com` in `script-src`, where the redirect lands.

```ts
import { mapboxGlAssets } from 'mapbox-secure';
app.use('/mapbox-gl-js', mapboxGlAssets().middleware); // 302 → https://api.mapbox.com/mapbox-gl-js/…, no token involved
```

Elsewhere, serve it like the main handler (for example, a Next.js `app/mapbox-gl-js/[...path]/route.ts` with `const assets = mapboxGlAssets(); export const GET = (request: Request) => assets.handleRequest(request);`). Under a Next.js `basePath`, that route sits under the base path while GL JS asks the origin's root, so also add a `redirects()` entry `{ source: '/mapbox-gl-js/:path*', destination: 'https://api.mapbox.com/mapbox-gl-js/:path*', basePath: false, permanent: false }`; behind a reverse proxy that strips a prefix, route the origin's `/mapbox-gl-js/` to your app. If the map page is on another origin, mount it on the endpoint's origin, behind CORS for the map page's origin: `app.use('/mapbox-gl-js', cors({ origin: 'https://app.example.com' }), mapboxGlAssets().middleware)`. The client already loads GL JS's other public decoders from Mapbox's CDN.

## Cancellation

GL JS cancels requests all the time. Pan or zoom, and every tile that is no longer on screen is aborted. mapbox-secure stops work for a cancelled request immediately, whatever stage it has reached:

| The browser cancels while…            | What happens                                                                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize` or your rules are running | Mapbox is never contacted. `request.signal` aborts, so your own slow work (database lookups, `fetch`) can stop too: pass it along.            |
| Waiting for Mapbox to respond         | The upstream request is aborted. Over HTTP/2 that is a single `RST_STREAM`, and the connection stays open for the next tile.                  |
| The response is streaming             | Every stage (decoder, scrubber, encoder) is torn down and the request to Mapbox is reset immediately, however little of the response is left. |

Each cancellation emits a `cancelled` event that records the stage (`authorizing`, `awaiting-upstream` before Mapbox's response headers arrive, or `streaming` after) and the bytes already sent. A browser that takes nothing for four times `timeoutMs` (one minute by default) is treated the same way: the request to Mapbox is cancelled and reported as `cancelled` at the `streaming` stage. Data that still fits in the operating system's socket buffer or the browser's HTTP/2 window counts as taken, so the clock starts once those are full, even if Mapbox is still sending. The longer allowance keeps browsers on slow links, which receive data in bursts as their buffers drain, from being cut off; a browser reading slower than about 8 KB/s can still pause that long between bursts and be cut off. Cancellations are never reported as errors, so your error metrics stay clean.

`handleRequest` learns that the browser left from the `Request`'s `signal`, or from the returned body being cancelled. If something in front of it answers instead (a timeout middleware, for example) and its body is never read, the request to Mapbox is treated like a browser that stopped reading: it is cancelled after four times `timeoutMs` and reported as `cancelled`, or as an `error` after `timeoutMs` if Mapbox hadn't answered yet.

When Mapbox cuts a response off partway, the body fails with `Mapbox ended the response early`, so the browser sees the cut instead of a short body. Frameworks that log stream errors, such as Hono, Koa and Next.js, print it, besides the `error` event.

Upstream traffic uses pooled HTTP/2 connections, which avoid a fresh TLS handshake after every cancelled tile:

- **Pooling:** a new connection opens only when the existing ones reach the server's concurrent-stream limit (at most 128 per connection). New connections assume the limit the server last announced, so a burst is spread over enough connections at once. Idle connections close after 60 seconds. A connection stops taking new requests once its cancellations plus the requests running on it reach 200, and is retired gracefully at 200 cancellations, before servers' rapid-reset protection would drop it, so the requests still running on it finish normally. A retired connection, or one the server sent GOAWAY on, is closed as soon as its last request ends, even if the server never closes its side. A connection still opening when its last request ends is closed if no new request takes it over within a second (or the health-check interval, if shorter).
- **Flow control:** each stream gets a 1 MB window and each connection 32 MB. HTTP/2's 64 KB defaults make large 3D tiles load many times slower. A slow browser holds at most about 3 MB of its response in memory (its 1 MB window plus up to 2 MB of buffering), plus a few MB of compression state while text is being re-encoded, and never holds up other requests on the connection.
- **Health checks:** the health-check interval is a quarter of `timeoutMs`, at most 5 seconds (3.75 seconds by default). A connection is pinged, at most once per interval, while a request on it waits for Mapbox to answer, while a response is streaming but nothing has arrived for an interval (unless the browser has stopped reading), and when a request gives up before Mapbox answers. A connection that Mapbox is closing (after GOAWAY) can't be pinged, so a request still waiting on it is only given up after `timeoutMs`; it is not retried, because Mapbox may still be answering it. A connection that doesn't answer within the same interval after the ping is sent, and receives nothing else meanwhile, is dropped: requests still waiting on it are retried on another connection, responses cut off by it fail, and responses that had already fully arrived finish streaming to their browsers first. So keep `timeoutMs` at least five times your round-trip time to Mapbox. Over HTTP/1.1 (`http2: false`, an `agent`, or the fallback), Node stops reading a connection while the browser isn't keeping up, so a connection that drops then is only noticed after `timeoutMs`.
- **Fallback:** if HTTP/2 isn't available or a connection fails, requests fall back to HTTP/1.1 automatically, and failed streams are retried on another connection. Set `http2: false` to always use HTTP/1.1.
- **A Node bug:** when Mapbox ends a connection with an error (a GOAWAY with an error code, or a protocol error) while a write on it is still in flight, Node's HTTP/2 client stops reading that TLS socket and never notices it close, so its file descriptor stays open until the process exits. Node's own client does the same without mapbox-secure, and the only workaround uses Node internals, so the library leaves it to a Node fix. Mapbox rarely ends connections this way; restarts clear any that build up. For the same reason, a connection the library drops while a lot of request data is still queued to a Mapbox that has stopped reading can keep the process alive until those writes finish or TCP gives up; a shutdown handler that needs a prompt exit should call `process.exit()` after `server.close()`.

<details>
<summary>Fallback details</summary>

If Mapbox's server doesn't offer HTTP/2, that origin uses HTTP/1.1 for five minutes, over keep-alive connections; there, cancelling closes the socket. If an HTTP/2 handshake doesn't finish within one health-check interval after the connection opens, or the server's first SETTINGS frame allows no concurrent streams, the origin uses HTTP/1.1 for a minute. (If the server later lowers the limit to zero, that connection is closed gracefully; requests it had already queued wait for their answer or `timeoutMs`.) Neither switch happens while another HTTP/2 connection to that origin is working. A connection that can't be established at all within `timeoutMs` is dropped, and the next request tries a fresh one. If Mapbox can't be reached at all (the name doesn't resolve, or the connection is refused), the request fails at once with that error. If a new HTTP/2 connection fails for any other reason, only the affected requests fall back to HTTP/1.1. A request whose stream fails on a working connection before Mapbox answers is retried once over HTTP/2 on another connection (straight over HTTP/1.1 if the origin has switched meanwhile) and, if that also fails, once over HTTP/1.1. Streams the server refuses (`REFUSED_STREAM`, which means it never processed them) are retried on other connections up to three more times first.

</details>

The real-browser tests pan GL JS rapidly while tiles are in flight, and check that every tile cancelled before Mapbox answered was aborted upstream. Against the live Mapbox API, a rapid pan across seven cities cancelled 70 tiles with zero errors.

## Billing and map sessions

Mapbox bills GL JS by **map load**. A map load covers unlimited tiles for up to 12 hours, and GL JS ties tile requests to it with a per-map `sku` parameter. Normally GL JS also calls `/map-sessions/v1` to register the session. **GL JS skips that call whenever `baseApiUrl` is not `api.mapbox.com`**, which is the case when it points at your server.

mapbox-secure restores that call, without keeping any state on the server:

- **Session reporting:** the browser helper calls `/map-sessions/v1` on your endpoint once for each new `sku`: once per map, and again every 12 hours for a map left open longer, when GL JS starts a new session. If a report fails, for example with `401` while the user is signed out, it is retried with the map's next requests, at most every 2 seconds, until Mapbox accepts it. A map that moves to a new `secureMapbox` instance with the same `baseUrl` (after logout and login, say) isn't reported again. GL JS adds the `sku` only to Mapbox tile requests, so a map that loads no Mapbox tiles (only your own GeoJSON, for example) isn't reported at all. Your server forwards it with your real token. Mapbox accepts these reports with HTTP 200 (verified against the live API).
- **Timing:** the report goes out with the map's first tile request. GL JS itself reports a little later, once the map has finished its first full render, so a map removed within a fraction of a second of loading tiles is counted here but not by GL JS.
- **Counting:** each report appears as a `completed` event with `rule: 'map-sessions'`, so you can count map loads per user.
- **`requireSku`** (default on): refuses tile requests that lack a `sku`, because those would be billed per request.

Watch your [Statistics page](https://console.mapbox.com/account/statistics/) after you deploy to confirm map loads look as expected. If you don't use `secureMapbox`, make the same `/map-sessions/v1?sku=…` call yourself once per map.

> **Mapbox terms.** The Product Terms only allow map content to be cached on the end user's device. mapbox-secure never caches. It marks every response it forwards with content `Cache-Control: private` (keeping Mapbox's `max-age`, or its `Expires` as a `max-age`, or for a successful response with only `Last-Modified` the browser's usual 10% heuristic as a `max-age`, and passing on `Age`, with at most 30 days of freshness left; an `Expires` or `Last-Modified` that isn't a valid HTTP date counts as already expired; `stale-while-revalidate` and `stale-if-error` are kept but capped at 30 days too). Error responses (status 400 and up) are sent `private, no-cache` (or `private, no-store` when Mapbox says `no-store`), so fixing your token's scopes takes effect at once instead of after Mapbox's error `max-age` (a `416` the endpoint makes itself for a range past the end is `no-store`). Check your own agreement with Mapbox for how you serve its content.

## Security model

| Threat                                                      | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token copied from page source or DevTools                   | The browser only ever has a placeholder, or a short-lived token that only your server accepts. Rotate the token you used before adopting this.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Anonymous use of your quota                                 | `authorize` is required, and anything falsy gets `401` before Mapbox is contacted. If it throws, the request fails closed with `500`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Using your token for other APIs                             | Default-deny allowlist. Account APIs (`/tokens`, `/uploads`, `/datasets`, `/tilesets`, `/analytics`, `/scopes`, `/statistics`, `/billing`, `/account(s)`, account listings) are blocked even under a catch-all rule. Only `GET`/`HEAD` are forwarded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Mapbox echoing your token                                   | Text responses are redacted as they stream, in every compression format Mapbox uses and across chunk boundaries. Every long segment of the token is replaced with the same number of bytes, so `.`, `%2E` or `\u002e` separators make no difference. Compressed binary tiles pass through untouched while a decoded copy is scanned; if the token appears, or the decoded body ends in the start of it, the response is aborted before any of it is released. Allowlisted response headers, partial (`Range`) responses and the errors in `onEvent` are scrubbed too. This guards against Mapbox echoing the token, not against a malicious upstream, which receives your token anyway.                                                                                                                                                                               |
| Your users' credentials reaching Mapbox                     | Only an exact allowlist of request headers is forwarded: `accept`, `accept-language`, `if-none-match`, `if-modified-since` and `user-agent`, plus `range`/`if-range` for raster-array tiles, `accept-encoding`, and `referer` if you configure one. Cookies, `Authorization`, `Proxy-Authorization`, CSRF headers, `Origin`, `Referer` and `X-Forwarded-*` are dropped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A CDN serving authenticated content to anyone               | Forwarded responses with content are always `Cache-Control: private` (a `304` from Mapbox without `Cache-Control`, or with one that gives no freshness, is passed on without it, so the browser keeps what it stored). `Set-Cookie`, CORS and CDN headers from Mapbox are dropped. Every forwarded response also carries `Content-Security-Policy: sandbox; default-src 'none'` and `nosniff`, a JSONP `callback` parameter is never forwarded, and a Mapbox response typed as JavaScript is refused with `502`, so nothing from Mapbox can run script on your origin, even if opened as a page or loaded with `<script src>`.                                                                                                                                                                                                                                        |
| Path tricks (`..`, `%2e%2e`, `%2f`, `\`, `//`, `/%74okens`) | Percent-encoded letters and digits are decoded first, so `/%74okens` is `/tokens`. Anything ambiguous, including a repeated query parameter, is refused with `400`. The path and query that are checked are what is forwarded, except that Node's URL parser percent-encodes a few characters such as `"` and `{`, which doesn't change what they mean. (Express 4 itself collapses a `//` straight after the mount path, so there the request is served as the single-slash path.)                                                                                                                                                                                                                                                                                                                                                                                   |
| Other sites making your users' browsers load maps           | Requests whose `Sec-Fetch-Site` isn't `same-origin` (or `none`) are refused by default, including sibling subdomains. See `allowedFetchSites`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Signed-in users running up your bill                        | Every request needs `authorize`, tiles need GL JS's `sku`, and every request is attributable to a user through `onEvent`. Add your framework's rate limiter in front if you need hard caps (see [Scaling and rate limiting](#scaling-and-rate-limiting)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Upstream misbehaviour                                       | Redirects, unknown encodings, unexpected partial responses and statuses outside 200–599 are refused (`502`). A body cut short ends with an error instead of looking complete whenever that can be detected: from its `Content-Length`, its compression, an HTTP/2 stream reset with an error code, or the connection failing. The browser sees that error over HTTP/1.1 and HTTP/2; over HTTP/1.0, such as nginx's default `proxy_pass`, a body without a length can't be ended with an error, so set `proxy_http_version 1.1;`. Errors before the first byte become a clean `502` or `504`. Compressed bodies that fail to decode end with an error, as do compressed responses that produce no output for over 1 MB. Timeouts give `504`, silent connections are detected with a ping and replaced, and if the browser disconnects the upstream request is aborted. |
| Monitoring tools recording your token                       | Mapbox only accepts the token in the URL, so Node's diagnostics channels, which HTTP instrumentation such as OpenTelemetry's reads, see it in the request to Mapbox. Configure your monitoring to redact the `access_token` query parameter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Crashes                                                     | Throwing or rejecting `authorize` or rule functions become `500` responses and `error` events; errors from `onEvent` are ignored. Malformed requests get `400`, and a corrupt upstream body ends only that response (though an HTTP/2 framing violation makes Node close the whole connection, failing the other responses on it as errors, never as complete). None of them take the process down.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Not in scope: a signed-in user can still use your map within the limits you set; that's your product working as intended. Responses may be cached in the user's own browser (Mapbox's freshness, at most 30 days from when it arrives, plus Mapbox's short `stale-while-revalidate` and `stale-if-error` windows), so map data a user already loaded stays viewable on that device after sign-out. Per-user tokens are bearer tokens until they expire, so keep the TTL short. Query parameters other than `access_token` and `sku` are forwarded unchanged (Mapbox APIs need them), so don't put your app's own credentials in map URLs.

## Logging and per-user usage

`onEvent` receives one event per request: `completed`, `cancelled`, `denied` or `error`. It may be async; errors it throws or rejects with are ignored, so a failing logger can't break map requests. `event.request.headers`, `clientToken` and `context` carry cookies and bearer tokens, so log the fields you need rather than the whole request.

```ts
createMapboxHandler({
  // …
  onEvent: (event) => {
    switch (event.type) {
      case 'completed': // { request, rule, allowlisted, status, bytes, durationMs }
        metrics.increment('mapbox.requests', { user: event.request.principal.id, status: event.status });
        metrics.histogram('mapbox.bytes', event.bytes, { user: event.request.principal.id });
        break;
      case 'denied': // { request, reason, status }
        logger.warn({ reason: event.reason, path: event.request.path }, 'mapbox request denied');
        break;
      case 'error': // { request, error, status, rule?, allowlisted? }: status is Mapbox's (e.g. 200) if streaming had begun
        logger.error({ err: event.error, path: event.request?.path }, 'mapbox-secure error');
        break;
      case 'cancelled': // { request, stage, bytes, durationMs, rule?, allowlisted? }: the browser gave up on this request, or stopped reading
        metrics.increment('mapbox.cancelled', { stage: event.stage });
        break;
    }
  },
});
```

Deny reasons: `method-not-allowed`, `cross-site`, `invalid-path`, `blocked-path`, `unauthenticated`, `not-allowlisted`, `missing-sku`.

`cancelled` and `error` events carry `rule` and `allowlisted` once the allowlist has been checked. A `cancelled` event's `bytes` counts what was written to the response; some of it may still have been in transit when the browser went away. An `error` event carries a clean copy of what was thrown, never the original. For an error, that's an instance of the nearest built-in error class (`TypeError`, `DOMException`, mapbox-secure's own errors, …), with `name`, `message`, `stack`, `code` and other plain fields, plus `cause` and `errors`, all with your token replaced by `x`s. Binary data, class instances and fields whose names contain the token are left out. A thrown string or plain object is copied the same way.

When a compressed tile passing through untouched is aborted because it looked unsafe, the `error` event's `error` is a `TokenInBodyError`, `TrailingDataError`, `UnproductiveBodyError` or `OversizedBodyError` (data that decompresses to over 16 MB and more than 100 times its compressed size, or to over 64 MB, which no map content does; this one also applies to text and decoded responses), all exported, so you can alert on them with `instanceof`. Compressed text and decoded responses that produce no output for over 1 MB also end with `UnproductiveBodyError`. Text and decoded responses are scrubbed as they stream instead: bytes after the end of their compressed data are dropped, and corrupt data ends the response with zlib's own error. Bytes after a gzip body are read as the start of another gzip member, so they usually fail with zlib's "incorrect header check" rather than `TrailingDataError`; alert on every `error` event, not only these classes.

## Scaling and rate limiting

mapbox-secure keeps no state between requests: there are no counters, sessions or caches to share. Run as many instances as you like behind a load balancer. In per-user token mode, every instance needs the same `secret`: read it from an environment variable, and never generate it at startup.

Rate limiting isn't built in, because doing it properly across instances needs shared storage, and that is your infrastructure's call. If you need it, put your framework's rate limiter in front of the handler, keyed by user, for example [express-rate-limit](https://github.com/express-rate-limit/express-rate-limit) with a shared store. Size it generously: GL JS can request dozens of tiles a second while a user pans.

```ts
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

app.use(
  '/mapbox',
  rateLimit({
    windowMs: 60_000,
    limit: 3000,
    keyGenerator: (request) => request.user?.id ?? ipKeyGenerator(request.ip ?? ''), // req.user from Passport (augment Express.User with id)
  }),
  mapbox.middleware,
);
```

In per-user token mode, key on the token's user instead: `tokens.verify(request.get(TOKEN_HEADER) ?? String(request.query.access_token ?? ''))?.sub ?? ipKeyGenerator(request.ip ?? '')` (raster-array tiles carry the token in the URL).

## Configuration reference

Every factory checks its options when it is called: an unknown option name (such as a misspelt `basepath`) throws, and `null` means the same as leaving an option out, in options and in rule objects (for JavaScript callers; the TypeScript types use `undefined`).

### `createMapboxHandler(options)`

| Option              | Default                                       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessToken`       | **required**                                  | Your real Mapbox token. Use a dedicated `pk.` token with only the scopes your map needs.                                                                                                                                                                                                                                                                                                                                                       |
| `authorize`         | **required**                                  | `(request) => principal \| false`. A truthy return allows the request and becomes `request.principal`. Falsy answers `401`. May be async.                                                                                                                                                                                                                                                                                                      |
| `allow`             | **required**                                  | Array of [rules](#allowlist-rules).                                                                                                                                                                                                                                                                                                                                                                                                            |
| `basePath`          | `'/mapbox'` (exported as `DEFAULT_BASE_PATH`) | Where the handler is mounted: the full path your server receives, written literally (no `*` or `:param` route patterns). Matches the client's `baseUrl`, except where something in front strips a prefix (a Next.js `basePath`, or a reverse proxy); see Mount path.                                                                                                                                                                           |
| `allowlistMode`     | `'enforce'`                                   | `'report'` forwards non-allowlisted requests and flags them in events.                                                                                                                                                                                                                                                                                                                                                                         |
| `requireSku`        | `true`                                        | Refuse tile requests without GL JS's `sku`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `allowedFetchSites` | `['same-origin', 'none']`                     | `Sec-Fetch-Site` values to accept. Add `'same-site'` or `'cross-site'` when serving [another origin](#serving-maps-to-another-origin). Requests without the header (non-browser clients) are judged by `authorize` alone.                                                                                                                                                                                                                      |
| `upstream`          | `'https://api.mapbox.com'`                    | Mapbox API origin (e.g. `https://api.mapbox.cn`).                                                                                                                                                                                                                                                                                                                                                                                              |
| `referer`           | none                                          | `Referer` to send upstream, if your token has URL restrictions.                                                                                                                                                                                                                                                                                                                                                                                |
| `http2`             | `true` for https                              | Talk to Mapbox over pooled HTTP/2 connections (falls back to HTTP/1.1 automatically).                                                                                                                                                                                                                                                                                                                                                          |
| `timeoutMs`         | `15000`                                       | Abort if nothing moves (no response headers, or no data in either direction, where compressed data counts once it decodes to something) for this long; a browser that is behind gets four times as long. Before a response, this gives `504`. Also bounds connecting to Mapbox, and sets the HTTP/2 health-check interval and handshake deadline (a quarter of it, at most 5 s). Must be 1–2147483647; the handler refuses to start otherwise. |
| `agent`             | none                                          | Agent for upstream requests, e.g. for an outbound network gateway (implies `http2: false`). Use an `https.Agent`, or a tunnelling agent such as `HttpsProxyAgent`, for the default `https` upstream; a request that would be sent without TLS is refused.                                                                                                                                                                                      |
| `onEvent`           | none                                          | See [Logging](#logging-and-per-user-usage). May be async; errors are ignored.                                                                                                                                                                                                                                                                                                                                                                  |

### Request object (`authorize`, rules, events)

| Field         | Description                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `method`      | `GET` or `HEAD` (other methods are refused with `405` before `authorize`; their `denied` event shows the real method).         |
| `path`        | Mapbox API path, percent-encoded as forwarded, e.g. `/styles/v1/mapbox/standard`.                                              |
| `query`       | `URLSearchParams` from the browser, without `access_token` and `sku`. Read-only: changing it doesn't change what is forwarded. |
| `headers`     | Incoming request `Headers`. Read-only.                                                                                         |
| `clientToken` | The per-user token the browser sent (`undefined` in cookie mode).                                                              |
| `sku`         | GL JS's billing session id, if present.                                                                                        |
| `ip`          | The `ip` you passed, else Express `req.ip`, else the socket address. `handleRequest` has none unless you pass `ip`.            |
| `context`     | Your framework's request (Express `req`, Fastify `request`, web `Request`, …).                                                 |
| `signal`      | `AbortSignal` that fires if the browser cancels. Pass it to slow work in `authorize` or rules.                                 |
| `principal`   | What `authorize` returned (rules and events only).                                                                             |

### `createClientTokens(options)`

| Option             | Default      | Description                                                                                                                                                                                                                                                              |
| ------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `secret`           | **required** | 32+ characters, or an array for rotation (the first signs, all verify). Must not be a Mapbox token.                                                                                                                                                                      |
| `ttlSeconds`       | `900`        | Token lifetime in seconds, at least 10.                                                                                                                                                                                                                                  |
| `clockSkewSeconds` | `30`         | Tolerance when checking `iat`/`exp`. Keep it at least `15` plus how far your servers' clocks drift apart: the client treats a token as issued when it arrives, up to 15 seconds after its `getToken` call started, and relies on this tolerance to cover the difference. |

Returns `{ issue(claims, { ttlSeconds? }), verify(token) }`. `issue` returns `{ token, expiresAt }`, with `expiresAt` in epoch ms. `verify` returns the claims or `null` and never throws.

### `secureMapbox(mapboxgl, options)` (from `mapbox-secure/client`)

| Option               | Default                    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`            | `'/mapbox'`                | Where the handler is mounted: a path on this origin, or an absolute URL (required outside the browser).                                                                                                                                                                                                                                                                                                                                                                                |
| `getToken`           | none                       | `({ signal }) => Promise<string \| { token, expiresAt? }>`. Enables per-user token mode. `expiresAt` (epoch milliseconds, a date string with a time zone, such as `Z` or an offset, or a `Date`) defaults to the token's `exp`; with an `iat` claim, only the lifetime `expiresAt − iat` is used, counted from when the token arrives; a token with neither is refreshed as if it lived 10 minutes. Return a newly issued token each time, not a cached one. Pass `signal` to `fetch`. |
| `tokenTimeoutMs`     | `15000`                    | How long one `getToken` call may take before it is abandoned (its `signal` aborts) and retried.                                                                                                                                                                                                                                                                                                                                                                                        |
| `onTokenError`       | none                       | Called once for each failed background attempt to get a token. The first attempt rejects `ready` instead, and a failed `refreshToken()` call rejects that call. Errors it throws are ignored.                                                                                                                                                                                                                                                                                          |
| `staticAssetsOrigin` | `'https://api.mapbox.com'` | The origin GL JS's public WebAssembly decoders load from, such as `https://cdn.example.com`. `false` leaves GL JS's own choice, the endpoint's origin under `/mapbox-gl-js/`: serve the files there yourself, or redirect with `mapboxGlAssets()` (which still loads them from api.mapbox.com).                                                                                                                                                                                        |

### `mapboxGlAssets(options)`

| Option     | Default                                 | Description                                      |
| ---------- | --------------------------------------- | ------------------------------------------------ |
| `cdn`      | `'https://api.mapbox.com/mapbox-gl-js'` | Redirect target: an http(s) URL without a query. |
| `basePath` | `'/mapbox-gl-js'`                       | Mount path.                                      |

## Integration checklist (for humans and AI coding agents)

Point your coding agent at this section. The steps are in order, and each ends with something you can check.

1. **Find the app's server-side notion of "signed in".** It might be a session (`req.session.user`), Passport (`req.user`), a JWT verified by middleware, Auth.js `auth()`, or similar. `authorize` must return a truthy value **only** for signed-in users. Never `() => true` in production.
2. **Create the handler on the server** with `accessToken` from a server-only environment variable such as `MAPBOX_ACCESS_TOKEN`, never one prefixed `NEXT_PUBLIC_`, `VITE_` or `REACT_APP_`. Mount it on the **same origin** as the app at `/mapbox`, or set `basePath` and the client's `baseUrl` to the same path. Mount it after the middleware that loads the signed-in user, and before any SPA catch-all or 404 route. Don't add CORS unless the map page is on [another origin](#serving-maps-to-another-origin). Use your framework's handler from [Framework recipes](#framework-recipes): Next.js needs the lazily created handler and `{ uncompressed: true }`, Fastify copies its headers before `hijack()`, and NestJS uses a guarded controller.
3. **Pick the mode.** If the browser sends a session cookie to the app's own origin, use cookie mode. If the app authenticates API calls with an `Authorization` header, use [per-user token mode](#per-user-token-mode) and add an authenticated `GET /api/mapbox-token` endpoint.
4. **Wire the client.** Call `secureMapbox(mapboxgl, …)` once, before any `new mapboxgl.Map(...)`, and pass `transformRequest: secure.transformRequest` to every map. Remove every `mapboxgl.accessToken = …`, every map `accessToken` option, and every react-map-gl `mapboxAccessToken` prop. Also find other Mapbox clients (geocoder, search or directions plugins, Static Images URLs, any `api.mapbox.com` URL with `access_token=`) and route them through the endpoint as shown in [Calling Mapbox APIs from the browser](#calling-mapbox-apis-from-the-browser).
5. **Set the allowlist.** Start with `rules.mapRendering()`. To narrow it, run with `allowlistMode: 'report'`, use the app, log `completed` events where `allowlisted === false`, then write `rules.styles(…)`, `rules.tilesets(…)`, `rules.fonts(…)` and `rules.models(…)` (see [narrow allowlists](#narrow-allowlists-for-common-styles)). Add API helpers only if the app geocodes or routes. Then remove `allowlistMode: 'report'`, which forwards everything except the blocked account APIs.
6. **Optional: add rate limiting.** If you need hard per-user caps, put your framework's rate limiter (with a shared store) in front of the handler; see [Scaling and rate limiting](#scaling-and-rate-limiting). Log `denied` and `error` events through `onEvent`.
7. **Add right-to-left support** with `app.use('/mapbox-gl-js', mapboxGlAssets().middleware)` if labels may be Arabic or Hebrew. Other frameworks and cross-origin setups: see [Right-to-left labels](#right-to-left-labels).
8. **Verify:**
   - `curl -i https://your-app/mapbox/styles/v1/mapbox/standard` without a session gives `401`.
   - With a session cookie (in token mode, `-H 'x-mapbox-secure-token: <token from /api/mapbox-token>'`) it gives `200`, or `403 not-allowlisted` if your allowlist doesn't include Standard.
   - Loading a map makes exactly one `/mapbox/map-sessions/v1?sku=…` request (200), which appears as a `completed` event with `rule: 'map-sessions'`. If it's missing, that map isn't using `transformRequest`, and its map loads aren't being reported.
   - With a session cookie, `/mapbox/geocoding/v5/mapbox.places/x.json` gives `403` (unless you allowed geocoding).
   - In the browser's Network tab, every Mapbox request goes to `/mapbox/…` on your own origin, except the GL JS script and its decoders.
   - Your built client bundle contains no real `pk.` token. `grep -rnoE 'pk\.ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+' dist/ | grep -v bWFwYm94LXNlY3VyZS` must print nothing (use your build output folder, e.g. `build/` or `.next/static/`). The excluded string is mapbox-secure's own placeholder.
9. **Rotate the old Mapbox token**, which was public, and keep the new one server-side only.

## Troubleshooting

| Symptom                                                                                                                                               | Likely cause and fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every map request gets `401`                                                                                                                          | `authorize` didn't find the user. Is the handler mounted after your session/auth middleware? Is the session cookie sent to `/mapbox`? Check the cookie's `Path` and `SameSite`, and whether the handler is on the same origin. In token mode, the server is refusing the per-user token: does `authorize` call `tokens.verify(request.clientToken)`, and does every server instance share the same `secret`? Cross-origin, does CORS allow the token header? (If `getToken` fails, map requests wait rather than get `401`; see "Map requests hang" below.) |
| `403` with reason `not-allowlisted`                                                                                                                   | The allowlist doesn't cover that path. Use `allowlistMode: 'report'` to find what's missing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `400`/`403` with reason `missing-sku`                                                                                                                 | A tile (403) or `/map-sessions/v1` (400) was requested without GL JS's `sku`. Set `requireSku: false` only if you knowingly fetch tiles yourself.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `403` with reason `cross-site`                                                                                                                        | The page is on another subdomain or site. Configure `allowedFetchSites` (see [another origin](#serving-maps-to-another-origin)).                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `404` "serves paths under …" or `Cannot GET`                                                                                                          | `basePath` doesn't match where the handler is mounted. Set `basePath` and the client's `baseUrl` to the same path.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `403` in a `completed` event                                                                                                                          | Mapbox refused your token for this request. Check its scopes, and set `referer` if it has URL restrictions.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `502` and an `error` event "Mapbox refused the access token"                                                                                          | Mapbox answered `401`: the server's `accessToken` is mistyped, revoked or rotated. The browser gets `502` rather than `401`, so your sign-in handling isn't triggered for signed-in users.                                                                                                                                                                                                                                                                                                                                                                  |
| `429`                                                                                                                                                 | Your own rate limiter (mapbox-secure has none) or Mapbox's account limits. Check the `completed` event's status to tell them apart.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `An API access token is required to use Mapbox GL`                                                                                                    | A map was created before `secureMapbox()` ran.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `could not configure Mapbox GL JS`                                                                                                                    | `secureMapbox` was given something other than GL JS. Pass `mapbox-gl`'s default export or the `mapbox-gl/esm` module.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Mapbox GL JS … is not supported`                                                                                                                     | Upgrade to GL JS 3.26 or later.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Next.js: maps fail with JSON parse errors or garbled tiles                                                                                            | Next.js drops `Content-Encoding` from route handlers. Pass `{ uncompressed: true }` to `handleRequest` (see the [Next.js recipe](#framework-recipes)).                                                                                                                                                                                                                                                                                                                                                                                                      |
| Next.js: `next build` fails with "`accessToken` … is required"                                                                                        | The handler is created when the route module loads. Create it on the first request, as the [Next.js recipe](#framework-recipes) does.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `mapbox-secure: this is the server entry`, or a build error that `mapbox-secure` (`dist/browser.js`) has no such export                               | Browser code imported `mapbox-secure`: import `secureMapbox` (and `TOKEN_HEADER`, `SKU_HEADER`, `PLACEHOLDER_TOKEN`) from `mapbox-secure/client` instead. Or a Next.js route or middleware runs on the Edge runtime: the handler needs the Node.js runtime (`export const runtime = 'nodejs'`).                                                                                                                                                                                                                                                             |
| Map requests hang, or the map stays blank, in token mode                                                                                              | `getToken` is failing or hanging: the first failure rejects `secure.ready`, and later ones go to `onTokenError`. Requests wait for a token rather than go out without one. A map created with a stopped instance's `transformRequest` gets `401`: recreate it, or use the stable wrapper from the `stop()` row.                                                                                                                                                                                                                                             |
| Arabic or Hebrew labels missing                                                                                                                       | Mount `mapboxGlAssets()` (see [Right-to-left labels](#right-to-left-labels)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `secureMapbox() must run in the browser`                                                                                                              | It was called during server rendering. Call it inside `useEffect` or a client-only module.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `400` with reason `invalid-path`                                                                                                                      | An encoded `/` or `\`, `//`, a `.` or `..` segment, `%00` or a malformed `%` escape, `#`, characters outside printable ASCII, a target over 4096 characters, a repeated query parameter (for example, your own `transformRequest` adding one twice), a bracketed name such as `limit[]`, a name starting with `?`, an unencoded `]=`, or more than 200 query parameters.                                                                                                                                                                                    |
| `502` / `504`                                                                                                                                         | Mapbox was unreachable, redirected, or slow. The `error` event has the details.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `error` event "access token appeared in a binary response", "Data after the end of the compressed body" or "Compressed data stopped producing output" | Mapbox sent a tile containing your token, data after the end of a compressed body, or compressed data that decodes to nothing. The response was aborted, so nothing leaked.                                                                                                                                                                                                                                                                                                                                                                                 |
| `Content-Security-Policy` errors                                                                                                                      | Map traffic to your endpoint is covered by `connect-src 'self'`. GL JS also needs `script-src 'wasm-unsafe-eval'` (for its WebAssembly decoders), `worker-src blob:` (`worker-src 'self'` for the `mapbox-gl/esm` and CSP builds, whose worker is a file), `child-src blob:` and `img-src data: blob:`, plus `https://api.mapbox.com` in `connect-src` for its decoders (or serve your own copies and set `staticAssetsOrigin: false`).                                                                                                                     |

## Development

```bash
npm install
npm run check        # Biome (lint + format) and TypeScript
npm test             # unit and integration tests (Node 22.23.5+)
npm run test:e2e     # real Mapbox GL JS in Chrome against a mock Mapbox
MAPBOX_TEST_TOKEN=pk.… npm run test:live   # real Mapbox GL JS against the real Mapbox API
npm run example      # the example app on http://localhost:3000
npm run build
```

The browser tests use your installed Google Chrome (set `CHROME_PATH` to use another binary). They are skipped if none is found, except in CI, where that's a failure. Without `MAPBOX_TEST_TOKEN`, the live tests are skipped.

**Throughput tip:** re-encoding text responses uses libuv's thread pool, which `fs` and DNS also share. On busy servers, raise `UV_THREADPOOL_SIZE` (for example to 8).

## License

[MIT](LICENSE)
