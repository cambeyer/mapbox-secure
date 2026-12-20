# Framework recipes and mounting

Every recipe, with the details that don't fit in the README. Back to the [README](https://github.com/cambeyer/mapbox-secure#get-started).

## Contents

- [The three handlers](#the-three-handlers)
- [Mount path](#mount-path)
- [Express and Connect](#express-and-connect)
- [Fastify](#fastify)
- [Next.js (App Router)](#nextjs-app-router)
- [Hono](#hono)
- [Koa](#koa)
- [NestJS](#nestjs)
- [Plain `node:http`](#plain-nodehttp)
- [React](#react)
- [Bun, Deno, Cloudflare Workers and AWS Lambda](#bun-deno-cloudflare-workers-and-aws-lambda)
- [Behind nginx or another reverse proxy](#behind-nginx-or-another-reverse-proxy)
- [Serving maps to another origin](#serving-maps-to-another-origin)
- [GL JS assets: RTL text and PMTiles](#gl-js-assets-rtl-text-and-pmtiles)
- [Rate limiting](#rate-limiting)

## The three handlers

`createMapboxHandler()` returns three equivalent handlers:

| Handler                                                        | For                                                                                    |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `middleware(request, response, next?)`                         | Express, Connect (and Vite's dev server), plain `node:http` or `node:http2`            |
| `handleNode(request, response, { context, ip, uncompressed })` | Frameworks that expose raw Node objects (Fastify, Koa, NestJS)                         |
| `handleRequest(request, { context, ip, uncompressed })`        | Web-standard `Request` → `Response` (Next.js route handlers, Hono, Bun, Deno, Workers) |

- `context` becomes `request.context` in your hooks. It defaults to the Node request or web `Request`. In the recipes below, `mapbox` is your `createMapboxHandler({ … })` result, and `request.context` is that framework's request (for example Hono's `Context` or Koa's `ctx`).
- `ip` becomes `request.ip`. It defaults to Express's `req.ip`, then the socket address. `handleRequest` has none unless you pass it.
- `uncompressed: true` sends bodies uncompressed, for hosts that strip `Content-Encoding` from responses. It defaults to `true` in `handleRequest` under Next.js (when `process.env.NEXT_RUNTIME` is set), else `false`. An explicit `uncompressed: false` wins.
- **Keep `authorize` cheap.** It runs on every tile, so use a session lookup you already have. With express-session, avoid `rolling`/`resave` writes on every request.

## Mount path

The handler answers only under `basePath` (default `/mapbox`), and the client's `baseUrl` must point at the same path.

- **Express and Connect.** `app.use('/mapbox', …)` works as is. So does `app.use(mapbox.middleware)` at the root, which passes other routes through.
- **Anywhere else**, set both, for example `basePath: '/api/mapbox'` and `baseUrl: '/api/mapbox'`.
- `basePath` is the full path your server receives, written literally (no `*` or `:param` route patterns), even when a parent mount such as `app.use('/api', router)` strips part of it.
- Under `koa-mount`, which hides its prefix, set `basePath: '/'`.
- Under Connect or Vite, middleware that rewrites `req.url` before the handler must update `req.originalUrl` too.
- Behind a reverse proxy that strips a prefix (the public `/api/mapbox/…` arrives as `/mapbox/…`), keep `basePath: '/mapbox'` and set the client's `baseUrl` to the public `'/api/mapbox'`.

On a mismatch:

- `middleware` passes the request on to your other routes (in Express, usually ending in its own `Cannot GET` 404). Once per process, it warns (`MAPBOX_SECURE_MOUNT`) when the path it passed on contains a version-qualified Mapbox API root (such as `/styles/v1/`), and names the `basePath` to set.
- The other handlers answer `404` with a message that names the fix, for example `Not found: received "/api/mapbox/styles/v1/…", but basePath is "/mapbox"; set basePath: "/api/mapbox"`.

## Express and Connect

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

Mount it after the middleware that loads the signed-in user, and before any SPA catch-all or 404 route.

With Passport and per-user tokens, declare the user's id: `declare global { namespace Express { interface User { id: string } } }`.

### Fastify with `@fastify/middie`

`fastify.use('/mapbox', mapbox.middleware)` works under `@fastify/middie`, with two catches:

- `request.context` is Node's raw request, not Fastify's, so read the signed-in user from there (or use the Fastify recipe below).
- Headers that Fastify plugins set with `reply.header()`, such as `@fastify/cors`, never reach the handler's responses. Put the `cors` package in front instead (`fastify.use('/mapbox', cors({ … }), mapbox.middleware)`), or use the Fastify recipe, which copies them.

## Fastify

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

## Next.js (App Router)

The README has [complete files](https://github.com/cambeyer/mapbox-secure#nextjs-app-router). More details:

- **No `export const runtime`.** Route handlers already run on Node.js. `export const runtime = 'nodejs'` is a build error in Next.js 16.5 with `cacheComponents` (on in new create-next-app projects). Don't use the Edge runtime: the handler needs Node.js.
- **Create handlers lazily.** `next build` loads route modules without your environment variables, so create the handler (and `createClientTokens`) on the first request.
- **Compression.** Next.js drops `Content-Encoding` from route handlers, so `handleRequest` sends bodies uncompressed under Next.js. Next.js 16 compresses JSON responses itself, but not vector tiles, so tiles are sent uncompressed (roughly twice the size). Next.js 15 compresses neither; turn on compression in your CDN or load balancer.
- **Client address.** Route handlers don't expose it, so events carry no `ip` unless you pass one from `x-forwarded-for`. Take the entry your own proxy added: the last one behind proxies that append to the header (nginx, AWS load balancers), as in `ip: request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()`, or the first one where the proxy replaces it (Vercel). Any other entry can be forged by the client.
- **`basePath` in `next.config`** (say `'/app'`): Next.js removes it before your route handler runs. Keep the handler's `basePath` at `'/mapbox'` and set the client's `baseUrl` to `'/app/mapbox'`.
- **`rewrites()`** work the other way round: the handler sees the URL from before the rewrite, so set its `basePath` to that public path.
- **`trailingSlash: true`**: Next.js answers requests that lack a trailing slash (styles, map sessions) with a `308` redirect first. They still work, at the cost of one extra round trip.
- **App-wide `headers()`** in `next.config`: keep the endpoint out of them (for example `source: '/((?!mapbox/).*)'`). Next.js applies them after the handler returns, so they would replace its `Cache-Control: private` and `Content-Security-Policy`.
- **Client components.** Mapbox GL JS and `secureMapbox` need `window`. Create the map in a client component (`'use client'`, inside `useEffect`), or load it with `next/dynamic` and `{ ssr: false }` from a client component. react-map-gl needs the `next/dynamic` route.

## Hono

On Node:

```ts
import { getConnInfo } from '@hono/node-server/conninfo';

app.on(['GET', 'HEAD'], '/mapbox/*', (context) =>
  mapbox.handleRequest(context.req.raw, { context, ip: getConnInfo(context).remote.address }),
);
```

- If you give `secureHeaders()` a `contentSecurityPolicy`, register it for your other routes only: it replaces the handler's `Content-Security-Policy`.
- `@hono/node-server` prints a response that fails after its headers went out (Mapbox cut it short) with `console.error`, on top of the handler's `error` event. The browser sees the connection reset either way.
- Keep `etag()` off the endpoint too: it buffers whole responses, so a browser that cancels no longer cancels the request to Mapbox.

## Koa

```ts
app.use(async (context, next) => {
  if (!context.path.startsWith('/mapbox/')) return next();
  context.respond = false;
  await mapbox.handleNode(context.req, context.res, { context, ip: context.ip });
});
```

Koa itself logs `EPIPE` and `ECONNRESET` for any streamed response a browser cancels, and a Mapbox failure after the headers went out (`headerSent: true`); the handler already reports those as `cancelled` and `error` events. To keep them out of your logs:

```ts
app.on('error', (error) => {
  if (!['EPIPE', 'ECONNRESET'].includes(error.code) && !error.headerSent) console.error(error);
});
```

## NestJS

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

- With a global prefix (`app.setGlobalPrefix('api')`), set `basePath: '/api/mapbox'` and the client's `baseUrl` to match.
- With the Fastify adapter:
  - use `@Get('*')`;
  - copy the headers Fastify plugins set (such as `app.enableCors()` on NestJS 10) with `Object.entries(response.getHeaders()).forEach(([name, value]) => { if (value !== undefined) response.raw.setHeader(name, value); })`;
  - call `mapbox.handleNode(request.raw, response.raw, { context: request, ip: request.ip })`. Passport and other guards put the user on Fastify's request, not the raw one, and `request.ip` follows Fastify's `trustProxy`.

## Plain `node:http`

```ts
http.createServer(mapbox.middleware).listen(3000); // serves /mapbox/*, 404 elsewhere
```

## React

```tsx
import mapboxgl from 'mapbox-gl';
import { secureMapbox } from 'mapbox-secure/client';
import { useEffect, useRef } from 'react';

export function MapView() {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const secure = secureMapbox(mapboxgl); // in useEffect: it throws during server rendering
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

During server rendering (Next.js, Remix) there is no page URL, so `secureMapbox` throws ("ran outside the browser"). Call it inside `useEffect`, or in a module that only loads on the client (`next/dynamic` with `{ ssr: false }`).

### react-map-gl

These rules come from react-map-gl 8.1's source:

- Don't pass `mapboxAccessToken` or `baseApiUrl`.
- Make sure no `MapboxAccessToken` or `REACT_APP_MAPBOX_ACCESS_TOKEN` environment variable is bundled, and that the page URL has no `access_token=` parameter.

react-map-gl turns a token in any of those into a per-map token, which means a real token is in your bundle or URL, where anyone can read it. A `baseApiUrl` prop overrides the endpoint `secureMapbox` set. react-map-gl reads `transformRequest` once, when the map mounts. In Next.js, load the component with `next/dynamic` and `{ ssr: false }` (see the README's Next.js files).

### Your own `transformRequest`

```ts
transformRequest: async (url, resourceType, options) => {
  const request = await secure.transformRequest(url, resourceType, options); // options carries GL JS's abort signal, when it gives one
  return url.startsWith('https://tiles.example.com/') ? { ...request, headers: { ...request.headers, 'x-api-key': key } } : request;
},
```

`transformRequest` adds the token header only to requests for the endpoint itself, whether the URL is absolute or relative to the page. In token mode, a request waits for a fresh token rather than going out with an expired one.

## Bun, Deno, Cloudflare Workers and AWS Lambda

| Runtime            | How                                                                                                                                                                                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bun                | `Bun.serve({ fetch: (request, server) => mapbox.handleRequest(request, { ip: server.requestIP(request)?.address }) })`                                                                                                                                                                                                                     |
| Deno               | `Deno.serve((request, info) => mapbox.handleRequest(request, { ip: info.remoteAddr.hostname }))`. Deno prints a legacy-abort notice whenever `request.signal` is read; `--unstable-no-legacy-abort` silences it. Keep `http2` on: over HTTP/1.1, Deno's `node:http` re-sends a cancelled request on a new connection and never cancels it. |
| Cloudflare Workers | `handleRequest` from your `fetch` handler. Needs the `nodejs_compat` flag. Workers have no HTTP/2 client, so requests to Mapbox use HTTP/1.1. The package's `workerd` export condition picks the server entry.                                                                                                                             |
| AWS Lambda         | Wrap an Express app that uses `middleware` with `serverless-http`.                                                                                                                                                                                                                                                                         |

On Workers, environment variables arrive with each request, so create the handler lazily:

```ts
import { createMapboxHandler, type MapboxHandler, rules } from 'mapbox-secure';

let mapbox: MapboxHandler | undefined;

export default {
  fetch(request: Request, env: { MAPBOX_ACCESS_TOKEN: string }) {
    mapbox ??= createMapboxHandler({
      accessToken: env.MAPBOX_ACCESS_TOKEN,
      authorize: (info) => getSessionUser(info.headers.get('cookie')) ?? false, // your own session check
      allow: [rules.mapRendering()],
    });
    return mapbox.handleRequest(request);
  },
};
```

With no `onEvent`, and with `NODE_ENV` unset or `development`, denials and errors are logged with `console.warn` (the first 100 per process). Where your runtime leaves `NODE_ENV` unset, set it (to `production`, say) or pass `onEvent`.

## Behind nginx or another reverse proxy

- Set `proxy_http_version 1.1;`. Over nginx's default HTTP/1.0, a response without a length can only end by closing the connection. So one that Mapbox cuts off looks complete to nginx, and the browser may cache it.
- Set `proxy_buffering off;` for the endpoint. Otherwise nginx reads whole responses from the handler, so a browser that stops reading is never noticed.
- If the reverse proxy strips a prefix, see [Mount path](#mount-path).

## Serving maps to another origin

If the map page and the endpoint are on different origins, for example `app.example.com` and `api.example.com`:

- Use per-user token mode, because cookies don't follow cross-origin requests.
- Allow CORS for the two headers the client sends.
- Accept that `Sec-Fetch-Site` value with `allowedFetchSites`.
- Expect a CORS preflight (`OPTIONS`) before each tile. The token header makes every tile request a non-simple one, and each tile URL is new to the browser's preflight cache.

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

Two `localhost` ports also count as `same-site`. In development, prefer your dev server's proxy setting (Vite's `server.proxy`), so the page and the endpoint share an origin and need no CORS.

## GL JS assets: RTL text and PMTiles

GL JS loads its WebAssembly decoders, its RTL text shaper (from 3.33) and the PMTiles plugin from `/mapbox-gl-js/…` at the root of the endpoint's origin, because `baseApiUrl` points there. `secureMapbox` moves them back to `staticAssetsOrigin` (`https://api.mapbox.com` by default) when you pass GL JS's default export (3.26–3.37). No token is involved in these files.

You need `mapboxGlAssets()` only:

- with the `mapbox-gl/esm` module, whose RTL and PMTiles URLs `secureMapbox` can't reach; or
- with `staticAssetsOrigin: false`.

```ts
import { mapboxGlAssets } from 'mapbox-secure';
app.use('/mapbox-gl-js', mapboxGlAssets().middleware); // 302 → https://api.mapbox.com/mapbox-gl-js/…, no token involved
```

- Elsewhere, serve it like the main handler. For example, a Next.js `app/mapbox-gl-js/[...path]/route.ts` with `const assets = mapboxGlAssets(); export const GET = (request: Request) => assets.handleRequest(request);`.
- Under a Next.js `basePath`, that route sits under the base path while GL JS asks the origin's root. Also add a `redirects()` entry `{ source: '/mapbox-gl-js/:path*', destination: 'https://api.mapbox.com/mapbox-gl-js/:path*', basePath: false, permanent: false }`.
- Behind a reverse proxy that strips a prefix, route the origin's `/mapbox-gl-js/` to your app.
- If the map page is on another origin, mount it on the endpoint's origin, behind CORS for the map page's origin: `app.use('/mapbox-gl-js', cors({ origin: 'https://app.example.com' }), mapboxGlAssets().middleware)`.
- `mapboxGlAssets({ cdn, basePath })`: `cdn` is the redirect target (default `'https://api.mapbox.com/mapbox-gl-js'`, an http(s) URL without a query), `basePath` the mount path (default `'/mapbox-gl-js'`). It answers `302` for `.js` and `.wasm` paths, `404` for anything else, and `405` for methods other than `GET` and `HEAD`.

GL JS 3.26–3.32 load no RTL shaper by themselves. Call `mapboxgl.setRTLTextPlugin()` with the plugin's URL on api.mapbox.com (react-map-gl: its `RTLTextPlugin` prop, which points there by default).

With a Content-Security-Policy, allow `https://api.mapbox.com` in `connect-src` and `script-src` for these files.

## Rate limiting

Rate limiting isn't built in: doing it properly across instances needs shared storage, and that is your infrastructure's call. If you need hard per-user caps, put your framework's rate limiter in front of the handler, keyed by user, for example [express-rate-limit](https://github.com/express-rate-limit/express-rate-limit) with a shared store. Size it generously: GL JS can request dozens of tiles a second while a user pans.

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

A `429` comes from your own rate limiter (mapbox-secure has none) or from Mapbox's account limits. The `completed` event's status tells them apart.
