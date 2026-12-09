# Development

Back to the [README](https://github.com/cambeyer/mapbox-secure#readme).

## Example app

```bash
git clone https://github.com/cambeyer/mapbox-secure.git && cd mapbox-secure
npm install
MAPBOX_ACCESS_TOKEN=pk.your-token npm run example
```

Open <http://localhost:3000>, sign in with any name, and switch between cookie mode and per-user token mode. The server log shows every completed, cancelled, denied and billed request ([`examples/express`](https://github.com/cambeyer/mapbox-secure/tree/main/examples/express)).

## Commands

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
