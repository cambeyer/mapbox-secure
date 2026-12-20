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

Mapbox GL JS normally needs your token in the browser, where anyone can copy it. mapbox-secure gives your server an endpoint that GL JS talks to instead: it checks your app's own sign-in and an allowlist, then calls Mapbox with a token that never leaves the server. Only signed-in users can load map data, and only the map data you allow.

**Contents:** [Get started](#get-started) · [How it works](#how-it-works) · [Modes](#cookie-mode-or-per-user-token-mode) · [Allowlist](#allowlist) · [Browser client](#browser-client) · [Runtimes](#runtimes-and-requirements) · [Troubleshooting](#troubleshooting) · [Integration checklist](#integration-checklist-for-humans-and-ai-coding-agents) · [Configuration](#configuration-reference) · [Security](#security-summary) · [More docs](#more-docs)

## Get started

```bash
npm install mapbox-secure
```

You need Node.js 22.23.5 or later on the server and Mapbox GL JS 3.26 or later in the browser. Coding agents: follow the [integration checklist](#integration-checklist-for-humans-and-ai-coding-agents). To see it working first, run the [example app](https://github.com/cambeyer/mapbox-secure/blob/main/docs/development.md#example-app).

### Express and a single-page app

```ts
// server.ts
import express from 'express';
import { createMapboxHandler, rules } from 'mapbox-secure';

const app = express();
// …your session/auth middleware goes first (express-session, Passport, …): authorize reads what it sets

app.use(
  '/mapbox', // the browser client's default baseUrl
  createMapboxHandler({
    accessToken: process.env.MAPBOX_ACCESS_TOKEN!, // server-only: never VITE_, NEXT_PUBLIC_ or REACT_APP_
    authorize: (request) => (request.context as express.Request).user ?? false, // Passport's req.user; falsy → 401
    allow: [rules.mapRendering()],
  }).middleware,
);
// …then your API routes, and any SPA catch-all last

app.listen(3001);
```

```ts
// vite.config.ts: one origin for the page, your API and sign-in routes, and /mapbox (two localhost ports are refused as same-site)
import { defineConfig } from 'vite';

const server = 'http://localhost:3001';
export default defineConfig({ server: { proxy: { '/mapbox': server, '/api': server } } });
```

```ts
// main.ts (browser)
import 'mapbox-gl/dist/mapbox-gl.css';
import mapboxgl from 'mapbox-gl'; // the default export: `import * as` from mapbox-gl/esm adds about 46 KB
import { secureMapbox } from 'mapbox-secure/client'; // not 'mapbox-secure', which is the server entry

const secure = secureMapbox(mapboxgl); // before any map; delete every mapboxgl.accessToken = …

new mapboxgl.Map({
  container: 'map',
  style: 'mapbox://styles/mapbox/standard',
  transformRequest: secure.transformRequest, // required on every map: it also reports map loads for billing
});
```

In production, serve the built app from the same Express server, so it stays on one origin. Then remove your token from client code and environment variables (`VITE_…`, `NEXT_PUBLIC_…`, `REACT_APP_…`) and **rotate it**: it was public until now.

**Verify it works:**

1. `curl -i http://localhost:5173/mapbox/styles/v1/mapbox/standard` gives `401` with `{"message":"Unauthorized"}`.
2. Signed in, the map renders. In the Network tab every Mapbox request goes to `/mapbox/…`, and one `/mapbox/map-sessions/v1?sku=…` request returns `200`.
3. With no `onEvent`, and with `NODE_ENV` unset or `development`, the server logs denials and errors (the first 100), for example `mapbox-secure: GET /styles/v1/mapbox/standard → 401 Unauthorized`.

### Next.js (App Router)

Three files. The comments are the gotchas: keep them if you change the code.

```ts
// app/mapbox/[...path]/route.ts
import { createMapboxHandler, type MapboxHandler, rules } from 'mapbox-secure';
import { auth } from '@/auth'; // your auth, e.g. Auth.js

// No `export const runtime`: Node.js is the default, and that line fails `next build` with cacheComponents (16.5+, on in new apps).
let mapbox: MapboxHandler | undefined; // created on the first request: `next build` loads this file without env vars

const handle = (request: Request) => {
  mapbox ??= createMapboxHandler({
    accessToken: process.env.MAPBOX_ACCESS_TOKEN!, // not NEXT_PUBLIC_
    authorize: async () => (await auth())?.user ?? false,
    allow: [rules.mapRendering()],
  });
  return mapbox.handleRequest(request); // sends bodies uncompressed under Next.js, which drops Content-Encoding
};

export const GET = handle;
export const HEAD = handle;
```

```tsx
// app/map/map-view.tsx
'use client';
import 'mapbox-gl/dist/mapbox-gl.css';
import mapboxgl from 'mapbox-gl';
import { secureMapbox } from 'mapbox-secure/client';
import Map from 'react-map-gl/mapbox';

const secure = secureMapbox(mapboxgl); // fine at top level only because page.tsx never server-renders this file

export default function MapView() {
  return (
    <Map
      mapLib={mapboxgl}
      // no mapboxAccessToken or baseApiUrl prop: either one bypasses the endpoint
      transformRequest={secure.transformRequest}
      mapStyle="mapbox://styles/mapbox/standard"
      initialViewState={{ longitude: -73.98, latitude: 40.75, zoom: 14 }}
      style={{ height: 480 }}
    />
  );
}
```

```tsx
// app/map/page.tsx
'use client'; // `ssr: false` is only allowed in a client component
import dynamic from 'next/dynamic';

// GL JS and secureMapbox need the browser: without ssr: false, the server render throws
export default dynamic(() => import('./map-view'), { ssr: false });
```

**Verify it works:** `next build` succeeds without `MAPBOX_ACCESS_TOKEN` set; `curl -i http://localhost:3000/mapbox/styles/v1/mapbox/standard` gives `401`; signed in, `/map` shows the map. Next.js `basePath`, rewrites, client IPs and compression: see [docs/frameworks.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md#nextjs-app-router).

### Other frameworks

`createMapboxHandler()` returns three equivalent handlers: `middleware` (Express, Connect, `node:http`), `handleNode` (raw Node objects) and `handleRequest` (web `Request` → `Response`). [docs/frameworks.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md) has a complete recipe for each:

| Framework                  | Recipe in one line                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Fastify                    | `handleNode(request.raw, reply.raw, { context: request })` in a `GET`/`HEAD` route; copy `reply.getHeaders()` before `reply.hijack()` |
| Koa                        | `context.respond = false`, then `handleNode(context.req, context.res, { context })`                                                   |
| Hono                       | `handleRequest(context.req.raw, { context })`; keep `secureHeaders()` and `etag()` off the endpoint                                   |
| NestJS                     | `handleNode(request, response)` in a guarded `@Controller('mapbox')` with `@Get('*path')`                                             |
| `node:http`                | `http.createServer(mapbox.middleware)`                                                                                                |
| Bun, Deno, Workers, Lambda | See [Runtimes](#runtimes-and-requirements)                                                                                            |

Mounted anywhere other than `/mapbox`, set the handler's `basePath` and the client's `baseUrl` to the same path. A mismatch gets a `404` that names the `basePath` to set; Express `middleware` passes the request on instead and warns once (`MAPBOX_SECURE_MOUNT`).

## How it works

```text
Browser (GL JS) ─▶ GET /mapbox/v4/…/15/9649/12314.vector.pbf, with your session cookie or x-mapbox-secure-token
Your server     ─▶ authorize → allowlist → same request to api.mapbox.com, with your real token and allowlisted headers
api.mapbox.com  ─▶ tile, streamed back to the browser: token scrubbed, Cache-Control: private
```

1. `secureMapbox(mapboxgl)` sets GL JS's `baseApiUrl` to your endpoint and gives it a placeholder token. Every style, tile, font and sprite request now goes to your server, with your normal session cookie.
2. The endpoint runs your `authorize`, so it uses your auth, whatever that is. It checks the request against a default-deny allowlist, adds your real token, and forwards only an exact allowlist of headers.
3. The response streams back. If Mapbox echoes your token (it does, in TileJSON tile URLs), it is scrubbed on the fly, in any compression format.

Why not a `pk.` token with URL restrictions?

- URL restrictions are a `Referer` check, which [Mapbox calls](https://docs.mapbox.com/accounts/guides/tokens/#url-restrictions) "a best-effort mitigation technique". A script can send any `Referer`.
- Scopes are coarse: a token that renders maps can load any style or tileset, as often as anyone likes.
- Under Mapbox's Product Terms you pay for usage "whether or not authorized by Customer".

The endpoint also cancels the Mapbox request the moment GL JS abandons a tile ([internals](https://github.com/cambeyer/mapbox-secure/blob/main/docs/internals.md)) and keeps per-map billing working ([billing](https://github.com/cambeyer/mapbox-secure/blob/main/docs/billing.md)). It keeps no state, so you can run any number of instances.

## Cookie mode or per-user token mode

|                    | **Cookie mode** (default)                                 | **Per-user token mode**                                           |
| ------------------ | --------------------------------------------------------- | ----------------------------------------------------------------- |
| Use when           | Your login is a cookie on the same origin as the endpoint | Your SPA uses bearer tokens, or the map page is on another origin |
| Browser holds      | A useless placeholder token                               | A short-lived (default 15 min) token, valid only on your endpoint |
| `authorize` checks | Your session, e.g. `request.context.user`                 | `tokens.verify(request.clientToken)`                              |
| Extra setup        | None                                                      | One endpoint that issues tokens to signed-in users                |

### Per-user token mode

```ts
import { createClientTokens, createMapboxHandler, rules } from 'mapbox-secure';

const tokens = createClientTokens({ secret: process.env.MAPBOX_SECURE_SIGNING_SECRET! }); // openssl rand -base64 48

app.get('/api/mapbox-token', requireLogin, (request, response) => {
  response.json(tokens.issue({ sub: request.user!.id })); // { token, expiresAt }; Passport: declare Express.User's `id`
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
      signal, // lets a hung call be abandoned after tokenTimeoutMs (15 s)
      cache: 'no-store', // a newly issued token every time, never a cached one
    });
    if (!response.ok) throw new Error(`mapbox token: HTTP ${response.status}`);
    return response.json(); // the parsed body, not the Response
  },
});
```

- Tokens travel in the `x-mapbox-secure-token` header and refresh at 75% of their lifetime. If `getToken` fails, map requests wait for a token rather than go out with an expired one, and `secure.ready` rejects on the first failure. Awaiting `ready` is optional: `transformRequest` waits for the first token too.
- Call `secure.reset()` when the signed-in user changes, and `secure.stop()` on logout or unmount.
- Every server instance needs the same `secret`, read from the environment. In Next.js, create `tokens` lazily, like the handler, because `next build` runs without the secret: `let tokens: ClientTokens | undefined; export const getTokens = () => (tokens ??= createClientTokens({ secret: process.env.MAPBOX_SECURE_SIGNING_SECRET! }));`
- Details: [docs/tokens.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/tokens.md). Map page on another origin (CORS, `allowedFetchSites`): [docs/frameworks.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md#serving-maps-to-another-origin).

## Allowlist

Everything not allowed gets `403 not-allowlisted`. Rules are checked against the Mapbox API path, such as `/styles/v1/mapbox/standard` or `/v4/mapbox.mapbox-streets-v8/15/9649/12314.vector.pbf`. Call the helpers (`rules.mapRendering()`, not `rules.mapRendering`); the handler refuses to start otherwise.

| Helper                                | Allows                                                                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `rules.mapRendering()`                | Everything GL JS needs to render **any** style: styles, sprites, icon sets, fonts, vector/raster/raster-array/3D tiles, models. No other APIs. |
| `rules.styles('owner/id', …)`         | Those styles' documents, sprites and icon sets. `*` is a wildcard (`'acme/*'`). Draft styles are refused.                                      |
| `rules.tilesets('owner.tileset', …)`  | TileJSON and tiles of those tilesets. A composite (`a,b`) needs every member allowed. `'mapbox.*'` = all Mapbox tilesets.                      |
| `rules.fonts('owner', …)`             | Glyph ranges for labels. Default `mapbox`.                                                                                                     |
| `rules.models('owner', …)`            | 3D models (trees, landmarks). Default `mapbox`.                                                                                                |
| `rules.geocoding()`                   | Geocoding v5 `mapbox.places` and v6 forward/reverse. Not Permanent Geocoding (`places-permanent`, `permanent=true`) or batch.                  |
| `rules.searchBox()`                   | Search Box: `suggest`/`retrieve` (per session) and `forward`/`category`/`reverse` (per request). `{ sessionOnly: true }`: the first two only.  |
| `rules.autofill()`                    | Address Autofill `suggest`/`retrieve`, billed per session.                                                                                     |
| `rules.directions(...profiles)`       | Directions (`/directions/v5`). Same shape: `matrix`, `isochrone`, `mapMatching` (`/matching/v5`), `optimization` (`/optimized-trips/v1`).      |
| `rules.staticImages('owner/id', …)`   | Static Images of those styles, any overlay. `addlayer` may only use the style's own sources. Billed per request.                               |
| `rules.staticTiles('owner/id', …)`    | Static Tiles of those styles. Billed per request.                                                                                              |
| `rules.tilequery('owner.tileset', …)` | Tilequery. A composite needs every member allowed.                                                                                             |

- The five routing helpers default to the `driving`, `driving-traffic`, `walking` and `cycling` profiles.
- Tileset ids need an owner: `rules.tilesets('mapbox-streets-v8')` throws; write `'mapbox.mapbox-streets-v8'`.
- Only `GET` and `HEAD` are supported, so `POST` APIs (long Directions or Map Matching inputs, v6 batch geocoding) get `405`.

### Narrow allowlists

Tested against every request real GL JS 3.37 makes for each style:

```ts
// mapbox://styles/mapbox/streets-v12
const streetsAllowlist = [rules.styles('mapbox/streets-v12'), rules.tilesets('mapbox.*'), rules.fonts()];

// mapbox://styles/mapbox/standard (3D buildings, landmarks, trees)
const standardAllowlist = [rules.styles('mapbox/standard'), rules.tilesets('mapbox.*'), rules.fonts(), rules.models()];
```

- A style that imports Standard also needs `rules.styles('mapbox/standard')`.
- Keep `rules.tilesets('mapbox.*')` for Standard, or build your list from report mode: its 3D buildings come from `mapbox.mapbox-3dbuildings-v1-meshopt-v2-lod`, named only in its TileJSON.

### Report mode and rule suggestions

To find what your map needs, run in report mode. Nothing is refused for being off the allowlist (`authorize` and the blocked APIs still apply), and every request that would have been refused is flagged with `allowlisted: false`:

```ts
createMapboxHandler({
  // …
  allow: [rules.styles('acme/clx1abc')],
  allowlistMode: 'report', // remove before production: it forwards everything except blocked APIs
  onEvent: (event) => {
    if ('allowlisted' in event && event.allowlisted === false) console.warn('would deny', event.request.path);
  },
});
```

In enforce mode, a `403` names the narrowest helper that would allow the request: `This resource is not on the allowlist (rules.styles('mapbox/outdoors-v12') would allow it)`.

### Custom rules

```ts
const satellite = rules.tilesets('mapbox.satellite'); // helpers can be reused inside your own rules
const geocoding = rules.geocoding();

const allow: AllowRule<User>[] = [
  '/styles/v1/acme/*', // glob: * = within one segment, ** = anything
  /^\/fonts\/v1\/acme\//, // RegExp: must start with ^; every alternative is matched from the start
  rules.tilesets('acme.*'), // tilesets: always the helper, never a glob such as '/v4/acme.*/**'
  { name: 'satellite-for-pro', when: (request) => request.principal.plan === 'pro' && satellite.when(request) },
  (request) => geocoding.when(request) && /^[1-5]$/.test(request.query.get('limit') ?? '5'), // numbers read strictly
];
```

- A request is allowed if any rule returns exactly `true` (or a promise of it), so a narrower rule can't restrict a broader one. Rules run in order; the first match is named in events as `rule`. `principal` is what `authorize` returned.
- A rule that throws fails closed with `500`. Rule objects take `name`, `path` and `when`.
- Tile paths can name several tilesets (`/v4/acme.roads,mapbox.satellite/…`), as GL JS requests them. A glob would also allow every other tileset your token can read; `rules.tilesets(…)` checks each one.
- Read numbers strictly, as Mapbox does: `Number('9e-1')` is `0.9`, but Mapbox reads `limit=9e-1` as `9`.
- Put access rules in `authorize` and `allow`, not in path-matching middleware in front: the handler decodes `%61cme` to `acme` before its checks.
- `/map-sessions/v1`, the per-map billing report, is forwarded for any signed-in user without a rule. Account APIs (`/tokens`, `/uploads`, …) are always blocked. Path and query rules: [SECURITY.md](https://github.com/cambeyer/mapbox-secure/blob/main/SECURITY.md#paths).

## Browser client

`secureMapbox(mapboxgl, options?)` from `mapbox-secure/client`. Call it once, in the browser, before creating any map.

- Pass GL JS's default export (`import mapboxgl from 'mapbox-gl'`, or the `mapboxgl` script-tag global).
- The `mapbox-gl/esm` module works too, but `import * as` adds about 46 KB to your bundle. Pass an object of named imports instead: `{ version, setAccessToken, setBaseApiUrl, getDracoUrl, setDracoUrl, … }`.

It returns:

| Member                | Description                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `transformRequest`    | Pass it to every map. Required: it moves the token and `sku` into headers and reports each map load to Mapbox.      |
| `fetch(input, init?)` | A `fetch` for plugins and your own API calls. Sends `api.mapbox.com` URLs through the endpoint (see below).         |
| `ready`               | Settles with the first token: resolves on success (at once in cookie mode), rejects on failure or `stop()`.         |
| `reset()`             | Forgets the token, aborts `getToken` calls in flight and fetches a new one. Use it when the signed-in user changes. |
| `refreshToken()`      | Fetches a new token now (another one after any refresh already under way).                                          |
| `stop()`              | Stops refreshing and forgets the token, on logout or unmount. Final: recreate the instance and its maps afterwards. |
| `baseUrl`             | The resolved endpoint URL, for example `https://app.example.com/mapbox`.                                            |

In cookie mode a signed-out user's map requests get `401`, and GL JS doesn't retry them. Show a sign-in prompt once, and create the map again after sign-in:

```ts
map.on('error', (event) => {
  if ((event.error as { status?: number }).status === 401) showSignInOnce();
});
```

To combine with your own `transformRequest`, call `secure.transformRequest(url, resourceType, options)` first and add your headers to its result ([example](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md#your-own-transformrequest)).

### React

Create the instance in `useEffect` and `stop()` it on unmount, or load the map component with `next/dynamic` and `{ ssr: false }` as in the [Next.js files](#nextjs-app-router). A complete `useEffect` component: [docs/frameworks.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md#react).

With react-map-gl, don't pass `mapboxAccessToken` or `baseApiUrl`, and make sure no `MapboxAccessToken` or `REACT_APP_MAPBOX_ACCESS_TOKEN` variable is bundled and the page URL has no `access_token=`. react-map-gl turns any of those into a real token in the page, and `baseApiUrl` overrides the endpoint. It reads `transformRequest` once, when the map mounts.

### Calling Mapbox APIs and plugins

Allow the API on the server (`rules.geocoding()`, `rules.searchBox(…)`, …), then call it with `secure.fetch`. It sends `https://api.mapbox.com/…` URLs and URLs under `secure.baseUrl` to the endpoint: it drops `access_token`, waits for a fresh token (honouring `init.signal`) and adds the token header in token mode. Strings, `URL`s and `Request`s are treated alike, and everything else goes on to `fetch` untouched, so it may replace `globalThis.fetch`, even alongside other instances or instrumentation that wraps `fetch`. A wrapper that calls `secure.fetch` must be installed after `mapbox-secure/client` is imported (otherwise its requests fail with an error that says so), and should pass `init` on unchanged. Libraries that keep the `fetch` they saw when imported (search-js-core) need it passed in explicitly, as below.

```ts
const response = await secure.fetch(`https://api.mapbox.com/search/geocode/v6/forward?q=${encodeURIComponent(query)}`, {
  signal: AbortSignal.timeout(10_000),
});
```

| Client                                    | Setup                                                                                                                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@mapbox/search-js-core`                  | `rules.searchBox({ sessionOnly: true })`; in the browser `polyfillFetch({ fetch: secure.fetch, AbortController }, true)`, then `new SearchBoxCore({ accessToken: PLACEHOLDER_TOKEN })`.     |
| `@mapbox/mapbox-gl-geocoder` (mapbox-sdk) | `new MapboxGeocoder({ accessToken: PLACEHOLDER_TOKEN, origin: secure.baseUrl, mapboxgl: mapboxgl as unknown as typeof import('mapbox-gl') })`. Cookie mode only.                            |
| `@mapbox/mapbox-gl-directions`            | `` api: `${secure.baseUrl}/directions/v5/` ``. It uses XHR, so cookie mode only.                                                                                                            |
| `@mapbox/mapbox-gl-draw`                  | Nothing: it makes no Mapbox requests.                                                                                                                                                       |
| Static Images                             | ``<img src={`${secure.baseUrl}/styles/v1/mapbox/streets-v12/static/…`}>`` with `rules.staticImages(…)`. In token mode, use `secure.fetch` and `URL.createObjectURL(await response.blob())`. |
| Custom sources                            | `mapbox://` URLs (`url: 'mapbox://mapbox.satellite'`), never `${secure.baseUrl}/v4/…` templates: GL JS adds the `sku` only to `mapbox://` URLs, and tiles without it get `403 missing-sku`. |

`PLACEHOLDER_TOKEN` comes from `mapbox-secure/client`. search-js's telemetry POST to `api.mapbox.com/events/v2` gets a harmless `401`. Requests reach Mapbox from your server, so `proximity=ip` biases results toward your server: pass the user's coordinates instead.

### Right-to-left text and PMTiles

With GL JS's default export, `secureMapbox` loads GL JS's WebAssembly decoders, RTL text shaper (3.33+) and PMTiles plugin from `staticAssetsOrigin` (`https://api.mapbox.com`). Nothing else is needed.

- With a Content-Security-Policy, allow that origin in `connect-src` and `script-src`.
- With `mapbox-gl/esm` or `staticAssetsOrigin: false`, also mount `app.use('/mapbox-gl-js', mapboxGlAssets().middleware)`.
- On GL JS 3.26–3.32, call `mapboxgl.setRTLTextPlugin()` yourself.
- Details: [docs/frameworks.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md#gl-js-assets-rtl-text-and-pmtiles).

## Runtimes and requirements

| Runtime                | Support                                                                                            |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| Node.js 22.23.5+       | Yes: HTTP/2, falling back to HTTP/1.1. Earlier 22.x releases have HTTP/2 bugs that crash or stall. |
| Bun                    | Yes                                                                                                |
| Deno                   | Yes. `--unstable-no-legacy-abort` silences a notice Deno prints when `request.signal` is read.     |
| Cloudflare Workers     | Yes, with the `nodejs_compat` flag; HTTP/1.1 to Mapbox                                             |
| AWS Lambda             | Yes, via `serverless-http` with `middleware`                                                       |
| Vercel or Next.js Edge | No: use the Node.js runtime                                                                        |

- **Browser:** Mapbox GL JS 3.26 or later (tested with 3.37), on any browser GL JS supports. Older versions are refused with a clear error.
- **Modules:** the package is ESM, fully typed (the server types need `@types/node`), with no runtime dependencies; `require()` works too. Importing `mapbox-secure` (the server entry) in browser or Edge code throws a message that points to `mapbox-secure/client`.
- **TypeScript:** 5.0 or later. In a CommonJS project, use `"module": "commonjs"`, `"nodenext"` (TypeScript 5.8+) or `"node20"` (5.9+); `node16` can't load ES modules.
- **Jest:** use its ESM mode (`node --experimental-vm-modules`) with `@jest-environment node` for server tests (its jsdom environment loads the browser build), or use Vitest.

## Troubleshooting

With no `onEvent`, and with `NODE_ENV` unset or `development`, denials and errors are logged with `console.warn` (the first 100 per process, then one notice to pass `onEvent`), as `mapbox-secure: GET /path → status message`.

| Status and reason            | Likely cause and fix                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401 unauthenticated`        | `authorize` found no user. Mount the handler after your auth middleware, on the same origin, and check the cookie's `Path` and `SameSite`. Token mode: call `tokens.verify(request.clientToken)` with the same `secret` on every instance; cross-origin, let CORS allow the token header.                            |
| `401`, transformRequest      | "the request did not go through transformRequest": a map was created without `transformRequest: secure.transformRequest`. The server also warns once (`MAPBOX_SECURE_TRANSFORM_REQUEST`).                                                                                                                            |
| `403 not-allowlisted`        | The allowlist doesn't cover the path. The message names a helper that would; or use `allowlistMode: 'report'`.                                                                                                                                                                                                       |
| `403 missing-sku`            | A tile without GL JS's `sku` ("missing sku") or with a malformed one ("invalid sku"). Use `mapbox://` URLs for custom sources. `requireSku: false` only if you fetch tiles yourself.                                                                                                                                 |
| `400 missing-sku`            | `/map-sessions/v1` without a `sku`.                                                                                                                                                                                                                                                                                  |
| `403 cross-site`             | The page is on another origin than the endpoint, or another localhost port. Share an origin (Vite `server.proxy`), or set `allowedFetchSites` ([another origin](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md#serving-maps-to-another-origin)).                                             |
| `403 blocked-path`           | An account API (`/tokens`, `/uploads`, …). Never forwarded.                                                                                                                                                                                                                                                          |
| `400 invalid-path`           | An ambiguous path or query: `//`, a raw `\`, a `.` or `..` segment (even encoded; `handleRequest` gets them already resolved), `%00`, a bad `%` escape, `#`, a repeated or bracketed query parameter, over 200 parameters. See [SECURITY.md](https://github.com/cambeyer/mapbox-secure/blob/main/SECURITY.md#paths). |
| `404` "set basePath: …"      | The handler is mounted elsewhere than `basePath`. Set `basePath` to the path in the message, and the client's `baseUrl` to match. Express passes such requests on (`Cannot GET`) and warns once (`MAPBOX_SECURE_MOUNT`).                                                                                             |
| `404` "serves paths under …" | The path isn't under `basePath` and names no Mapbox API. Check the mount and the client's `baseUrl`.                                                                                                                                                                                                                 |
| `405 method-not-allowed`     | Only `GET` and `HEAD` are supported.                                                                                                                                                                                                                                                                                 |
| `403` in `completed`         | Mapbox refused your token for this request. Check its scopes, and set `referer` if it has URL restrictions.                                                                                                                                                                                                          |
| `502`, token refused         | "Mapbox refused the server's access token": Mapbox answered `401`, so the server's `accessToken` is mistyped, revoked or rotated.                                                                                                                                                                                    |
| `502` / `504`                | Mapbox was unreachable, redirected, misbehaved, or was slow. The `error` event has the details.                                                                                                                                                                                                                      |
| `429`                        | Your own rate limiter (mapbox-secure has none) or Mapbox's account limits. The `completed` event's status tells them apart.                                                                                                                                                                                          |

| Message                                                    | Fix                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secureMapbox() ran outside the browser`                   | Called during server rendering. Call it in `useEffect`, or in a component loaded with `next/dynamic` and `{ ssr: false }`.                                                                                                                                                                                                      |
| `mapbox-secure: this is the server entry`                  | Browser or Edge code imported `mapbox-secure`. In the browser, import from `mapbox-secure/client`; on the server, use the Node.js runtime.                                                                                                                                                                                      |
| `` `accessToken` … is required `` in `next build`          | The handler is created when the route loads. Create it on the first request, as in the [Next.js files](#nextjs-app-router).                                                                                                                                                                                                     |
| ``createClientTokens() needs a `secret` `` in `next build` | The same, for `createClientTokens`: create it lazily.                                                                                                                                                                                                                                                                           |
| `export const runtime` build error (Next.js 16.5)          | Delete the line. Route handlers run on Node.js by default.                                                                                                                                                                                                                                                                      |
| `could not get a token`                                    | `getToken` is failing or hanging (blank map in token mode). The first failure rejects `secure.ready`. Pass `onTokenError` to handle it.                                                                                                                                                                                         |
| `getToken() ignores its signal`                            | Pass `signal` on to `fetch` in `getToken`: stuck calls hold connections, and after four the client stops calling it.                                                                                                                                                                                                            |
| `getToken() returned a Response`                           | Return `await response.json()` or a token string.                                                                                                                                                                                                                                                                               |
| `An API access token is required to use Mapbox GL`         | A map was created before `secureMapbox()` ran.                                                                                                                                                                                                                                                                                  |
| `could not configure Mapbox GL JS`                         | Pass `mapbox-gl`'s default export or the `mapbox-gl/esm` module.                                                                                                                                                                                                                                                                |
| `Mapbox GL JS … is not supported`                          | Upgrade to GL JS 3.26 or later.                                                                                                                                                                                                                                                                                                 |
| `TokenInBodyError` and similar `error` events              | "access token appeared in a binary response", "Data after the end of the compressed body", "Compressed data stopped producing output": Mapbox sent a bad tile. The response was aborted, so nothing leaked. See [body safety errors](https://github.com/cambeyer/mapbox-secure/blob/main/docs/internals.md#body-safety-errors). |
| Content-Security-Policy errors                             | Map traffic is covered by `connect-src 'self'`. GL JS also needs `script-src 'wasm-unsafe-eval'`, `worker-src blob:` (`'self'` for the `mapbox-gl/esm` and CSP builds), `child-src blob:`, `img-src data: blob:`, and `https://api.mapbox.com` in `connect-src` and `script-src`.                                               |
| Arabic or Hebrew labels missing                            | With `mapbox-gl/esm` or `staticAssetsOrigin: false`, mount `mapboxGlAssets()`. On GL JS 3.26–3.32, call `mapboxgl.setRTLTextPlugin()`.                                                                                                                                                                                          |
| Next.js: garbled tiles or JSON parse errors                | Something set `uncompressed: false` under Next.js, which drops `Content-Encoding`. Remove it.                                                                                                                                                                                                                                   |

## Integration checklist (for humans and AI coding agents)

Point your coding agent at this section. Do the steps in order; each ends with a check.

1. **Find the server's notion of "signed in"**: a session (`req.session.user`), Passport (`req.user`), JWT middleware, Auth.js `auth()`, … `authorize` must return a truthy value **only** for signed-in users. Never `() => true` in production.
2. **Add the handler.**
   - Take `accessToken` from a server-only variable such as `MAPBOX_ACCESS_TOKEN`, never one prefixed `NEXT_PUBLIC_`, `VITE_` or `REACT_APP_`.
   - Mount it on the **same origin** as the app at `/mapbox` (or set `basePath` and `baseUrl` alike), after the auth middleware and before any SPA catch-all. No CORS unless the map page is on another origin.
   - In development, route `/mapbox` through the dev server (Vite `server.proxy`).
   - Next.js: copy the [three files](#nextjs-app-router) as they are, with no `export const runtime`. Other frameworks: [docs/frameworks.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md).
3. **Pick the mode.** A session cookie on the app's origin means cookie mode. An `Authorization` header on API calls means [per-user token mode](#per-user-token-mode), with an authenticated `GET /api/mapbox-token`. Create `createClientTokens` lazily in Next.js.
4. **Wire the client.**
   - Call `secureMapbox(mapboxgl, …)` once, in the browser, before any map. Next.js: in a module loaded with `next/dynamic` and `{ ssr: false }`, or in `useEffect`.
   - Pass `transformRequest: secure.transformRequest` to every map.
   - Remove every `mapboxgl.accessToken = …`, map `accessToken` option and react-map-gl `mapboxAccessToken` prop.
   - Route other Mapbox clients (geocoder, search, directions, Static Images, any `api.mapbox.com` URL) through `secure.fetch` or the setups in [Calling Mapbox APIs](#calling-mapbox-apis-and-plugins).
   - Call `secure.reset()` when the signed-in user changes.
5. **Set the allowlist.** Start with `rules.mapRendering()`. To narrow it, use `allowlistMode: 'report'`, use the app, log events with `allowlisted === false`, and write `rules.styles(…)`, `rules.tilesets(…)`, `rules.fonts()` and `rules.models()`. Add API helpers only for APIs the app calls. Then remove `allowlistMode: 'report'`.
6. **Log** `denied` and `error` events through `onEvent` (this also turns off the built-in `console.warn` log). Add a rate limiter in front only if you need hard per-user caps ([docs/frameworks.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md#rate-limiting)).
7. **Verify:**
   - `curl -i https://your-app/mapbox/styles/v1/mapbox/standard` without a session gives `401`.
   - With a session cookie (token mode: `-H 'x-mapbox-secure-token: <token from /api/mapbox-token>'`) it gives `200`, or `403 not-allowlisted` if Standard isn't allowed.
   - With a session, `/mapbox/geocoding/v5/mapbox.places/x.json` gives `403`, unless you allowed geocoding.
   - Loading a map makes exactly one `/mapbox/map-sessions/v1?sku=…` request (`200`), seen as a `completed` event with `rule: 'map-sessions'`. If it's missing, that map isn't using `transformRequest`.
   - In the Network tab, every Mapbox request goes to `/mapbox/…` on your origin, except the GL JS script and its decoders and plugins.
   - The built client contains no real token: `grep -rnoE 'pk\.ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+' dist/ | grep -v bWFwYm94LXNlY3VyZS` prints nothing (use your build folder, such as `build/` or `.next/static/`; the excluded string is the placeholder).
   - Next.js: `next build` succeeds without `MAPBOX_ACCESS_TOKEN` set.
8. **Rotate the old Mapbox token**, which was public, and keep the new one server-side only.

## Configuration reference

Every factory checks its options when called: an unknown name (such as a misspelt `basepath`) throws, and `null` means the same as leaving an option out (for JavaScript callers; the types use `undefined`).

### `createMapboxHandler(options)`

| Option              | Default                           | Description                                                                                                                                                                                     |
| ------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessToken`       | **required**                      | Your real Mapbox token. Use a dedicated `pk.` token with only the scopes your map needs (an `sk.` token gets a warning).                                                                        |
| `authorize`         | **required**                      | `(request) => principal \| false`, may be async. Truthy allows and becomes `request.principal`; falsy answers `401`; throwing, `500`. Runs on every tile: keep it cheap.                        |
| `allow`             | **required**                      | Array of [rules](#allowlist).                                                                                                                                                                   |
| `basePath`          | `'/mapbox'` (`DEFAULT_BASE_PATH`) | The full path your server receives for the endpoint, written literally. See [mount path](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md#mount-path).                    |
| `allowlistMode`     | `'enforce'`                       | `'report'` forwards non-allowlisted requests and flags them in events.                                                                                                                          |
| `requireSku`        | `true`                            | Refuse tile requests without GL JS's `sku`, which would bill per request. See [docs/billing.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/billing.md).                           |
| `allowedFetchSites` | `['same-origin', 'none']`         | `Sec-Fetch-Site` values to accept. Requests without the header (non-browser clients) are judged by `authorize` alone.                                                                           |
| `upstream`          | `'https://api.mapbox.com'`        | Mapbox API origin, e.g. `https://api.mapbox.cn`. Must be https for Mapbox's own hosts.                                                                                                          |
| `referer`           | none                              | `Referer` to send upstream, if your token has URL restrictions.                                                                                                                                 |
| `http2`             | `true` for https                  | Pooled HTTP/2 to Mapbox, falling back to HTTP/1.1. Can't be `true` together with `agent`.                                                                                                       |
| `timeoutMs`         | `15000`                           | Give up when nothing moves for this long (`504` before a response); a browser that is behind gets four times as long. Also sets connect and health-check timing. 1–2147483647.                  |
| `agent`             | none                              | An `https.Agent` (or tunnelling agent such as `HttpsProxyAgent`) for an outbound gateway. Implies HTTP/1.1.                                                                                     |
| `onEvent`           | none                              | Called with one event per request; may be async; errors are ignored. Without it, and with `NODE_ENV` unset or `development`, denials and errors are logged with `console.warn` (the first 100). |

The handler-level extras `{ context, ip, uncompressed }` for `handleNode` and `handleRequest` are described in [docs/frameworks.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md#the-three-handlers).

### Request object (`authorize`, rules, events)

| Field         | Description                                                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `method`      | `GET` or `HEAD` (others get `405` before `authorize`; their `denied` event shows the real method).                               |
| `path`        | Mapbox API path as forwarded, e.g. `/styles/v1/mapbox/standard`. Encoded letters and digits are decoded; `%2F` stays encoded.    |
| `query`       | `URLSearchParams` without `access_token` and `sku`. Read-only: changing it doesn't change what is forwarded.                     |
| `headers`     | Incoming request `Headers`. Read-only.                                                                                           |
| `clientToken` | The per-user token the browser sent (`undefined` in cookie mode).                                                                |
| `sku`         | GL JS's billing session id, if present.                                                                                          |
| `ip`          | The `ip` you passed, else Express's `req.ip`, else the socket address. `handleRequest` has none unless you pass `ip`.            |
| `context`     | Your framework's request (Express `req`, Fastify `request`, web `Request`, …).                                                   |
| `signal`      | `AbortSignal` that fires if the browser cancels. Pass it to slow work in `authorize` or rules.                                   |
| `principal`   | What `authorize` returned. Always set in rules and `completed` events; set in other events once `authorize` allowed the request. |

### Events (`onEvent`)

One event per request. `event.request.headers`, `clientToken` and `context` carry cookies and bearer tokens, so log the fields you need rather than the whole request.

| `type`      | Fields                                                              | Notes                                                                                                                                                              |
| ----------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `completed` | `request`, `rule`, `allowlisted`, `status`, `bytes`, `durationMs`   | `status` is Mapbox's. Map-session reports have `rule: 'map-sessions'`.                                                                                             |
| `denied`    | `request`, `reason`, `status`, `durationMs`                         | `reason` is the deny reason, such as `not-allowlisted`.                                                                                                            |
| `error`     | `request`, `error`, `status`, `durationMs`, `rule?`, `allowlisted?` | `status` is Mapbox's if streaming had begun. `error` is a [scrubbed copy](https://github.com/cambeyer/mapbox-secure/blob/main/docs/internals.md#errors-in-events). |
| `cancelled` | `request`, `stage`, `bytes`, `durationMs`, `rule?`, `allowlisted?`  | The browser left or stopped reading. Never counted as an error.                                                                                                    |

```ts
onEvent: (event) => {
  if (event.type === 'completed') metrics.increment('mapbox', { user: event.request.principal.id, status: event.status });
  if (event.type === 'denied' || event.type === 'error') logger.warn({ type: event.type, path: event.request.path });
},
```

- Deny reasons: `method-not-allowed`, `cross-site`, `invalid-path`, `blocked-path`, `unauthenticated`, `not-allowlisted`, `missing-sku`. Cancel stages: `authorizing`, `awaiting-upstream`, `streaming`.
- `rule` and `allowlisted` are set on `cancelled` and `error` once the allowlist was checked. On `cancelled`, `denied` and `error`, `request.principal` is set once `authorize` allowed the request (type `ReportedRequestInfo`).

### `createClientTokens(options)`

| Option             | Default      | Description                                                                                         |
| ------------------ | ------------ | --------------------------------------------------------------------------------------------------- |
| `secret`           | **required** | 32+ characters, or an array for rotation (the first signs, all verify). Must not be a Mapbox token. |
| `ttlSeconds`       | `900`        | Token lifetime in seconds, 10 to 86400 (a day).                                                     |
| `clockSkewSeconds` | `30`         | Tolerance when checking `iat` and `exp`. Keep it at least 15 plus your servers' clock drift.        |

Returns `{ issue(claims, { ttlSeconds? }), verify(token) }`. `issue` needs a string `sub`, refuses tokens over 2048 characters, and returns `{ token, expiresAt }` (epoch ms). `verify` returns the claims with `iat` and `exp`, or `null`, and never throws.

### `secureMapbox(mapboxgl, options)`

| Option               | Default                        | Description                                                                                                                                                                                               |
| -------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`            | `'/mapbox'`                    | Where the handler is mounted: a path on this origin, or an absolute URL (required outside the browser).                                                                                                   |
| `getToken`           | none                           | `({ signal }) => Promise<string \| { token, expiresAt? }>`. Enables per-user token mode. Return a new token each time; pass `signal` to `fetch`. `expiresAt`: epoch ms, a zoned date string, or a `Date`. |
| `tokenTimeoutMs`     | `15000`                        | How long one `getToken` call may take before it is abandoned (its `signal` aborts) and retried.                                                                                                           |
| `onTokenError`       | `console.warn` once per outage | Called once for each failed background attempt. The first attempt rejects `ready` instead; a failed `refreshToken()` rejects that call.                                                                   |
| `staticAssetsOrigin` | `'https://api.mapbox.com'`     | Where GL JS's public decoders load from, and with the default export its RTL shaper and PMTiles plugin. `false` leaves them on the endpoint's origin under `/mapbox-gl-js/`.                              |

Other exports: `mapboxGlAssets({ cdn, basePath })` (see [RTL text](#right-to-left-text-and-pmtiles)), `TOKEN_HEADER`, `SKU_HEADER`, `PLACEHOLDER_TOKEN`, `DEFAULT_BASE_PATH`, the error classes `TokenInBodyError`, `TrailingDataError`, `UnproductiveBodyError` and `OversizedBodyError`, and the TypeScript types.

## Security summary

- **No usable token in the browser:** a placeholder in cookie mode, or a short-lived HMAC-signed per-user token that only your server accepts.
- **Every request is authorized** by your `authorize`, then checked against a default-deny allowlist. Account APIs are always blocked. Only `GET` and `HEAD` are forwarded.
- **Your users' credentials stay home:** only an exact allowlist of request headers reaches Mapbox, never cookies or `Authorization`.
- **Token echoes are scrubbed** from every body and header, in every compression format. A compressed tile containing the token is aborted before any of it is released.
- **No shared caching:** forwarded content is `Cache-Control: private` and sandboxed with a `Content-Security-Policy`.
- **Other sites can't load your maps** through your users' browsers: other `Sec-Fetch-Site` values are refused.
- **Failures fail closed** with `401`, `403`, `500`, `502` or `504`, and never take the process down.

Configure your monitoring (OpenTelemetry and other HTTP instrumentation) to redact the `access_token` query parameter: Mapbox only accepts the token in the URL. The full threat table, path rules and reporting address are in [SECURITY.md](https://github.com/cambeyer/mapbox-secure/blob/main/SECURITY.md).

## More docs

| Document                                                                                       | Covers                                                                               |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [docs/frameworks.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/frameworks.md)   | Every framework recipe, mount paths, nginx, other origins, RTL assets, rate limiting |
| [docs/tokens.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/tokens.md)           | Per-user token refresh, outages, clocks, transport, claims, switching users          |
| [docs/billing.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/billing.md)         | Map loads, `sku`, session reporting, caching and Mapbox's terms                      |
| [docs/internals.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/internals.md)     | Cancellation, streaming, scrubbing, HTTP/2 pooling, fallback, a Node bug             |
| [docs/development.md](https://github.com/cambeyer/mapbox-secure/blob/main/docs/development.md) | The example app, tests and build                                                     |
| [SECURITY.md](https://github.com/cambeyer/mapbox-secure/blob/main/SECURITY.md)                 | Threat model, path and header rules, reporting a vulnerability                       |

## License

[MIT](LICENSE)
