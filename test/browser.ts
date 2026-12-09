import { createRequire } from 'node:module';
import path from 'node:path';
import express from 'express';
import { type Browser, chromium } from 'playwright-core';
import { ignore } from './net.ts';

declare global {
  interface Window {
    mapIdle?: boolean;
    mapErrors: string[];
    mapState?: { accessToken: string; baseApiUrl: string };
    map?: {
      jumpTo: (options: { center: [number, number]; zoom: number }) => void;
      once: (event: string, listener: () => void) => void;
    };
  }
}

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');

export const serveAssets = (app: express.Express) => {
  app.use('/vendor/mapbox-gl', express.static(path.dirname(require.resolve('mapbox-gl/dist/mapbox-gl.js'))));
  app.use('/vendor/mapbox-secure', express.static(path.join(root, 'dist')));
};

export const mapPage = (mapOptions: Record<string, unknown>) => `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/vendor/mapbox-gl/mapbox-gl.css"><style>body{margin:0}#map{width:800px;height:500px}</style></head>
<body><div id="map"></div>
<script src="/vendor/mapbox-gl/mapbox-gl.js"></script>
<script type="module">
  import { secureMapbox } from '/vendor/mapbox-secure/client/index.js';
  window.mapErrors = [];
  const tokenMode = new URLSearchParams(location.search).get('mode') === 'token';
  try {
    const secure = secureMapbox(mapboxgl, tokenMode ? {
      getToken: ({ signal }) => fetch('/api/mapbox-token', { signal }).then((response) => { if (!response.ok) throw new Error('no token'); return response.json(); }),
    } : {});
    await secure.ready;
    const map = new mapboxgl.Map({ container: 'map', ...${JSON.stringify(mapOptions)}, transformRequest: secure.transformRequest });
    window.map = map;
    map.on('error', (event) => window.mapErrors.push(String(event.error?.status ?? event.error?.message)));
    map.once('idle', () => { window.mapIdle = true; });
    window.mapState = { accessToken: mapboxgl.accessToken, baseApiUrl: mapboxgl.baseApiUrl };
  } catch (error) {
    window.mapErrors.push(String(error.message));
  }
</script></body></html>`;

export const launchChrome = (): Promise<Browser | undefined> =>
  chromium
    .launch({
      ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
      args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
    })
    .catch((error: Error) => {
      if (process.env.CI) throw error;
      console.warn(`skipped: cannot launch Chrome (${error.message.split('\n')[0]})`);
      return undefined;
    });

export const openMap = async (browser: Browser, url: string, secret: string, signInUrl?: string) => {
  const page = await (await browser.newContext({ viewport: { width: 800, height: 500 } })).newPage();
  const observed = { requests: [] as { url: string; headers: Record<string, string> }[], leaks: [] as string[] };
  page.on('request', (outgoing) => {
    observed.requests.push({ url: outgoing.url(), headers: outgoing.headers() });
    if (outgoing.url().includes(secret)) observed.leaks.push(outgoing.url());
  });
  page.on('response', (incoming) =>
    incoming.body().then((body) => {
      if (body.includes(secret) || JSON.stringify(incoming.headers()).includes(secret))
        observed.leaks.push(incoming.url());
    }, ignore),
  );
  if (signInUrl) await page.goto(signInUrl);
  await page.goto(url);
  await page.waitForFunction(() => window.mapIdle || window.mapErrors.length > 0, null, { timeout: 60_000 });
  return {
    page,
    ...observed,
    errors: await page.evaluate(() => window.mapErrors),
    state: await page.evaluate(() => window.mapState),
  };
};

export const panRapidly = (
  page: import('playwright-core').Page,
  centers: [number, number][],
  zoom: number,
  pauseMs: number,
) =>
  page.evaluate(
    ({ centers, zoom, pauseMs }) =>
      centers
        .reduce(
          (previous, center) =>
            previous.then(() => {
              window.map?.jumpTo({ center, zoom });
              return new Promise<void>((resolve) => setTimeout(resolve, pauseMs));
            }),
          Promise.resolve(),
        )
        .then(() => new Promise<void>((resolve) => window.map?.once('idle', () => resolve()))),
    { centers, zoom, pauseMs },
  );
