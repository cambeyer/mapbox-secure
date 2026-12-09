# Billing, map sessions and caching

How mapbox-secure keeps Mapbox billing your maps per map load, and how it marks responses for caching. Back to the [README](https://github.com/cambeyer/mapbox-secure#readme).

## Map loads and the `sku`

Mapbox bills GL JS by **map load**. A map load covers unlimited tiles for up to 12 hours. GL JS ties tile requests to it with a per-map `sku` parameter.

Normally GL JS also calls `/map-sessions/v1` to register the session. **GL JS skips that call whenever `baseApiUrl` is not `api.mapbox.com`**, which is the case when it points at your server.

mapbox-secure restores that call, without keeping any state on the server.

### Session reporting

- **When.** The browser helper calls `/map-sessions/v1` on your endpoint once for each new `sku`: once per map, and again every 12 hours for a map left open longer, when GL JS starts a new session.
- **Retries.** If a report fails, for example with `401` while the user is signed out, it is retried with the map's next requests, at most every 2 seconds, until Mapbox accepts it.
- **No double counting.** A map that moves to a new `secureMapbox` instance with the same `baseUrl` (after logout and login, say) isn't reported again.
- **Maps without Mapbox tiles.** GL JS adds the `sku` only to Mapbox tile requests. A map that loads no Mapbox tiles (only your own GeoJSON, for example) isn't reported at all.
- **Forwarding.** Your server forwards the report with your real token. Mapbox accepts these reports with HTTP 200 (verified against the live API).
- **Who may report.** `/map-sessions/v1` is the one path not subject to the allowlist: it is forwarded for any signed-in user. A user sending extra reports costs what reloading the page would. A report without a `sku` gets `400 missing-sku`.

### Timing

The report goes out with the map's first tile request. GL JS itself reports a little later, once the map has finished its first full render. So a map removed within a fraction of a second of loading tiles is counted here but not by GL JS.

### Counting map loads per user

Each report appears as a `completed` event with `rule: 'map-sessions'`.

### `requireSku`

`requireSku` (default `true`) refuses tile requests that lack a valid `sku` with `403 missing-sku`, because those would be billed per request. The message says whether the `sku` was missing or invalid.

- For custom sources, use `mapbox://` URLs (`url: 'mapbox://mapbox.satellite'`, or `tiles: ['mapbox://tiles/acme.roads/{z}/{x}/{y}.vector.pbf']`), not `${secure.baseUrl}/v4/…` templates. GL JS adds its `sku` only to `mapbox://` URLs.
- Set `requireSku: false` only if you knowingly fetch tiles yourself.

### Checking

Watch your [Statistics page](https://console.mapbox.com/account/statistics/) after you deploy to confirm map loads look as expected.

If you don't use `secureMapbox`, make the same `/map-sessions/v1?sku=…` call yourself once per map.

### Per-request APIs

Some APIs are billed per request rather than per session. The allowlist helpers say which:

- Static Images (`rules.staticImages`) and Static Tiles (`rules.staticTiles`) are billed per request.
- `rules.searchBox()` allows `forward`, `category` and `reverse`, which are billed per request. `rules.searchBox({ sessionOnly: true })` allows only `suggest` and `retrieve`, which are billed per session.
- `rules.autofill()` covers Address Autofill `suggest` and `retrieve`, billed per session.
- `rules.geocoding()` excludes Permanent Geocoding (`mapbox.places-permanent`, v6 `permanent=true`), which has no free tier, and batch geocoding.

## Caching and Mapbox's terms

The Product Terms only allow map content to be cached on the end user's device. mapbox-secure never caches. Check your own agreement with Mapbox for how you serve its content.

### Successful responses

Every response it forwards with content is marked `Cache-Control: private`, so a CDN can't serve authenticated map content to anyone. Freshness:

- Mapbox's `max-age` is kept.
- Or its `Expires`, converted to a `max-age`.
- Or, for a successful response with only `Last-Modified`, the browser's usual 10% heuristic, as a `max-age`.
- `Age` is passed on.
- At most 30 days of freshness are left.
- An `Expires` or `Last-Modified` that isn't a valid HTTP date counts as already expired.
- `stale-while-revalidate` and `stale-if-error` are kept, but capped at 30 days too.

A `304` from Mapbox without `Cache-Control`, or with one that gives no freshness, is passed on without `Cache-Control` or `Age`, so the browser keeps the headers it stored.

### Error responses

Error responses (status 400 and up) are sent `private, no-cache`, or `private, no-store` when Mapbox says `no-store`. So fixing your token's scopes takes effect at once, instead of after Mapbox's error `max-age`. A `416` the endpoint makes itself, for a range past the end, is `no-store`. The endpoint's own JSON errors (`401`, `403`, …) are `no-store`.

### What stays in the browser

Responses may be cached in the user's own browser: Mapbox's freshness, at most 30 days from when it arrives, plus Mapbox's short `stale-while-revalidate` and `stale-if-error` windows. So map data a user already loaded stays viewable on that device after sign-out.

### The browser cache across page loads

`transformRequest` moves the token and the per-map `sku` out of URLs into headers, so the browser can cache tiles across page loads and token refreshes. Raster-array tiles are the exception: GL JS needs both in their URL, so the browser cache misses on each new map load.
