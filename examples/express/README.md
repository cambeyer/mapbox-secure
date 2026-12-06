# Express example

A complete integration in two files: an Express server with sign-in, and a page with a Mapbox GL JS map.

```bash
# from the repository root
npm install
MAPBOX_ACCESS_TOKEN=pk.your-token npm run example
```

Open <http://localhost:3000> (set `PORT` to use another port), sign in with any name, and watch the server log. Every completed, cancelled, denied and billed request is printed with the user who made it.

## What to look at

| File                       | Shows                                                                                                                                                                                                                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`server.js`](server.js)   | The mapbox-secure handler mounted at `/mapbox`. `authorize` accepts either the session cookie or a per-user token. The rules are a narrow allowlist for the Standard style. Also: `onEvent` logging, the `/api/mapbox-token` endpoint for per-user token mode, and `mapboxGlAssets()` for right-to-left labels. |
| [`index.html`](index.html) | `secureMapbox(mapboxgl)` in cookie mode, or with `getToken` in per-user token mode (`/?mode=token`), and `transformRequest` passed to the map. The panel shows the token the browser actually holds: never your real one.                                                                                       |

## Things to try

- **Sign out and open the page in a new private window.** The map is refused with `401`, and Mapbox is never contacted. (A plain reload can still show map data your browser cached while you were signed in.)
- **Click "Try a blocked API".** Geocoding isn't on the allowlist, so the handler answers `403` without calling Mapbox.
- **Pan and zoom quickly.** The log shows `cancelled` lines as GL JS abandons tiles that left the screen. Each one was cut off at Mapbox at that exact moment.
- **Switch to per-user token mode.** Requests carry an `x-mapbox-secure-token` header. (This example's `authorize` accepts either the cookie or the token, so you can compare both.)
- **Open DevTools → Network.** All map traffic goes to `/mapbox/…` on this origin. GL JS's script is served from `/vendor/mapbox-gl/`, and only its WebAssembly decoders load from Mapbox's CDN. Search the responses for your token: it isn't there.
- **Set `MAPBOX_SECURE_SIGNING_SECRET`** to keep per-user tokens valid across restarts. Without it, a random secret is generated at startup.
