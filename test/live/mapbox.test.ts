import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Browser } from 'playwright-core';
import { createMapboxHandler, type MapboxEvent, rules } from '../../src/index.ts';
import { launchChrome, mapPage, openMap, panRapidly, serveAssets } from '../browser.ts';
import { type Server, startServer, until } from '../helpers.ts';

const token = process.env.MAPBOX_TEST_TOKEN ?? '';
const context: { app?: Server; browser?: Browser | undefined; events: MapboxEvent[] } = { events: [] };

const endpoint = createMapboxHandler({
  accessToken: token || 'pk.unused.unused',
  authorize: (info) => (info.headers.get('cookie')?.includes('sid=alice') ? { id: 'alice' } : false),
  allow: [rules.mapRendering()],
  onEvent: (event) => context.events.push(event),
});

before(async () => {
  if (!token) return;
  const app = express();
  app.get('/login', (_incoming, response) => {
    response.setHeader('set-cookie', 'sid=alice; Path=/; HttpOnly; SameSite=Lax');
    response.type('text').send('signed in');
  });
  app.use('/mapbox', endpoint.middleware);
  serveAssets(app);
  app.get('/', (incoming, response) => {
    response.type('html').send(
      mapPage({
        style: String(incoming.query.style),
        center: [-73.9857, 40.7484],
        zoom: 15.5,
        pitch: 55,
        bearing: -20,
      }),
    );
  });
  context.app = await startServer(app);
  context.browser = await launchChrome();
});

after(async () => {
  await context.browser?.close();
  await context.app?.close();
});

describe('live against api.mapbox.com (set MAPBOX_TEST_TOKEN)', {
  timeout: 180_000,
  skip: !token && 'MAPBOX_TEST_TOKEN not set',
}, () => {
  it('scrubs the token Mapbox echoes in TileJSON', async () => {
    const response = await endpoint.handleRequest(
      new Request('https://app.example.com/mapbox/v4/mapbox.mapbox-streets-v8.json?secure', {
        headers: { cookie: 'sid=alice' },
      }),
    );
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(body, /"tiles":\["https:[^"]+access_token=pk\.x+\.x+"/);
    assert.ok(!body.includes(token));
  });

  it('cancels in-flight tiles cleanly while panning rapidly', async (test) => {
    if (!context.browser) return test.skip('Chrome not available');
    const base = context.app?.url ?? '';
    const result = await openMap(
      context.browser,
      `${base}/?style=mapbox://styles/mapbox/streets-v12`,
      token,
      `${base}/login`,
    );
    context.events.length = 0;
    await panRapidly(
      result.page,
      [
        [-122.42, 37.77],
        [-0.12, 51.5],
        [139.69, 35.68],
        [2.35, 48.86],
        [-58.38, -34.6],
        [151.21, -33.87],
        [-73.98, 40.75],
      ],
      13,
      40,
    );
    const counts = Object.fromEntries(
      Object.entries(Object.groupBy(context.events, (event) => event.type)).map(([type, events]) => [
        type,
        events?.length ?? 0,
      ]),
    );
    test.diagnostic(`events while panning: ${JSON.stringify(counts)}`);
    assert.ok((counts.completed ?? 0) > 10);
    assert.deepEqual(
      context.events.filter((event) => event.type === 'error' || event.type === 'denied'),
      [],
    );
    assert.deepEqual(await result.page.evaluate(() => window.mapErrors), []);
    assert.deepEqual(result.leaks, []);
    await result.page.context().close();
  });

  ['mapbox/streets-v12', 'mapbox/standard'].forEach((styleId) => {
    it(`renders ${styleId} entirely through mapbox-secure`, async (test) => {
      if (!context.browser) return test.skip('Chrome not available');
      context.events.length = 0;
      const base = context.app?.url ?? '';
      const result = await openMap(
        context.browser,
        `${base}/?style=mapbox://styles/${styleId}`,
        token,
        `${base}/login`,
      );
      await until(
        () => context.events.some((event) => event.type === 'completed' && event.request.path === '/map-sessions/v1'),
        10_000,
      );
      const served = context.events.filter((event) => event.type === 'completed');
      assert.deepEqual(result.errors, []);
      assert.ok(served.length > 10);
      assert.deepEqual(
        served.filter((event) => event.status >= 400).map((event) => `${event.status} ${event.request.path}`),
        [],
      );
      assert.deepEqual(
        context.events.filter((event) => event.type === 'denied' || event.type === 'error'),
        [],
      );
      assert.deepEqual(
        context.events.flatMap((event) =>
          event.type === 'completed' && event.request.path === '/map-sessions/v1' ? [event.status] : [],
        ),
        [200],
        'the browser helper reported the map session exactly once, and Mapbox accepted it',
      );
      assert.deepEqual(
        result.requests
          .map((outgoing) => outgoing.url)
          .filter(
            (url) =>
              !url.startsWith(base) &&
              !/^(?:data|blob):/.test(url) &&
              !url.startsWith('https://api.mapbox.com/mapbox-gl-js/'),
          ),
        [],
      );
      assert.deepEqual(result.leaks, []);
      await result.page.context().close();
    });
  });
});
