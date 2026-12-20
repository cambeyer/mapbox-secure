import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import net from 'node:net';
import { describe, it, type TestContext } from 'node:test';
import express from 'express';
import Fastify from 'fastify';
import {
  createClientTokens,
  type MapboxHandlerOptions,
  mapboxGlAssets,
  type NodeMiddleware,
  TOKEN_HEADER,
} from '../src/index.ts';
import {
  appRequest,
  cancelledStages,
  captureWarnings,
  endpointWithEvents,
  ignore,
  listen,
  REAL_TOKEN,
  request,
  sequence,
  serve,
  TILE_BYTES,
  tile,
  timed,
  until,
  useEnvironment,
  useMockMapbox,
  wait,
} from './helpers.ts';

const mock = useMockMapbox();

const handlerFor = (authorize: MapboxHandlerOptions<unknown>['authorize'], basePath?: string) =>
  endpointWithEvents({ upstream: mock().url, authorize, basePath }).endpoint;

const serveMounted = (context: TestContext, mount: string, middleware: NodeMiddleware) =>
  serve(context, express().use(mount, middleware));

type SessionRequest = express.Request & { user?: { id: string } };

describe('Express', () => {
  it('reads the user from req and works when mounted with app.use(path)', async (context) => {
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
    const server = await serve(context, app);
    assert.equal((await request(`${server.url}/api/mapbox/styles/v1/mapbox/streets-v12`)).status, 401);
    const tileResponse = await request(`${server.url}/api${tile(1, 0)}`, {
      headers: { cookie: 'sid=alice', 'x-forwarded-for': '203.0.113.9', 'accept-encoding': 'gzip' },
    });
    assert.equal(tileResponse.status, 200);
    assert.deepEqual(tileResponse.body, TILE_BYTES);
    assert.equal(seenIps.at(-1), '203.0.113.9');
    assert.equal(mock().requests.at(-1)?.headers.cookie, undefined);
    assert.equal((await request(`${server.url}/api/other`)).text, 'other');
  });

  it('passes unrelated routes through for root, nested and custom mounts', async (context) => {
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
    const server = await serve(context, app);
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
  });

  it('forwards each path exactly once, so a doubled mount path is not the same resource', async (context) => {
    const server = await serveMounted(context, '/mapbox', handlerFor(() => true).middleware);
    const statuses = await sequence(
      [
        '/mapbox/styles/v1/mapbox/streets-v12',
        '/mapbox/mapbox/styles/v1/mapbox/streets-v12',
        '/MAPBOX/mapbox/styles/v1/mapbox/streets-v12',
      ],
      async (path) => (await request(`${server.url}${path}`)).status,
    );
    assert.deepEqual(statuses, [200, 403, 403]);
  });

  it('accepts the full public path as basePath when a parent mount strips part of it', async (context) => {
    const app = express();
    app.use('/a', handlerFor(() => true, '/a/mapbox').middleware);
    const nested = express.Router();
    nested.use(handlerFor(() => true, '/b/mapbox').middleware);
    app.use('/b', nested);
    const routed = express.Router();
    routed.get('/mapbox/*splat', handlerFor(() => true, '/c/mapbox').middleware);
    app.use('/c', routed);
    app.use('/d', handlerFor(() => true, '/').middleware);
    const below = express.Router();
    below.use(handlerFor(() => true).middleware);
    below.get('/health', (_incoming, response) => {
      response.send('below-ok');
    });
    app.use('/mapbox/v2', below);
    const server = await serve(context, app);
    const statuses = await sequence(
      [
        '/a/mapbox/styles/v1/mapbox/streets-v12',
        '/b/mapbox/styles/v1/mapbox/streets-v12',
        '/c/mapbox/styles/v1/mapbox/streets-v12',
        '/a/mapbox/mapbox/styles/v1/mapbox/streets-v12',
        '/a/styles/v1/mapbox/streets-v12',
        '/a/a/mapbox/styles/v1/mapbox/streets-v12',
        '/d/styles/v1/mapbox/streets-v12',
        '/mapbox/v2/mapbox/styles/v1/mapbox/streets-v12',
        '/mapbox/v2/health',
      ],
      async (path) => {
        const response = await request(`${server.url}${path}`);
        return response.text === 'below-ok' ? response.text : response.status;
      },
    );
    assert.deepEqual(statuses, [200, 200, 200, 403, 404, 404, 200, 200, 'below-ok']);
  });

  it('takes the part of basePath that Express matched in any letter case, and the rest exactly', async (context) => {
    const app = express();
    app.use('/mapbox', handlerFor(() => true).middleware);
    app.use('/a', handlerFor(() => true, '/a/mapbox').middleware);
    const server = await serve(context, app);
    const statuses = await sequence(
      [
        '/MAPBOX/styles/v1/mapbox/streets-v12',
        '/A/mapbox/styles/v1/mapbox/streets-v12',
        '/a/MAPBOX/styles/v1/mapbox/streets-v12',
      ],
      async (path) => (await request(`${server.url}${path}`)).status,
    );
    assert.deepEqual(statuses, [200, 200, 404]);
  });

  it('leaves alone a response another handler has started, and never contacts Mapbox for it', async (context) => {
    const { endpoint: mapbox, events } = endpointWithEvents({
      upstream: mock().url,
      authorize: async () => {
        await wait(100);
        return true;
      },
    });
    const app = express();
    app.use((_incoming, outgoing, next) => {
      setTimeout(() => {
        outgoing.writeHead(503, { 'content-type': 'text/plain' });
        outgoing.write('busy, ');
        setTimeout(() => outgoing.end('try later'), 200);
      }, 30);
      next();
    });
    app.use(mapbox.middleware);
    const server = await serve(context, app);
    const response = await request(`${server.url}${tile(1)}`);
    assert.deepEqual([response.status, response.text], [503, 'busy, try later']);
    await until(() => events.length === 1);
    assert.equal(events[0]?.type, 'cancelled');
    assert.equal(mock().requests.length, 0);
  });

  it('serves under a wildcard mount, which leaves only "/" in req.url', async (context) => {
    const server = await serveMounted(context, '/mapbox/*splat', handlerFor(() => true).middleware);
    assert.equal((await request(`${server.url}/mapbox/styles/v1/mapbox/streets-v12`)).status, 200);
    assert.equal((await request(`${server.url}/mapbox/styles/v1/acme/mapbox?fresh=true`)).status, 200);
    assert.deepEqual(
      mock().requests.map((call) => [call.path, call.query.get('fresh')]),
      [
        ['/styles/v1/mapbox/streets-v12', null],
        ['/styles/v1/acme/mapbox', 'true'],
      ],
      'even a path whose last segment matches the mount',
    );
  });

  it('serves absolute-form request targets, refusing path tricks in them as in origin-form', async (context) => {
    const server = await serveMounted(context, '/mapbox', handlerFor(() => true).middleware);
    const { hostname, port } = new URL(server.url);
    const statusLine = (target: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(Number(port), hostname, () => {
          socket.write(`GET ${target} HTTP/1.1\r\nHost: ${hostname}\r\nConnection: close\r\n\r\n`);
        });
        const chunks: Buffer[] = [];
        socket
          .on('data', (chunk: Buffer) => chunks.push(chunk))
          .on('end', () => resolve(Buffer.concat(chunks).toString('latin1').split('\r\n')[0] ?? ''));
        socket.on('error', reject);
      });
    const lines = await sequence(
      [
        `${server.url}/mapbox/styles/v1/mapbox/streets-v12`,
        `${server.url}/mapbox/styles/v1/x/../mapbox/streets-v12`,
        `${server.url}/mapbox/styles/v1/x/%2e%2e/mapbox/streets-v12`,
      ],
      statusLine,
    );
    assert.deepEqual(lines, ['HTTP/1.1 200 OK', 'HTTP/1.1 400 Bad Request', 'HTTP/1.1 400 Bad Request']);
    assert.deepEqual(
      mock().requests.map((call) => call.path),
      ['/styles/v1/mapbox/streets-v12'],
    );
  });

  it('adds to the Vary header that CORS middleware set, instead of replacing or repeating it', async (context) => {
    const app = express();
    app.use(
      '/mapbox',
      (_incoming, response, next) => {
        response.setHeader('vary', 'Origin, Accept-Encoding');
        response.setHeader('access-control-allow-origin', 'https://app.example.com');
        next();
      },
      handlerFor(() => true).middleware,
    );
    const server = await serve(context, app);
    const response = await request(`${server.url}/mapbox/styles/v1/mapbox/streets-v12`, {
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.deepEqual(
      [response.status, response.headers.vary, response.headers['access-control-allow-origin']],
      [200, 'Origin, accept-encoding', 'https://app.example.com'],
    );
  });

  it('stops at once when other middleware answers first, such as a request timeout', async (context) => {
    const signals: AbortSignal[] = [];
    const { endpoint, events } = endpointWithEvents({
      upstream: mock().url,
      authorize: async (info) => {
        signals.push(info.signal);
        await wait(200);
        return true;
      },
    });
    const app = express();
    app.use(
      '/mapbox',
      (_incoming, response, next) => {
        setTimeout(() => response.status(503).send('timed out'), 20);
        next();
      },
      endpoint.middleware,
    );
    const server = await serve(context, app);
    const response = await request(`${server.url}/mapbox/styles/v1/mapbox/streets-v12`);
    assert.deepEqual([response.status, response.text], [503, 'timed out']);
    await until(() => events.length === 1);
    assert.equal(signals[0]?.aborted, true);
    assert.deepEqual(cancelledStages(events), ['authorizing']);
    assert.equal(mock().requests.length, 0);
  });

  it('authenticates with per-user client tokens', async (context) => {
    const tokens = createClientTokens({ secret: 'express-test-secret-0123456789-abcdefghij' });
    const app = express();
    app.get('/api/mapbox-token', (_incoming, response) => {
      response.json(tokens.issue({ sub: 'alice' }));
    });
    app.use('/mapbox', handlerFor((info) => tokens.verify(info.clientToken)).middleware);
    const server = await serve(context, app);
    const { token } = JSON.parse((await request(`${server.url}/api/mapbox-token`)).text) as { token: string };
    const style = `${server.url}/mapbox/styles/v1/mapbox/streets-v12`;
    const statuses = await Promise.all([
      request(style),
      request(`${style}?access_token=${token}`),
      request(style, { headers: { [TOKEN_HEADER]: token } }),
      request(`${style}?access_token=${token}x`),
    ]);
    assert.deepEqual(
      statuses.map((response) => response.status),
      [401, 200, 200, 401],
    );
    assert.ok(mock().requests.every((call) => call.query.get('access_token') === REAL_TOKEN));
  });
});

describe('Connect-style mounting (Connect, Vite, Fastify middie)', () => {
  it('serves under a mount that strips the prefix and records only originalUrl', async (context) => {
    const endpoint = handlerFor(() => true);
    const server = await serve(context, (incoming, response) => {
      const original = incoming.url ?? '/';
      if (!original.startsWith('/mapbox/')) {
        response.writeHead(404).end('app');
        return;
      }
      Object.assign(incoming, { originalUrl: original, url: original.slice('/mapbox'.length) });
      endpoint.middleware(incoming, response, () => response.writeHead(404).end('next'));
    });
    const statuses = await sequence(
      ['/mapbox/styles/v1/mapbox/streets-v12', '/mapbox/mapbox/styles/v1/mapbox/streets-v12', '/other'],
      async (path) => (await request(`${server.url}${path}`)).status,
    );
    assert.deepEqual(statuses, [200, 403, 404]);
    assert.deepEqual(
      mock().requests.map((call) => call.path),
      ['/styles/v1/mapbox/streets-v12'],
    );
  });
});

describe('Fastify', () => {
  it('works through handleNode with reply.hijack(), keeping headers set with reply.header()', async (context) => {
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
    context.after(async () => {
      await server.close();
      await fastify.close();
    });
    assert.equal((await request(`${server.url}/mapbox/styles/v1/mapbox/streets-v12`)).status, 401);
    const tilejson = await request(`${server.url}/mapbox/v4/mapbox.mapbox-streets-v8.json`, {
      headers: { 'x-test-user': 'alice', 'accept-encoding': 'gzip' },
    });
    assert.deepEqual(
      [tilejson.status, tilejson.headers['access-control-allow-origin']],
      [200, 'https://app.example.com'],
    );
    assert.ok(!tilejson.text.includes(REAL_TOKEN));
  });
});

describe('web handler (Next.js route handlers, Hono, …)', () => {
  const endpoint = () => handlerFor((info) => (info.headers.get('cookie')?.includes('sid=') ? { id: 'alice' } : false));

  it('treats null extras like missing ones and refuses misspelt extras', async (context) => {
    const seen: unknown[] = [];
    const mapbox = handlerFor((request) => {
      seen.push(request.context);
      return true;
    });
    const web = appRequest(tile(1));
    await (await mapbox.handleRequest(web, { context: undefined })).arrayBuffer();
    await (await mapbox.handleRequest(web, null as never)).arrayBuffer();
    await (await mapbox.handleRequest(web, { context: null } as never)).arrayBuffer();
    await assert.rejects(
      mapbox.handleRequest(web, { uncompresed: true } as never),
      /handleRequest\(\) has no option `uncompresed`/,
    );
    await assert.rejects(
      mapbox.handleRequest(web, { uncompressed: 'true' } as never),
      /`uncompressed` must be true or false/,
    );
    await assert.rejects(mapbox.handleRequest(web, { ip: 42 } as never), /`ip` must be a string/);
    const failures: unknown[] = [];
    const server = await serve(context, (incoming, outgoing) => {
      const extras = incoming.url?.includes('/1/2/') ? null : { uncompresed: true };
      mapbox.handleNode(incoming, outgoing, extras as never).catch((error: unknown) => failures.push(error));
    });
    assert.equal((await request(`${server.url}${tile(2)}`)).status, 200);
    assert.equal((await request(`${server.url}${tile(3)}`)).status, 500);
    assert.match(String(failures[0]), /handleNode\(\) has no option `uncompresed`/);
    assert.deepEqual(seen.slice(0, 3), [web, web, web]);
    assert.equal(typeof (seen[3] as { method?: unknown } | undefined)?.method, 'string');
  });

  it('streams responses as web Responses', async () => {
    const tileResponse = await endpoint().handleRequest(
      appRequest(tile(3, 0), {
        headers: { cookie: 'sid=1', 'accept-encoding': 'identity' },
      }),
    );
    assert.equal(tileResponse.status, 200);
    assert.equal(tileResponse.headers.get('cache-control'), 'private, max-age=43200');
    assert.deepEqual(Buffer.from(await tileResponse.arrayBuffer()), TILE_BYTES);
    const tilejson = await endpoint().handleRequest(
      appRequest('/mapbox/v4/mapbox.mapbox-streets-v8.json', { headers: { cookie: 'sid=1' } }),
    );
    assert.ok(!(await tilejson.text()).includes(REAL_TOKEN));
  });

  it('returns uncompressed bodies on request, for hosts that drop Content-Encoding (Next.js)', async () => {
    const responses = await Promise.all(
      [tile(3, 0), '/mapbox/v4/mapbox.mapbox-streets-v8.json'].map((path) =>
        endpoint().handleRequest(appRequest(path, { headers: { cookie: 'sid=1', 'accept-encoding': 'gzip, br' } }), {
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
      mock().requests.every((call) => call.headers['accept-encoding'] === 'gzip'),
      'still compressed from Mapbox',
    );
  });

  it('refuses anonymous requests, 404s outside the base path and handles HEAD', async () => {
    const responses = await Promise.all([
      endpoint().handleRequest(appRequest('/mapbox/styles/v1/mapbox/streets-v12')),
      endpoint().handleRequest(appRequest('/other', { headers: { cookie: 'sid=1' } })),
      endpoint().handleRequest(
        appRequest('/mapbox/styles/v1/mapbox/streets-v12', { method: 'HEAD', headers: { cookie: 'sid=1' } }),
      ),
    ]);
    assert.deepEqual(
      responses.map((response) => response.status),
      [401, 404, 200],
    );
    assert.equal(await responses[2]?.text(), '');
  });

  it('names the basePath to set when the path reaches it under another prefix, and warns once', async (context) => {
    const warnings = captureWarnings(context, 'MAPBOX_SECURE_MOUNT');
    const paths = ['/api/mapbox/styles/v1/mapbox/streets-v12', '/api/mapbox/styles/v1/mapbox/streets-v12/', '/other'];
    const messages = await sequence(paths, async (path) => {
      const response = await endpoint().handleRequest(appRequest(path, { headers: { cookie: 'sid=1' } }));
      return ((await response.json()) as { message: string }).message;
    });
    const mismatch = 'received "/api/mapbox/styles/v1/…", but basePath is "/mapbox"; set basePath: "/api/mapbox"';
    assert.deepEqual(messages, [
      `Not found: ${mismatch}`,
      `Not found: ${mismatch}`,
      'Not found: this mapbox-secure handler serves paths under "/mapbox"',
    ]);
    await wait(10);
    assert.deepEqual(
      warnings.map((warning) => warning.message),
      [`mapbox-secure: answered 404: ${mismatch}`],
    );
  });

  it('says to match the letter case of basePath when only that differs, rather than to change basePath', async () => {
    const response = await endpoint().handleRequest(appRequest('/MAPBOX/styles/v1/mapbox/streets-v12'));
    assert.deepEqual(await response.json(), {
      message:
        'Not found: received "/MAPBOX/styles/v1/…", but basePath is "/mapbox"; match the letter case of basePath',
    });
  });

  it('looks for the Mapbox path only near the start, so long unmatched paths stay cheap', async () => {
    const deep = '/a/b/c/d/e/f/g/h/i/mapbox/styles/v1/mapbox/streets-v12';
    const long = `/x${'/a'.repeat(2_000)}`;
    const deepAnswer = await endpoint().handleRequest(appRequest(deep));
    const elapsed = await timed(() =>
      sequence(Array.from({ length: 20 }), () => endpoint().handleRequest(appRequest(long))),
    );
    assert.deepEqual(await deepAnswer.json(), {
      message: 'Not found: this mapbox-secure handler serves paths under "/mapbox"',
    });
    assert.ok(elapsed < 100, `20 long unmatched paths took ${Math.round(elapsed)} ms`);
  });

  it('sends bodies uncompressed under Next.js unless told otherwise, since Next.js drops Content-Encoding', async (context) => {
    useEnvironment(context, 'NEXT_RUNTIME')('nodejs');
    const encodings = await sequence([{}, { uncompressed: false }], async (extras) => {
      const web = appRequest(tile(3, 0), { headers: { cookie: 'sid=1', 'accept-encoding': 'gzip' } });
      const response = await endpoint().handleRequest(web, extras);
      await response.arrayBuffer();
      return response.headers.get('content-encoding');
    });
    assert.deepEqual(encodings, [null, 'gzip']);
  });

  it('asks Cloudflare Workers to send bodies as they are, instead of compressing them again', async (context) => {
    const constructed = context.mock.method(globalThis, 'Response');
    const statuses = await sequence([tile(3, 0), '/other'], async (path) => {
      const web = appRequest(path, { headers: { cookie: 'sid=1', 'accept-encoding': 'gzip' } });
      const response = await endpoint().handleRequest(web);
      await response.arrayBuffer();
      return response.status;
    });
    assert.deepEqual(statuses, [200, 404]);
    assert.deepEqual(
      constructed.mock.calls.map((call) => (call.arguments[1] as { encodeBody?: string }).encodeBody),
      ['manual', 'manual'],
    );
  });

  it('stops listening to the request signal once a streamed body ends or is cancelled, which Deno warns about', async () => {
    const listeners = await sequence(['read', 'cancel'], async (ending) => {
      const web = appRequest(tile(3, 0), { headers: { cookie: 'sid=1' } });
      const response = await endpoint().handleRequest(web);
      const before = getEventListeners(web.signal, 'abort').length;
      await (ending === 'read' ? response.arrayBuffer() : response.body?.cancel());
      await until(() => getEventListeners(web.signal, 'abort').length === 0, 500).catch(ignore);
      return [before, getEventListeners(web.signal, 'abort').length];
    });
    assert.deepEqual(listeners, [
      [1, 0],
      [1, 0],
    ]);
  });
});

describe('mapboxGlAssets', () => {
  it('redirects GL JS static files to the Mapbox CDN and nothing else', async (context) => {
    const server = await serveMounted(context, '/mapbox-gl-js', mapboxGlAssets().middleware);
    const responses = await Promise.all(
      ['/rtl_text_v1.0.0.wasm', '/building-gen/building_gen_v1.2.6.wasm', '/../secret.wasm', '/page.html'].map((path) =>
        request(`${server.url}/mapbox-gl-js${path}`),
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
  });
});
