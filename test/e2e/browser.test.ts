import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import type { Browser } from 'playwright-core';
import {
  createClientTokens,
  createMapboxHandler,
  type MapboxEvent,
  PLACEHOLDER_TOKEN,
  rules,
} from '../../src/index.ts';
import { launchChrome, mapPage, openMap, panRapidly, serveAssets } from '../browser.ts';
import { type MockMapbox, REAL_TOKEN, type Server, startMockMapbox, startServer, until } from '../helpers.ts';

const onePixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const style = {
  version: 8,
  sources: {
    composite: { type: 'vector', url: 'mapbox://test.roads,test.water' },
    places: {
      type: 'geojson',
      data: { type: 'Feature', properties: { name: 'Hi' }, geometry: { type: 'Point', coordinates: [0, 0] } },
    },
  },
  sprite: 'mapbox://sprites/test/style',
  glyphs: 'mapbox://fonts/test/{fontstack}/{range}.pbf',
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#ddeeff' } },
    { id: 'roads', type: 'line', source: 'composite', 'source-layer': 'road', paint: { 'line-color': '#f00' } },
    {
      id: 'labels',
      type: 'symbol',
      source: 'places',
      layout: { 'text-field': ['get', 'name'], 'text-font': ['Test Sans'] },
    },
  ],
};

type Principal = { id: string; via: string };
const tileLog: { path: string; finished: boolean; closed: boolean }[] = [];
const tileDelayMs = { value: 0 };
const context: { mock?: MockMapbox; app?: Server; browser?: Browser | undefined; events: MapboxEvent<Principal>[] } = {
  events: [],
};
const mock = () => context.mock as MockMapbox;
const appUrl = () => context.app?.url ?? '';
const upstream = (prefix: string) => mock().requests.filter((recorded) => recorded.path.startsWith(prefix));

before(async () => {
  context.mock = await startMockMapbox();
  mock().use((_request, response, url) => {
    const respond = (type: string, body: Buffer, compress = true) => {
      response.writeHead(200, { 'content-type': type, ...(compress ? { 'content-encoding': 'gzip' } : {}) });
      response.end(compress ? zlib.gzipSync(body) : body);
      return true;
    };
    const route = url.pathname;
    const token = url.searchParams.get('access_token');
    if (route === '/styles/v1/test/style') return respond('application/json', Buffer.from(JSON.stringify(style)));
    if (route === '/v4/test.roads,test.water.json') {
      const tiles = [`https://api.mapbox.com/v4/test.roads,test.water/{z}/{x}/{y}.vector.pbf?access_token=${token}`];
      return respond(
        'application/json',
        Buffer.from(JSON.stringify({ tilejson: '2.2.0', tiles, vector_layers: [{ id: 'road' }] })),
      );
    }
    if (/^\/v4\/test\.roads,test\.water\/\d+\/\d+\/\d+\.vector\.pbf$/.test(route)) {
      const tileRecord = { path: route, finished: false, closed: false };
      tileLog.push(tileRecord);
      response.on('close', () => {
        tileRecord.closed = true;
      });
      setTimeout(() => {
        if (response.destroyed) return;
        tileRecord.finished = true;
        respond('application/x-protobuf', Buffer.alloc(0));
      }, tileDelayMs.value);
      return true;
    }
    if (/\/sprite(?:@2x)?\.json$/.test(route)) return respond('application/json', Buffer.from('{}'));
    if (/\/sprite(?:@2x)?\.png$/.test(route)) return respond('image/png', onePixelPng, false);
    if (route.startsWith('/fonts/v1/test/')) return respond('application/x-protobuf', Buffer.alloc(0));
    return false;
  });

  const tokens = createClientTokens({ secret: 'e2e-secret-e2e-secret-e2e-secret-e2e-secret' });
  const endpoint = createMapboxHandler<Principal>({
    accessToken: REAL_TOKEN,
    upstream: mock().url,
    authorize: (info) => {
      const claims = tokens.verify(info.clientToken);
      const sessionId = /(?:^|;\s*)sid=([^;]+)/.exec(info.headers.get('cookie') ?? '')?.[1];
      return claims ? { id: claims.sub, via: 'token' } : sessionId ? { id: sessionId, via: 'cookie' } : false;
    },
    allow: [rules.styles('test/style'), rules.tilesets('test.roads', 'test.water'), rules.fonts('test')],
    onEvent: (event) => context.events.push(event),
  });

  const app = express();
  app.get('/login', (_incoming, response) => {
    response.setHeader('set-cookie', 'sid=alice; Path=/; HttpOnly; SameSite=Lax');
    response.type('text').send('signed in');
  });
  app.get('/api/mapbox-token', (incoming, response) => {
    if (incoming.headers.cookie?.includes('sid=')) response.json(tokens.issue({ sub: 'alice' }));
    else response.status(401).end();
  });
  app.use('/mapbox', endpoint.middleware);
  serveAssets(app);
  app.get('/', (_incoming, response) => {
    response.type('html').send(mapPage({ style: 'mapbox://styles/test/style', center: [0, 0], zoom: 1 }));
  });
  context.app = await startServer(app);
  context.browser = await launchChrome();
});

after(async () => {
  await context.browser?.close();
  await context.app?.close();
  await context.mock?.close();
});

describe('Mapbox GL JS through mapbox-secure in a real browser', { timeout: 120_000 }, () => {
  it('cookie mode renders, reports the map session and never exposes the token', async (test) => {
    if (!context.browser) return test.skip('Chrome not available');
    mock().requests.length = 0;
    const { page, requests, leaks, errors, state } = await openMap(
      context.browser,
      `${appUrl()}/`,
      REAL_TOKEN,
      `${appUrl()}/login`,
    );
    assert.deepEqual(errors, []);
    assert.equal(state?.baseApiUrl, `${appUrl()}/mapbox`);
    assert.ok(
      ['/styles/v1/test/style', '/v4/test.roads,test.water', '/fonts/v1/test/'].every(
        (prefix) => upstream(prefix).length > 0,
      ),
    );
    assert.ok(
      mock().requests.every(
        (call) => call.query.get('access_token') === REAL_TOKEN && call.headers.cookie === undefined,
      ),
    );
    const billingSku = upstream('/v4/test.roads,test.water/')[0]?.query.get('sku');
    await until(() => upstream('/map-sessions/v1').length > 0, 5000);
    assert.deepEqual(
      upstream('/map-sessions/v1').map((call) => call.query.get('sku')),
      [billingSku],
    );
    const tiles = requests.filter((outgoing) =>
      outgoing.url.startsWith(`${appUrl()}/mapbox/v4/test.roads,test.water/`),
    );
    assert.ok(
      tiles.length > 0 &&
        tiles.every(
          (tile) => !/sku=|access_token=/.test(tile.url) && tile.headers['x-mapbox-secure-sku'] === billingSku,
        ),
    );
    assert.deepEqual(
      requests.filter((outgoing) => !outgoing.url.startsWith(appUrl()) && !/^(?:data|blob):/.test(outgoing.url)),
      [],
    );
    assert.deepEqual(leaks, []);
    await page.context().close();
  });

  it('token mode sends a per-user token header on every request', async (test) => {
    if (!context.browser) return test.skip('Chrome not available');
    context.events.length = 0;
    const { page, requests, leaks, errors, state } = await openMap(
      context.browser,
      `${appUrl()}/?mode=token`,
      REAL_TOKEN,
      `${appUrl()}/login`,
    );
    assert.deepEqual(errors, []);
    const served = requests.filter((outgoing) => outgoing.url.startsWith(`${appUrl()}/mapbox/`));
    assert.ok(served.length >= 4);
    assert.equal(state?.accessToken, PLACEHOLDER_TOKEN, 'GL JS itself never holds the per-user token');
    const sent = [...new Set(served.map((outgoing) => outgoing.headers['x-mapbox-secure-token']))];
    assert.equal(sent.length, 1, 'every request carries the same per-user token');
    assert.match(sent[0] ?? '', /^pk\.[\w-]+\.[\w-]+$/);
    assert.notEqual(sent[0], PLACEHOLDER_TOKEN);
    assert.ok(context.events.every((event) => event.type !== 'completed' || event.request.principal.via === 'token'));
    assert.deepEqual(leaks, []);
    await page.context().close();
  });

  it('panning cancels in-flight tiles, which are never fetched to completion', async (test) => {
    if (!context.browser) return test.skip('Chrome not available');
    const { page, errors } = await openMap(context.browser, `${appUrl()}/`, REAL_TOKEN, `${appUrl()}/login`);
    assert.deepEqual(errors, []);
    tileLog.length = 0;
    context.events.length = 0;
    tileDelayMs.value = 400;
    await panRapidly(
      page,
      [
        [10, 10],
        [60, 40],
        [120, -20],
        [-70, 35],
        [-20, -40],
        [30, 50],
      ],
      6,
      80,
    );
    tileDelayMs.value = 0;
    const cancelled = context.events.filter((event) => event.type === 'cancelled');
    assert.ok(cancelled.length >= 5, `expected GL JS to cancel tiles while panning, saw ${cancelled.length}`);
    assert.ok(cancelled.every((event) => event.type === 'cancelled' && event.stage === 'awaiting-upstream'));
    await until(() => tileLog.filter((tile) => !tile.finished).every((tile) => tile.closed), 2000);
    assert.equal(
      tileLog.filter((tile) => !tile.finished).length,
      cancelled.length,
      'every cancelled tile was aborted upstream',
    );
    assert.deepEqual(
      context.events.filter((event) => event.type === 'error'),
      [],
    );
    assert.deepEqual(await page.evaluate(() => window.mapErrors), []);
    await page.context().close();
  });

  it('anonymous visitors get a 401 and Mapbox is never called', async (test) => {
    if (!context.browser) return test.skip('Chrome not available');
    mock().requests.length = 0;
    const { page, errors, leaks } = await openMap(context.browser, `${appUrl()}/`, REAL_TOKEN);
    assert.ok(errors.includes('401'), errors.join(', '));
    assert.equal(mock().requests.length, 0);
    assert.deepEqual(leaks, []);
    await page.context().close();
  });
});
