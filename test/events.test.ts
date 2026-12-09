import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import express from 'express';
import { mapboxGlAssets, PLACEHOLDER_TOKEN, rules } from '../src/index.ts';
import {
  appRequest,
  cancelledStages,
  captureWarnings,
  endpointWithEvents,
  ignore,
  onHeaderRead,
  request,
  sequence,
  serve,
  sku,
  tile,
  until,
  useEnvironment,
  useMockMapbox,
  wait,
} from './helpers.ts';

const mock = useMockMapbox();
const user = { id: 'u1' };

const quietHandler = (context: TestContext, onEvent?: () => void) => {
  const warn = context.mock.method(console, 'warn', ignore);
  const { endpoint } = endpointWithEvents({
    upstream: mock().url,
    allow: [rules.styles('mapbox/streets-v12')],
    onEvent,
  });
  return { endpoint, warn };
};

describe('events', () => {
  it('times denials and errors, and names the signed-in user once authorize allowed the request', async () => {
    mock().on(/^\/fonts\//, (_request, response) => {
      response.writeHead(401, { 'content-type': 'application/json' }).end('{"message":"Invalid Token"}');
    });
    const { endpoint, events } = endpointWithEvents({
      upstream: mock().url,
      authorize: () => user,
      allow: [rules.fonts('mapbox')],
    });
    const denied = await endpoint.handleRequest(appRequest('/mapbox/styles/v1/mapbox/streets-v12'));
    const failed = await endpoint.handleRequest(appRequest('/mapbox/fonts/v1/mapbox/Roboto/0-255.pbf'));
    assert.equal(denied.status, 403);
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { message: "Mapbox refused the server's access token" });
    assert.deepEqual(
      events.map((event) => [event.type, event.request?.principal, typeof event.durationMs]),
      [
        ['denied', user, 'number'],
        ['error', user, 'number'],
      ],
    );
  });

  it('reports a streamed response without waiting for a later turn of the event loop, which Workers never runs', async (context) => {
    const { endpoint, events } = endpointWithEvents({ upstream: mock().url });
    const response = await endpoint.handleRequest(appRequest(tile(1)));
    context.mock.method(globalThis, 'setImmediate', ignore);
    await response.arrayBuffer();
    await wait(50);
    context.mock.restoreAll();
    assert.deepEqual(
      events.map((event) => event.type),
      ['completed'],
    );
  });

  it('notices a browser that leaves between the Mapbox response and the start of streaming', async () => {
    const outcomes = await sequence(
      [
        ['GET', 200],
        ['GET', 302],
        ['HEAD', 200],
      ] as const,
      async ([method, status]) => {
        const upstream = { reached: false, closedAt: 0 };
        mock().use(undefined);
        mock().on(/^\/styles\//, (_request, response) => {
          upstream.reached = true;
          response.writeHead(status, { 'content-type': 'application/json', location: '/elsewhere' }).flushHeaders();
          const timer = setInterval(() => response.write('x'.repeat(200)), 20);
          response.on('close', () => {
            clearInterval(timer);
            upstream.closedAt = performance.now();
          });
        });
        const { endpoint, events } = endpointWithEvents({ upstream: mock().url, timeoutMs: 1_000 });
        const browser = new AbortController();
        const incoming = onHeaderRead(
          appRequest('/mapbox/styles/v1/mapbox/streets-v12', {
            method,
            headers: { 'accept-encoding': 'identity' },
            signal: browser.signal,
          }),
          () => upstream.reached && browser.abort(),
        );
        const started = performance.now();
        const response = await endpoint.handleRequest(incoming);
        await until(() => upstream.closedAt > 0 && events.length > 0);
        return [method, status, response.status, upstream.closedAt - started < 900, cancelledStages(events)];
      },
    );
    assert.deepEqual(outcomes, [
      ['GET', 200, 499, true, ['awaiting-upstream']],
      ['GET', 302, 499, true, ['awaiting-upstream']],
      ['HEAD', 200, 499, true, ['awaiting-upstream']],
    ]);
  });

  it('logs the first 100 denials and errors per process in development when there is no onEvent, and stays quiet otherwise', async (context) => {
    const setEnvironment = useEnvironment(context, 'NODE_ENV');
    const outcomes = await sequence([undefined, '', 'development', 'production', 'test'], async (environment) => {
      setEnvironment(environment);
      const { endpoint, warn } = quietHandler(context);
      await endpoint.handleRequest(appRequest('/mapbox/styles/v1/mapbox/outdoors-v12'));
      return warn.mock.callCount();
    });
    setEnvironment(undefined);
    const withHandler = quietHandler(context, ignore);
    await withHandler.endpoint.handleRequest(appRequest('/mapbox/styles/v1/mapbox/outdoors-v12'));
    assert.deepEqual([...outcomes, withHandler.warn.mock.callCount()], [1, 1, 1, 0, 0, 0]);
    const { endpoint, warn } = quietHandler(context);
    await sequence(Array.from({ length: 105 }), () =>
      endpoint.handleRequest(appRequest('/mapbox/styles/v1/mapbox/outdoors-v12')),
    );
    const lines = warn.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(lines.length, 100 - outcomes.reduce((total, count) => total + count, 0) + 1);
    assert.match(
      lines[0] ?? '',
      /^mapbox-secure: GET \/styles\/v1\/mapbox\/outdoors-v12 → 403 This resource is not on the allowlist \(rules\.styles\('mapbox\/outdoors-v12'\) would allow it\)$/,
    );
    assert.equal(lines.at(-1), 'mapbox-secure: logged 100 denials and errors; pass `onEvent` to see the rest');
  });

  it('tells apps whose map requests skip transformRequest, once, but not plugins that put the placeholder in the URL', async (context) => {
    const warnings = captureWarnings(context);
    const { endpoint } = endpointWithEvents({ upstream: mock().url, authorize: () => false });
    const bypassed = `/mapbox/v4/mapbox.mapbox-streets-v8/1/0/0.vector.pbf?sku=${sku()}&access_token=${PLACEHOLDER_TOKEN}`;
    const geocoder = `/mapbox/geocoding/v5/mapbox.places/paris.json?access_token=${PLACEHOLDER_TOKEN}`;
    const plugin = await endpoint.handleRequest(appRequest(geocoder));
    await wait(10);
    assert.deepEqual([await plugin.json(), warnings.length], [{ message: 'Unauthorized' }, 0]);
    const responses = await Promise.all(
      [bypassed, bypassed, tile()].map((path) => endpoint.handleRequest(appRequest(path))),
    );
    await wait(10);
    assert.deepEqual(await Promise.all(responses.map((response) => response.json())), [
      { message: 'Unauthorized: the request did not go through transformRequest from secureMapbox()' },
      { message: 'Unauthorized: the request did not go through transformRequest from secureMapbox()' },
      { message: 'Unauthorized' },
    ]);
    assert.deepEqual(
      warnings.map((warning) => warning.code),
      ['MAPBOX_SECURE_TRANSFORM_REQUEST'],
    );
  });

  it('says whether a tile had no sku or an invalid one', async () => {
    const { endpoint } = endpointWithEvents({ upstream: mock().url });
    const answers = await Promise.all(
      ['', '?sku=not-valid'].map(async (query) =>
        (
          await endpoint.handleRequest(appRequest(`/mapbox/v4/mapbox.mapbox-streets-v8/1/0/0.vector.pbf${query}`))
        ).json(),
      ),
    );
    assert.deepEqual(answers, [
      { message: 'Tile requests must come from Mapbox GL JS (missing sku)' },
      { message: 'Tile requests must come from Mapbox GL JS (invalid sku)' },
    ]);
  });
});

describe('process warnings', () => {
  it('warns once per process when a handler passes on a Mapbox API path under another prefix, which Express answers with a bare 404', async (context) => {
    const warnings = captureWarnings(context, 'MAPBOX_SECURE_MOUNT');
    const assets = await serve(context, express().use(mapboxGlAssets().middleware));
    assert.equal((await request(`${assets.url}/api/mapbox/v4/mapbox.x/1/1/1.mvt`)).status, 404);
    const app = express()
      .use(endpointWithEvents({}).endpoint.middleware)
      .use('/other', endpointWithEvents({}).endpoint.middleware);
    const server = await serve(context, app);
    const statuses = await sequence(
      [
        '/api/health',
        '/api/search/users',
        '/api/v4/users',
        '/assets/fonts/v1/inter.woff2',
        '/api/mapbox/v4/mapbox.x/1/1/1.mvt',
        '/api/mapbox/fonts/v1/x/0-255.pbf',
        '/other/api/mapbox/v4/mapbox.x/1/1/1.mvt',
      ],
      async (path) => (await request(`${server.url}${path}`)).status,
    );
    await wait(20);
    assert.deepEqual(
      [statuses, warnings.map((warning) => warning.message)],
      [
        [404, 404, 404, 404, 404, 404, 404],
        [
          'mapbox-secure: passed a request on to next(): received "/api/mapbox/v4/…", but basePath is "/mapbox"; if it was meant for Mapbox, set basePath: "/api/mapbox"',
        ],
      ],
    );
  });
});
