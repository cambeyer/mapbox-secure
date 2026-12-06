<h1 align="center">mapbox-secure</h1>

<p align="center">
  <strong>Keep your Mapbox access token off the client.</strong><br />
  Serve Mapbox GL JS through your own authenticated, allowlisted endpoint, with optional short-lived per-user tokens.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/mapbox-secure"><img alt="npm" src="https://img.shields.io/npm/v/mapbox-secure.svg" /></a>
  <a href="https://github.com/cambeyer/mapbox-secure/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/cambeyer/mapbox-secure/actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="Node.js" src="https://img.shields.io/badge/node-%E2%89%A522.13-339933" />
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
  - Compressed tiles pass through untouched while a decoded copy is scanned. If the token ever appeared in one, the response would be aborted before any of the token was released.
- 🧾 **Billing-aware.** When `baseApiUrl` points at your server, GL JS silently skips its map-session (billing) call. mapbox-secure reports each session to Mapbox instead, and refuses tile requests that would be billed per request.
- 🪶 **Stateless.** No stores, caches or shared state: run as many instances as you like behind a load balancer.
- 🛡️ **Hardened by default:**
  - Account APIs (`/tokens`, `/uploads`, …) are always blocked.
  - Path tricks (`..`, `%2e%2e`, `%2f`, percent-encoded letters) are refused or decoded before checks.
  - Requests from other sites, including sibling subdomains, are refused.
  - `Range` is forwarded only for raster-array tiles (elsewhere it's ignored), and each range is scrubbed together with the bytes around it, so a token can't be pieced together from partial responses.
  - Cookies and `Authorization` never reach Mapbox.
  - Every forwarded response is marked `Cache-Control: private`, so a CDN can't serve authenticated map content to anyone.
- 🛑 **Cancellation-aware.** GL JS abandons tiles constantly while you pan. The moment it does, the request to Mapbox is cancelled, at whatever stage it has reached. Over HTTP/2 that's a single stream reset, and the connection to Mapbox stays warm.
- 🌊 **Streams everything over HTTP/2.** Nothing is buffered beyond what the token check needs (normally one chunk of a compressed tile, never more than 1 MB), and everything is multiplexed over pooled, health-checked HTTP/2 connections. HTTP/1.1 is used when a server doesn't support HTTP/2. Compressed tiles are never re-compressed, and text is re-encoded with fast Brotli.
- 🧩 **Works with Express, Fastify, Next.js, Hono, Koa, NestJS and plain `node:http`.** Fully typed, zero runtime dependencies.
- 📈 **Per-user usage events** for logging and metrics.

## Quick start

**Requirements:**

- Node.js 22.13 or later on the server. The package is ESM, and `require()` works too.
- Mapbox GL JS 3.26 or later in the browser (tested with 3.36), on any browser GL JS supports.
- TypeScript 5.0 or later. A CommonJS project needs `"module": "nodenext"` (TypeScript 5.8+) or `"node20"` (5.9+), because `node16` can't load ES modules. For Jest, use its ESM mode (`node --experimental-vm-modules`), or Vitest.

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
  getToken: async () => {
    const response = await fetch('/api/mapbox-token', { headers: { authorization: `Bearer ${await getAppToken()}` } });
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

- **Refresh:** they refresh automatically at 75% of their lifetime (for tokens shorter than two minutes, 30 seconds before expiry but never before half of it), and as soon as a tab that slept past that point becomes visible again. Timing is based on the token's own lifetime, so a wrong clock on the user's device doesn't matter.
- **Outages:** if a refresh fails, map requests wait for the next token instead of going out with an expired one and leaving holes in the map. The client retries after 2 seconds, doubling up to 10, while a map is waiting or the current token is still valid. Every failure after the first goes to `onTokenError` (the first rejects `ready`).
- **Transport:** they travel in a request header, not the URL. GL JS itself only ever holds the placeholder, so its own links (such as "Improve this map") can't leak them. The exception is raster-array tiles, where GL JS replaces all request headers, so the token goes in the URL.
- **Validation:** they are HMAC-SHA256 signed, checked with constant-time comparison, and allow for clock skew. Pass `secret` an array to rotate keys.
- **Claims:** add extra claims (`tokens.issue({ sub, plan: 'pro' })`) and use them in rules.

### Serving maps to another origin

If the map page and the endpoint are on different origins, for example `app.example.com` and `api.example.com`, a few things change:

- Use per-user token mode, because cookies don't follow cross-origin requests.
- Allow CORS for the two headers the client sends.
- Accept that `Sec-Fetch-Site` value.
- If you need right-to-left labels, mount `mapboxGlAssets()` on the endpoint's origin too ([Right-to-left labels](#right-to-left-labels)).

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

Everything not explicitly allowed gets `403`. Rules are checked in order against the Mapbox API path, for example `/styles/v1/mapbox/standard` or `/v4/mapbox.mapbox-streets-v8/15/9649/12314.vector.pbf`.

| Helper                               | Allows                                                                                                                                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rules.mapRendering()`               | Everything GL JS needs to render **any** style: style documents, sprites, icon sets, fonts, vector/raster/raster-array/3D tiles and models. Nothing else: no geocoding, directions or static images. |
| `rules.styles('owner/id', …)`        | The style document, sprites and icon sets of those styles. `*` is a wildcard (`'acme/*'`).                                                                                                           |
| `rules.tilesets('owner.tileset', …)` | TileJSON and tiles of those tilesets. A composite request (`a,b`) is allowed only if every member is. `'mapbox.*'` = all Mapbox-owned tilesets.                                                      |
| `rules.fonts('owner', …)`            | Glyph ranges for labels. Default `mapbox`.                                                                                                                                                           |
| `rules.models('owner', …)`           | 3D models (trees, landmarks). Default `mapbox`.                                                                                                                                                      |
| `rules.geocoding()`                  | Geocoding v5 `mapbox.places` and v6 forward/reverse. Not `places-permanent` or batch.                                                                                                                |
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

const allow: AllowRule<User>[] = [
  '/styles/v1/acme/*', // glob: * = one segment, ** = anything
  /^\/fonts\/v1\/acme\//, // RegExp: must be anchored with ^
  (request) => request.path.startsWith('/v4/acme.'), // function
  {
    name: 'satellite-for-pro', // shown in events
    when: (request) => request.principal.plan === 'pro' && satellite.when(request), // principal = what authorize returned
  },
  {
    name: 'small-geocoding',
    path: '/geocoding/v5/mapbox.places/*',
    when: (request) => Number(request.query.get('limit') ?? 5) <= 5,
  },
];
```

A function rule or `when` allows a request only if it returns `true` (or a promise of `true`). A rule that throws fails closed with `500`. Requests that repeat a query parameter are refused with `400`, so rules always see exactly the parameters Mapbox gets. Call the helpers: `rules.mapRendering()`, not `rules.mapRendering`. The handler refuses to start if you forget the parentheses.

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
  onTokenError, // optional: background refresh failures
  staticAssetsOrigin, // optional: where GL JS's WebAssembly decoders load from (default api.mapbox.com)
});
```

Call it once, before creating any map. Pass GL JS's default export (`import mapboxgl from 'mapbox-gl'`, or the `mapboxgl` script-tag global) or its ES module (`import * as mapboxgl from 'mapbox-gl/esm'`). It returns:

| Member             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`          | The resolved endpoint URL, for example `https://app.example.com/mapbox`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `transformRequest` | Pass it as the map's `transformRequest` option. It moves the token and GL JS's per-page `sku` out of URLs into headers, so the browser can cache tiles across page loads and token refreshes. It is required: it is also what reports each map session to Mapbox (see [Billing](#billing-and-map-sessions)). It adds the token header only to requests for the endpoint itself. In token mode, a request waits for a fresh token rather than going out with an expired one. |
| `ready`            | Resolves once the first token is available (immediately in cookie mode).                                                                                                                                                                                                                                                                                                                                                                                                    |
| `refreshToken()`   | Fetches a new token now.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `stop()`           | Stops refreshing and forgets the per-user token, e.g. on logout or unmount. It can't be restarted: call `secureMapbox` again.                                                                                                                                                                                                                                                                                                                                               |

Call `secureMapbox` in the browser only. During server rendering (Next.js, Remix) there is no page URL, so it throws "must run in the browser". Call it inside `useEffect`, or in a module that only loads on the client.

In cookie mode `ready` resolves at once, and a signed-out user's map requests get `401`. To show a sign-in prompt, listen for it: `map.on('error', (event) => { if ((event.error as { status?: number }).status === 401) showSignIn(); })`.

### Calling Mapbox APIs from the browser

For Mapbox APIs you call yourself, such as geocoding, search or directions, allow them on the server (`rules.geocoding()`, `rules.searchBox()`, `rules.directions(…)`) and send the request through the endpoint with `transformRequest`, which adds the token header in per-user token mode:

```ts
const { url, headers = {} } = await secure.transformRequest(
  `${secure.baseUrl}/search/geocode/v6/forward?q=${encodeURIComponent(query)}`,
);
const results = await fetch(url, { headers }).then((response) => response.json());
```

Plugins built on `@mapbox/mapbox-sdk`, such as `@mapbox/mapbox-gl-geocoder`, take an `origin` option: `new MapboxGeocoder({ accessToken: mapboxgl.accessToken!, origin: secure.baseUrl, mapboxgl: mapboxgl as unknown as typeof import('mapbox-gl') })`. Use them in cookie mode only. Geocoding v5 puts the query in the path, so queries containing `/` are refused (`400 invalid-path`). In per-user token mode, or if users may type `/`, use the v6 `fetch` pattern above.

For custom sources, use `mapbox://` URLs (`url: 'mapbox://mapbox.satellite'`, or `tiles: ['mapbox://tiles/acme.roads/{z}/{x}/{y}.vector.pbf']`) rather than `${secure.baseUrl}/v4/…` templates. GL JS adds its billing `sku` only to `mapbox://` URLs, and tiles without one are refused (`403 missing-sku`).

For Static Images, point `<img src>` at `${secure.baseUrl}/styles/v1/{owner}/{style}/static/…` and allow it with a custom rule such as `'/styles/v1/mapbox/streets-v12/static/**'`. No helper covers it, and Mapbox bills it per request. In per-user token mode an `<img>` can't send the token header, so fetch the image with the headers from `secure.transformRequest(url)` and show it with `URL.createObjectURL(await response.blob())`.

To combine with your own `transformRequest`:

```ts
transformRequest: async (url, resourceType) => {
  const request = await secure.transformRequest(url, resourceType);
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

react-map-gl turns any of those into a per-map token that overrides the one `secureMapbox` manages. It reads `transformRequest` once, when the map mounts.

## Framework recipes

`createMapboxHandler()` returns three equivalent handlers:

| Handler                                                        | For                                                                         |
| -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `middleware(request, response, next?)`                         | Express, Connect (and Vite's dev server), plain `node:http` or `node:http2` |
| `handleNode(request, response, { context, ip, uncompressed })` | Frameworks that expose raw Node objects (Fastify, Koa, NestJS)              |
| `handleRequest(request, { context, ip, uncompressed })`        | Web-standard `Request` → `Response` (Next.js route handlers, Hono)          |

`context` becomes `request.context` in your hooks. It defaults to the Node request or web `Request`. In the recipes below, `mapbox` is your `createMapboxHandler({ … })` result, and `request.context` is that framework's request (for example Hono's `Context` or Koa's `ctx`). Pass `uncompressed: true` as well where the host strips `Content-Encoding` from responses, as Next.js route handlers do.

- **Mount path.** The handler answers only under `basePath` (default `/mapbox`), and the client's `baseUrl` must point at the same path. Mounting with Express's or Connect's `app.use('/mapbox', …)` (or Fastify's `@fastify/middie`) works as is. Anywhere else, set both, for example `basePath: '/api/mapbox'` and `baseUrl: '/api/mapbox'`; under `koa-mount`, which hides its prefix, set `basePath: '/'`. On a mismatch, `middleware` passes the request on to your other routes (in Express, usually ending in its own `Cannot GET` 404); the other handlers answer with a 404 that names the expected path.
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

Next.js compresses JSON responses itself but not vector tiles, so tiles are sent uncompressed (roughly twice the size).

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

</details>

<details>
<summary><strong>NestJS</strong></summary>

A controller runs after your Nest middleware and guards, so `authorize` sees the signed-in user:

```ts
import { Controller, Get, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

@Controller('mapbox')
@UseGuards(AuthenticatedGuard) // your guard
export class MapboxController {
  @Get('*path') // GET also answers HEAD
  serve(@Req() request: Request, @Res() response: Response) {
    return mapbox.handleNode(request, response);
  }
}
```

With a global prefix (`app.setGlobalPrefix('api')`), set `basePath: '/api/mapbox'` and the client's `baseUrl` to match. With the Fastify adapter, pass `request.raw` and `response.raw`.

</details>

<details>
<summary><strong>Plain node:http</strong></summary>

```ts
http.createServer(mapbox.middleware).listen(3000); // serves /mapbox/*, 404 elsewhere
```

</details>

### Right-to-left labels

GL JS loads its RTL text shaper from `/mapbox-gl-js/…` at the root of the endpoint's origin (the origin of `baseUrl`). If your maps show Arabic or Hebrew labels, add the bundled redirect:

```ts
import { mapboxGlAssets } from 'mapbox-secure';
app.use('/mapbox-gl-js', mapboxGlAssets().middleware); // 302 → https://api.mapbox.com/mapbox-gl-js/…, no token involved
```

Elsewhere, serve it like the main handler (for example, a Next.js `app/mapbox-gl-js/[...path]/route.ts` with `const assets = mapboxGlAssets(); export const GET = (request: Request) => assets.handleRequest(request);`). If the map page is on another origin, mount it on the endpoint's origin, behind CORS for the map page's origin: `app.use('/mapbox-gl-js', cors({ origin: 'https://app.example.com' }), mapboxGlAssets().middleware)`. The client already loads GL JS's other public decoders from Mapbox's CDN.

## Cancellation

GL JS cancels requests all the time. Pan or zoom, and every tile that is no longer on screen is aborted. mapbox-secure stops work for a cancelled request immediately, whatever stage it has reached:

| The browser cancels while…            | What happens                                                                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize` or your rules are running | Mapbox is never contacted. `request.signal` aborts, so your own slow work (database lookups, `fetch`) can stop too: pass it along.            |
| Waiting for Mapbox to respond         | The upstream request is aborted. Over HTTP/2 that is a single `RST_STREAM`, and the connection stays open for the next tile.                  |
| The response is streaming             | Every stage (decoder, scrubber, encoder) is torn down and the request to Mapbox is reset immediately, however little of the response is left. |

Each cancellation emits a `cancelled` event that records the stage (`authorizing`, `awaiting-upstream` or `streaming`) and the bytes already sent. Cancellations are never reported as errors, so your error metrics stay clean.

Upstream traffic uses pooled HTTP/2 connections, which avoid a fresh TLS handshake after every cancelled tile:

- **Pooling:** a new connection opens only when the existing ones reach the server's concurrent-stream limit (at most 128 per connection). New connections assume the limit the server last announced, so a burst is spread over enough connections at once. Idle connections close after 60 seconds. Each connection is retired gracefully after 500 cancellations, before servers' rapid-reset protection would drop it, so the requests still running on it finish normally. A retired connection, or one the server sent GOAWAY on, is closed as soon as its last request ends, even if the server never closes its side. A connection still opening when its last request ends is closed if no new request takes it over within a second (or the health-check interval, if shorter).
- **Flow control:** each stream gets a 1 MB window and each connection 32 MB. HTTP/2's 64 KB defaults make large 3D tiles load many times slower. A slow browser holds at most one window of its response in memory, and never holds up other requests on the connection.
- **Health checks:** the health-check interval is a quarter of `timeoutMs`, at most 5 seconds (3.75 seconds by default). A connection is pinged, at most once per interval, while a request on it waits for Mapbox to answer, and when a request gives up before Mapbox answers. A connection that doesn't answer within the same interval after the ping is sent, and receives nothing else meanwhile, is dropped, and the requests waiting on it are retried on another connection.
- **Fallback:** if HTTP/2 isn't available or a connection fails, requests fall back to HTTP/1.1 automatically, and failed streams are retried on another connection. Set `http2: false` to always use HTTP/1.1.

<details>
<summary>Fallback details</summary>

If Mapbox's server doesn't offer HTTP/2, that origin uses HTTP/1.1 for five minutes, over keep-alive connections; there, cancelling closes the socket. If an HTTP/2 handshake doesn't finish within one health-check interval after the connection opens, or the server's first SETTINGS frame allows no concurrent streams, the origin uses HTTP/1.1 for a minute. (If the server later lowers the limit to zero, that connection is just closed gracefully.) Neither switch happens while another HTTP/2 connection to that origin is working. A connection that can't be established at all within `timeoutMs` is dropped, and the next request tries a fresh one. If a new HTTP/2 connection fails for any other reason, only the affected requests fall back to HTTP/1.1. A request whose stream fails on a working connection before Mapbox answers is retried once over HTTP/2 on another connection (straight over HTTP/1.1 if the origin has switched meanwhile) and, if that also fails, once over HTTP/1.1. Streams the server refuses (`REFUSED_STREAM`, which means it never processed them) are retried on other connections up to three more times first.

</details>

The real-browser tests pan GL JS rapidly while tiles are in flight, and check that every tile cancelled before Mapbox answered was aborted upstream. Against the live Mapbox API, a rapid pan across seven cities cancelled 70 tiles with zero errors.

## Billing and map sessions

Mapbox bills GL JS by **map load**. A map load covers unlimited tiles for up to 12 hours, and GL JS ties tile requests to it with a per-page `sku` parameter. Normally GL JS also calls `/map-sessions/v1` to register the session. **GL JS skips that call whenever `baseApiUrl` is not `api.mapbox.com`**, which is the case when it points at your server.

mapbox-secure restores that call, without keeping any state on the server:

- **Session reporting:** the browser helper calls `/map-sessions/v1` on your endpoint once for each new `sku`, which is once per map. Your server forwards it with your real token. Mapbox accepts these reports with HTTP 200 (verified against the live API).
- **Timing:** the report goes out with the map's first tile request. GL JS itself reports a little later, once the map has finished its first full render, so a map removed within a fraction of a second of loading tiles is counted here but not by GL JS.
- **Counting:** each report appears as a `completed` event with `rule: 'map-sessions'`, so you can count map loads per user.
- **`requireSku`** (default on): refuses tile requests that lack a `sku`, because those would be billed per request.

Watch your [Statistics page](https://console.mapbox.com/account/statistics/) after you deploy to confirm map loads look as expected. If you don't use `secureMapbox`, make the same `/map-sessions/v1?sku=…` call yourself once per map.

> **Mapbox terms.** The Product Terms only allow map content to be cached on the end user's device. mapbox-secure never caches. It marks every response `Cache-Control: private` (capping `max-age` at 30 days), so browsers may cache but shared caches and CDNs may not. Check your own agreement with Mapbox for how you serve its content.

## Security model

| Threat                                                      | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token copied from page source or DevTools                   | The browser only ever has a placeholder, or a short-lived token that only your server accepts. Rotate the token you used before adopting this.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Anonymous use of your quota                                 | `authorize` is required, and anything falsy gets `401` before Mapbox is contacted. If it throws, the request fails closed with `500`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Using your token for other APIs                             | Default-deny allowlist. Account APIs (`/tokens`, `/uploads`, `/datasets`, `/tilesets`, `/analytics`, `/scopes`, `/statistics`, `/billing`, `/account(s)`, account listings) are blocked even under a catch-all rule. Only `GET`/`HEAD` are forwarded.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Mapbox echoing your token                                   | Text responses are redacted as they stream, in every compression format Mapbox uses and across chunk boundaries. Every long segment of the token is replaced with the same number of bytes, so `.`, `%2E` or `\u002e` separators make no difference. Compressed binary tiles pass through untouched while a decoded copy is scanned; if the token appears, or the decoded body ends in the start of it, the response is aborted before any of it is released. Allowlisted response headers, partial (`Range`) responses and the errors in `onEvent` are scrubbed too. This guards against Mapbox echoing the token, not against a malicious upstream, which receives your token anyway. |
| Your users' credentials reaching Mapbox                     | Only an exact allowlist of request headers is forwarded: `accept`, `accept-language`, `if-none-match`, `if-modified-since` and `user-agent`, plus `range`/`if-range` for raster-array tiles, `accept-encoding`, and `referer` if you configure one. Cookies, `Authorization`, `Proxy-Authorization`, CSRF headers, `Origin`, `Referer` and `X-Forwarded-*` are dropped.                                                                                                                                                                                                                                                                                                                 |
| A CDN serving authenticated content to anyone               | Forwarded responses are always `Cache-Control: private`. `Set-Cookie`, CORS and CDN headers from Mapbox are dropped. Every forwarded response also carries `Content-Security-Policy: sandbox; default-src 'none'` and `nosniff`, so nothing from Mapbox can run script on your origin, even if opened as a page.                                                                                                                                                                                                                                                                                                                                                                        |
| Path tricks (`..`, `%2e%2e`, `%2f`, `\`, `//`, `/%74okens`) | Percent-encoded letters and digits are decoded first, so `/%74okens` is `/tokens`. Anything ambiguous, including a repeated query parameter, is refused with `400`. The path and query that are checked are exactly what is forwarded.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Other sites making your users' browsers load maps           | Requests whose `Sec-Fetch-Site` isn't `same-origin` (or `none`) are refused by default, including sibling subdomains. See `allowedFetchSites`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Signed-in users running up your bill                        | Every request needs `authorize`, tiles need GL JS's `sku`, and every request is attributable to a user through `onEvent`. Add your framework's rate limiter in front if you need hard caps (see [Scaling and rate limiting](#scaling-and-rate-limiting)).                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Upstream misbehaviour                                       | Redirects, unknown encodings, unexpected partial responses and statuses outside 200–599 are refused (`502`). A body cut short ends with an error instead of looking complete whenever that can be detected: from its `Content-Length`, its compression, an HTTP/2 stream reset with an error code, or the connection failing. Errors before the first byte become a clean `502` or `504`. Compressed bodies that fail to decode end with an error, as do compressed tiles that produce no output for over 1 MB. Timeouts give `504`, silent connections are detected with a ping and replaced, and if the browser disconnects the upstream request is aborted.                          |
| Crashes                                                     | Throwing or rejecting `authorize` or rule functions become `500` responses and `error` events; errors from `onEvent` are ignored. Malformed requests get `400`, and a corrupt upstream body ends only that response. None of them take the process down.                                                                                                                                                                                                                                                                                                                                                                                                                                |

Not in scope: a signed-in user can still use your map within the limits you set; that's your product working as intended. Responses may be cached in the user's own browser (Mapbox's `max-age`, capped at 30 days), so map data a user already loaded stays viewable on that device after sign-out. Per-user tokens are bearer tokens until they expire, so keep the TTL short. Query parameters other than `access_token` and `sku` are forwarded unchanged (Mapbox APIs need them), so don't put your app's own credentials in map URLs.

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
      case 'cancelled': // { request, stage, bytes, durationMs, rule?, allowlisted? }: the browser gave up on this request
        metrics.increment('mapbox.cancelled', { stage: event.stage });
        break;
    }
  },
});
```

Deny reasons: `method-not-allowed`, `cross-site`, `invalid-path`, `blocked-path`, `unauthenticated`, `not-allowlisted`, `missing-sku`.

`cancelled` and `error` events carry `rule` and `allowlisted` once the allowlist has been checked. A `cancelled` event's `bytes` counts what was written to the response; some of it may still have been in transit when the browser went away. Errors are scrubbed of your token before they reach `onEvent`.

When a compressed tile from Mapbox is aborted because it looked unsafe, the `error` event's `error` is a `TokenInBodyError`, `TrailingDataError` or `UnproductiveBodyError`, all exported, so you can alert on them with `instanceof`.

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

In per-user token mode, key on the token's user instead: `tokens.verify(request.get(TOKEN_HEADER) ?? String(request.query.access_token ?? ''))?.sub` (raster-array tiles carry the token in the URL).

## Configuration reference

### `createMapboxHandler(options)`

| Option              | Default                    | Description                                                                                                                                                                                                                                                                                                                       |
| ------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessToken`       | **required**               | Your real Mapbox token. Use a dedicated `pk.` token with only the scopes your map needs.                                                                                                                                                                                                                                          |
| `authorize`         | **required**               | `(request) => principal \| false`. A truthy return allows the request and becomes `request.principal`. Falsy answers `401`. May be async.                                                                                                                                                                                         |
| `allow`             | **required**               | Array of [rules](#allowlist-rules).                                                                                                                                                                                                                                                                                               |
| `basePath`          | `'/mapbox'`                | Where the handler is mounted. Must match the client's `baseUrl`.                                                                                                                                                                                                                                                                  |
| `allowlistMode`     | `'enforce'`                | `'report'` forwards non-allowlisted requests and flags them in events.                                                                                                                                                                                                                                                            |
| `requireSku`        | `true`                     | Refuse tile requests without GL JS's `sku`.                                                                                                                                                                                                                                                                                       |
| `allowedFetchSites` | `['same-origin', 'none']`  | `Sec-Fetch-Site` values to accept. Add `'same-site'` or `'cross-site'` when serving [another origin](#serving-maps-to-another-origin). Requests without the header (non-browser clients) are judged by `authorize` alone.                                                                                                         |
| `upstream`          | `'https://api.mapbox.com'` | Mapbox API origin (e.g. `https://api.mapbox.cn`).                                                                                                                                                                                                                                                                                 |
| `referer`           | none                       | `Referer` to send upstream, if your token has URL restrictions.                                                                                                                                                                                                                                                                   |
| `http2`             | `true` for https           | Talk to Mapbox over pooled HTTP/2 connections (falls back to HTTP/1.1 automatically).                                                                                                                                                                                                                                             |
| `timeoutMs`         | `15000`                    | Abort if nothing moves (no response headers, or no data in either direction) for this long. Before a response, this gives `504`. Also bounds connecting to Mapbox, and sets the HTTP/2 health-check interval and handshake deadline (a quarter of it, at most 5 s). Must be 1–2147483647; the handler refuses to start otherwise. |
| `agent`             | none                       | `http.Agent` for upstream requests, e.g. for an outbound network gateway (implies `http2: false`).                                                                                                                                                                                                                                |
| `onEvent`           | none                       | See [Logging](#logging-and-per-user-usage). May be async; errors are ignored.                                                                                                                                                                                                                                                     |

### Request object (`authorize`, rules, events)

| Field         | Description                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------- |
| `method`      | `GET` or `HEAD`.                                                                                                    |
| `path`        | Mapbox API path, percent-encoded as forwarded, e.g. `/styles/v1/mapbox/standard`.                                   |
| `query`       | `URLSearchParams` from the browser, without `access_token` and `sku`.                                               |
| `headers`     | Incoming request `Headers`.                                                                                         |
| `clientToken` | The per-user token the browser sent (`undefined` in cookie mode).                                                   |
| `sku`         | GL JS's billing session id, if present.                                                                             |
| `ip`          | The `ip` you passed, else Express `req.ip`, else the socket address. `handleRequest` has none unless you pass `ip`. |
| `context`     | Your framework's request (Express `req`, Fastify `request`, web `Request`, …).                                      |
| `signal`      | `AbortSignal` that fires if the browser cancels. Pass it to slow work in `authorize` or rules.                      |
| `principal`   | What `authorize` returned (rules and events only).                                                                  |

### `createClientTokens(options)`

| Option             | Default      | Description                                                                                         |
| ------------------ | ------------ | --------------------------------------------------------------------------------------------------- |
| `secret`           | **required** | 32+ characters, or an array for rotation (the first signs, all verify). Must not be a Mapbox token. |
| `ttlSeconds`       | `900`        | Token lifetime.                                                                                     |
| `clockSkewSeconds` | `30`         | Tolerance when checking `iat`/`exp`.                                                                |

Returns `{ issue(claims, { ttlSeconds? }), verify(token) }`. `issue` returns `{ token, expiresAt }`, with `expiresAt` in epoch ms. `verify` returns the claims or `null` and never throws.

### `secureMapbox(mapboxgl, options)` (from `mapbox-secure/client`)

| Option               | Default                    | Description                                                                                                                  |
| -------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`            | `'/mapbox'`                | Where the handler is mounted: a path on this origin, or an absolute URL (required outside the browser).                      |
| `getToken`           | none                       | `() => Promise<string \| { token, expiresAt? }>`. Enables per-user token mode. `expiresAt` defaults to the token's `exp`.    |
| `onTokenError`       | none                       | Called whenever fetching a token fails, after the first attempt (which rejects `ready`).                                     |
| `staticAssetsOrigin` | `'https://api.mapbox.com'` | Where GL JS's public WebAssembly decoders load from. `false` keeps them on your origin (serve them with `mapboxGlAssets()`). |

### `mapboxGlAssets(options)`

| Option     | Default                                 | Description      |
| ---------- | --------------------------------------- | ---------------- |
| `cdn`      | `'https://api.mapbox.com/mapbox-gl-js'` | Redirect target. |
| `basePath` | `'/mapbox-gl-js'`                       | Mount path.      |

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

| Symptom                                                                                                                                               | Likely cause and fix                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every map request gets `401`                                                                                                                          | `authorize` didn't find the user. Is the handler mounted after your session/auth middleware? Is the session cookie sent to `/mapbox`? Check the cookie's `Path` and `SameSite`, and whether the handler is on the same origin. In token mode, `getToken` is probably failing: the first failure rejects `secure.ready`, later ones go to `onTokenError`. |
| `403` with reason `not-allowlisted`                                                                                                                   | The allowlist doesn't cover that path. Use `allowlistMode: 'report'` to find what's missing.                                                                                                                                                                                                                                                             |
| `400`/`403` with reason `missing-sku`                                                                                                                 | A tile (403) or `/map-sessions/v1` (400) was requested without GL JS's `sku`. Set `requireSku: false` only if you knowingly fetch tiles yourself.                                                                                                                                                                                                        |
| `403` with reason `cross-site`                                                                                                                        | The page is on another subdomain or site. Configure `allowedFetchSites` (see [another origin](#serving-maps-to-another-origin)).                                                                                                                                                                                                                         |
| `404` "serves paths under …" or `Cannot GET`                                                                                                          | `basePath` doesn't match where the handler is mounted. Set `basePath` and the client's `baseUrl` to the same path.                                                                                                                                                                                                                                       |
| `401`/`403` in a `completed` event                                                                                                                    | Mapbox refused your token. Check its scopes, and set `referer` if it has URL restrictions.                                                                                                                                                                                                                                                               |
| `429`                                                                                                                                                 | Your own rate limiter (mapbox-secure has none) or Mapbox's account limits. Check the `completed` event's status to tell them apart.                                                                                                                                                                                                                      |
| `An API access token is required to use Mapbox GL`                                                                                                    | A map was created before `secureMapbox()` ran.                                                                                                                                                                                                                                                                                                           |
| `could not configure Mapbox GL JS`                                                                                                                    | `secureMapbox` was given something other than GL JS. Pass `mapbox-gl`'s default export or the `mapbox-gl/esm` module.                                                                                                                                                                                                                                    |
| Next.js: maps fail with JSON parse errors or garbled tiles                                                                                            | Next.js drops `Content-Encoding` from route handlers. Pass `{ uncompressed: true }` to `handleRequest` (see the [Next.js recipe](#framework-recipes)).                                                                                                                                                                                                   |
| Next.js: `next build` fails with "`accessToken` … is required"                                                                                        | The handler is created when the route module loads. Create it on the first request, as the [Next.js recipe](#framework-recipes) does.                                                                                                                                                                                                                    |
| `mapbox-secure: this is the server entry`, or a build error that `mapbox-secure` (`dist/browser.js`) has no such export                               | Browser code imported `mapbox-secure`. Import `secureMapbox` (and `TOKEN_HEADER`, `SKU_HEADER`, `PLACEHOLDER_TOKEN`) from `mapbox-secure/client` instead.                                                                                                                                                                                                |
| Token refresh has no effect on a map                                                                                                                  | That map was given its own token (the `accessToken` option, or react-map-gl's `mapboxAccessToken`/environment variables). Remove it.                                                                                                                                                                                                                     |
| Arabic or Hebrew labels missing                                                                                                                       | Mount `mapboxGlAssets()` (see [Right-to-left labels](#right-to-left-labels)).                                                                                                                                                                                                                                                                            |
| `secureMapbox() must run in the browser`                                                                                                              | It was called during server rendering. Call it inside `useEffect` or a client-only module.                                                                                                                                                                                                                                                               |
| `400` with reason `invalid-path`                                                                                                                      | An encoded `/` or `\`, `..`, or a repeated query parameter (for example, your own `transformRequest` adding one twice).                                                                                                                                                                                                                                  |
| `502` / `504`                                                                                                                                         | Mapbox was unreachable, redirected, or slow. The `error` event has the details.                                                                                                                                                                                                                                                                          |
| `error` event "access token appeared in a binary response", "Data after the end of the compressed body" or "Compressed data stopped producing output" | Mapbox sent a tile containing your token, data after the end of a compressed body, or compressed data that decodes to nothing. The response was aborted, so nothing leaked.                                                                                                                                                                              |
| `Content-Security-Policy` errors                                                                                                                      | Map traffic to your endpoint is covered by `connect-src 'self'`. GL JS also needs `worker-src blob:`, `child-src blob:` and `img-src data: blob:`, plus `https://api.mapbox.com` in `connect-src` for its decoders (or use `staticAssetsOrigin: false` with your own copies).                                                                            |

## Development

```bash
npm install
npm run check        # Biome (lint + format) and TypeScript
npm test             # unit and integration tests (Node 22.18+)
npm run test:e2e     # real Mapbox GL JS in Chrome against a mock Mapbox
MAPBOX_TEST_TOKEN=pk.… npm run test:live   # real Mapbox GL JS against the real Mapbox API
npm run example      # the example app on http://localhost:3000
npm run build
```

The browser tests use your installed Google Chrome (set `CHROME_PATH` to use another binary). They are skipped if none is found, except in CI, where that's a failure. Without `MAPBOX_TEST_TOKEN`, the live tests are skipped.

**Throughput tip:** re-encoding text responses uses libuv's thread pool, which `fs` and DNS also share. On busy servers, raise `UV_THREADPOOL_SIZE` (for example to 8).

## License

[MIT](LICENSE)
