import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import Fastify from 'fastify';
import { createClientTokens, createMapboxHandler, mapboxGlAssets, rules } from '../src/index.ts';
import {
  listen,
  type MockMapbox,
  REAL_TOKEN,
  request,
  sequence,
  startMockMapbox,
  startServer,
  TILE_BYTES,
  tile,
} from './helpers.ts';

const mockState: { mock?: MockMapbox } = {};
const mock = () => mockState.mock as MockMapbox;
before(async () => {
  mockState.mock = await startMockMapbox();
});
after(() => mock().close());
beforeEach(() => {
  mock().requests.length = 0;
});

const handlerFor = (authorize: Parameters<typeof createMapboxHandler>[0]['authorize'], basePath?: string) =>
  createMapboxHandler({
    accessToken: REAL_TOKEN,
    upstream: mock().url,
    authorize,
    allow: [rules.mapRendering()],
    ...(basePath ? { basePath } : {}),
  });

type SessionRequest = express.Request & { user?: { id: string } };

describe('Express', () => {
  it('reads the user from req and works when mounted with app.use(path)', async () => {
    const app = express();
    app.set('trust proxy', true);
    app.use((incoming: SessionRequest, _response, next) => {
      const sessionId = /(?:^|;\s*)sid=([^;]+)/.exec(incoming.headers.cookie ?? '')?.[1];
      if (sessionId) incoming.user = { id: sessionId };
      next();
    });
    const seenIps: (string | undefined)[] = [];
    app.use(
      '/api/mapbox',
      handlerFor((info) => {
        seenIps.push(info.ip);
        return (info.context as SessionRequest).user ?? false;
      }).middleware,
    );
    app.get('/api/other', (_incoming, response) => {
      response.send('other');
    });
    const server = await startServer(app);
    try {
      assert.equal((await request(`${server.url}/api/mapbox/styles/v1/mapbox/streets-v12`)).status, 401);
      const tileResponse = await request(`${server.url}/api${tile(1, 0)}`, {
        headers: { cookie: 'sid=alice', 'x-forwarded-for': '203.0.113.9', 'accept-encoding': 'gzip' },
      });
      assert.equal(tileResponse.status, 200);
      assert.deepEqual(tileResponse.body, TILE_BYTES);
      assert.equal(seenIps.at(-1), '203.0.113.9');
      assert.equal(mock().requests.at(-1)?.headers.cookie, undefined);
      assert.equal((await request(`${server.url}/api/other`)).text, 'other');
    } finally {
      await server.close();
    }
  });

  it('passes unrelated routes through for root, nested and custom mounts', async () => {
    const app = express();
    const api = express.Router();
    api.use(handlerFor(() => true).middleware);
    api.get('/health', (_incoming, response) => {
      response.send('api-ok');
    });
    app.use('/api', api);
    app.use(handlerFor(() => true).middleware);
    app.use('/v2/maps', handlerFor(() => true, '/v2/maps').middleware);
    app.use('/elsewhere', handlerFor(() => true).middleware);
    app.get('/health', (_incoming, response) => {
      response.send('ok');
    });
    const server = await startServer(app);
    try {
      const results = await Promise.all(
        [
          '/api/mapbox/styles/v1/mapbox/streets-v12',
          '/api/health',
          '/mapbox/styles/v1/mapbox/streets-v12',
          '/health',
          '/v2/maps/styles/v1/mapbox/streets-v12',
          '/elsewhere/styles/v1/mapbox/streets-v12',
        ].map(async (path) => {
          const response = await request(`${server.url}${path}`);
          return response.status === 200 && !response.text.startsWith('{') ? response.text : response.status;
        }),
      );
      assert.deepEqual(results, [200, 'api-ok', 200, 'ok', 200, 404]);
    } finally {
      await server.close();
    }
  });

  it('forwards each path exactly once, so a doubled mount path is not the same resource', async () => {
    const app = express();
    app.use('/mapbox', handlerFor(() => true).middleware);
    const server = await startServer(app);
    try {
      const statuses = await sequence(
        ['/mapbox/styles/v1/mapbox/streets-v12', '/mapbox/mapbox/styles/v1/mapbox/streets-v12'],
        async (path) => (await request(`${server.url}${path}`)).status,
      );
      assert.deepEqual(statuses, [200, 403]);
    } finally {
      await server.close();
    }
  });

  it('authenticates with per-user client tokens', async () => {
    const tokens = createClientTokens({ secret: 'express-test-secret-0123456789-abcdefghij' });
    const app = express();
    app.get('/api/mapbox-token', (_incoming, response) => {
      response.json(tokens.issue({ sub: 'alice' }));
    });
    app.use('/mapbox', handlerFor((info) => tokens.verify(info.clientToken)).middleware);
    const server = await startServer(app);
    try {
      const { token } = JSON.parse((await request(`${server.url}/api/mapbox-token`)).text) as { token: string };
      const style = `${server.url}/mapbox/styles/v1/mapbox/streets-v12`;
      const statuses = await Promise.all([
        request(style),
        request(`${style}?access_token=${token}`),
        request(style, { headers: { 'x-mapbox-secure-token': token } }),
        request(`${style}?access_token=${token}x`),
      ]);
      assert.deepEqual(
        statuses.map((response) => response.status),
        [401, 200, 200, 401],
      );
      assert.ok(mock().requests.every((call) => call.query.get('access_token') === REAL_TOKEN));
    } finally {
      await server.close();
    }
  });
});

describe('Connect-style mounting (Connect, Vite, Fastify middie)', () => {
  it('serves under a mount that strips the prefix and records only originalUrl', async () => {
    const endpoint = handlerFor(() => true);
    const server = await startServer((incoming, response) => {
      const original = incoming.url ?? '/';
      if (!original.startsWith('/mapbox/')) {
        response.writeHead(404).end('app');
        return;
      }
      Object.assign(incoming, { originalUrl: original, url: original.slice('/mapbox'.length) });
      endpoint.middleware(incoming, response, () => response.writeHead(404).end('next'));
    });
    try {
      const statuses = await sequence(
        ['/mapbox/styles/v1/mapbox/streets-v12', '/mapbox/mapbox/styles/v1/mapbox/streets-v12', '/other'],
        async (path) => (await request(`${server.url}${path}`)).status,
      );
      assert.deepEqual(statuses, [200, 403, 404]);
      assert.deepEqual(
        mock().requests.map((call) => call.path),
        ['/styles/v1/mapbox/streets-v12'],
      );
    } finally {
      await server.close();
    }
  });
});

describe('Fastify', () => {
  it('works through handleNode with reply.hijack(), keeping headers set with reply.header()', async () => {
    const fastify = Fastify();
    fastify.addHook('onRequest', async (_incoming, reply) => {
      reply.header('access-control-allow-origin', 'https://app.example.com');
    });
    const endpoint = handlerFor((info) => {
      const user = (info.context as { headers: Record<string, string | undefined> }).headers['x-test-user'];
      return user ? { id: user } : false;
    });
    fastify.route({
      method: ['GET', 'HEAD'],
      url: '/mapbox/*',
      handler: (incoming, reply) => {
        Object.entries(reply.getHeaders()).forEach(([name, value]) => {
          if (value !== undefined) reply.raw.setHeader(name, value);
        });
        reply.hijack();
        return endpoint.handleNode(incoming.raw, reply.raw, { context: incoming, ip: incoming.ip });
      },
    });
    await fastify.ready();
    const server = await listen(fastify.server);
    try {
      assert.equal((await request(`${server.url}/mapbox/styles/v1/mapbox/streets-v12`)).status, 401);
      const tilejson = await request(`${server.url}/mapbox/v4/mapbox.mapbox-streets-v8.json`, {
        headers: { 'x-test-user': 'alice', 'accept-encoding': 'gzip' },
      });
      assert.deepEqual(
        [tilejson.status, tilejson.headers['access-control-allow-origin']],
        [200, 'https://app.example.com'],
      );
      assert.ok(!tilejson.text.includes(REAL_TOKEN));
    } finally {
      await server.close();
      await fastify.close();
    }
  });
});

describe('web handler (Next.js route handlers, Hono, …)', () => {
  const endpoint = () => handlerFor((info) => (info.headers.get('cookie')?.includes('sid=') ? { id: 'alice' } : false));
  const make = (path: string, init: RequestInit = {}) => new Request(`https://app.example.com${path}`, init);

  it('streams responses as web Responses', async () => {
    const tileResponse = await endpoint().handleRequest(
      make(tile(3, 0), {
        headers: { cookie: 'sid=1', 'accept-encoding': 'identity' },
      }),
    );
    assert.equal(tileResponse.status, 200);
    assert.equal(tileResponse.headers.get('cache-control'), 'private, max-age=43200');
    assert.deepEqual(Buffer.from(await tileResponse.arrayBuffer()), TILE_BYTES);
    const tilejson = await endpoint().handleRequest(
      make('/mapbox/v4/mapbox.mapbox-streets-v8.json', { headers: { cookie: 'sid=1' } }),
    );
    assert.ok(!(await tilejson.text()).includes(REAL_TOKEN));
  });

  it('returns uncompressed bodies on request, for hosts that drop Content-Encoding (Next.js)', async () => {
    const responses = await Promise.all(
      [tile(3, 0), '/mapbox/v4/mapbox.mapbox-streets-v8.json'].map((path) =>
        endpoint().handleRequest(make(path, { headers: { cookie: 'sid=1', 'accept-encoding': 'gzip, br' } }), {
          uncompressed: true,
        }),
      ),
    );
    assert.deepEqual(
      responses.map((response) => response.headers.get('content-encoding')),
      [null, null],
    );
    const [tileBody, tilejson] = await Promise.all([responses[0]?.arrayBuffer(), responses[1]?.text()]);
    assert.deepEqual(Buffer.from(tileBody ?? new ArrayBuffer(0)), TILE_BYTES);
    const document = JSON.parse(tilejson ?? '') as { tiles: string[] };
    assert.match(document.tiles[0] ?? '', /access_token=pk\.x+\.x+$/);
    assert.ok(
      mock().requests.every((call) => call.headers['accept-encoding'] === 'br, gzip'),
      'still compressed from Mapbox',
    );
  });

  it('refuses anonymous requests, 404s outside the base path and handles HEAD', async () => {
    const responses = await Promise.all([
      endpoint().handleRequest(make('/mapbox/styles/v1/mapbox/streets-v12')),
      endpoint().handleRequest(make('/other', { headers: { cookie: 'sid=1' } })),
      endpoint().handleRequest(
        make('/mapbox/styles/v1/mapbox/streets-v12', { method: 'HEAD', headers: { cookie: 'sid=1' } }),
      ),
    ]);
    assert.deepEqual(
      responses.map((response) => response.status),
      [401, 404, 200],
    );
    assert.equal(await responses[2]?.text(), '');
  });
});

describe('mapboxGlAssets', () => {
  it('redirects GL JS static files to the Mapbox CDN and nothing else', async () => {
    const app = express();
    app.use('/mapbox-gl-js', mapboxGlAssets().middleware);
    const server = await startServer(app);
    try {
      const responses = await Promise.all(
        ['/rtl_text_v1.0.0.wasm', '/building-gen/building_gen_v1.2.6.wasm', '/../secret.wasm', '/page.html'].map(
          (path) => request(`${server.url}/mapbox-gl-js${path}`),
        ),
      );
      assert.deepEqual(
        responses.map((response) => [response.status, response.headers.location]),
        [
          [302, 'https://api.mapbox.com/mapbox-gl-js/rtl_text_v1.0.0.wasm'],
          [302, 'https://api.mapbox.com/mapbox-gl-js/building-gen/building_gen_v1.2.6.wasm'],
          [404, undefined],
          [404, undefined],
        ],
      );
      assert.equal((await request(`${server.url}/mapbox-gl-js/rtl_text_v1.0.0.wasm`, { method: 'POST' })).status, 405);
      assert.throws(() => mapboxGlAssets({ cdn: 'ftp://example.com' }), /`cdn` must be an http\(s\) URL/);
    } finally {
      await server.close();
    }
  });
});
