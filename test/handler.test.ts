import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  createMapboxHandler,
  type MapboxEvent,
  type MapboxHandlerOptions,
  PLACEHOLDER_TOKEN,
  rules,
  TokenInBodyError,
  TrailingDataError,
  UnproductiveBodyError,
} from '../src/index.ts';
import {
  closeServer,
  ignore,
  listenOn,
  type MockMapbox,
  REAL_TOKEN,
  request,
  sequence,
  sku,
  startMockMapbox,
  startServer,
  TILE_BYTES,
  tile,
  until,
} from './helpers.ts';

type User = { id: string; plan: string };

const mockState: { mock?: MockMapbox } = {};
const mock = () => mockState.mock as MockMapbox;
before(async () => {
  mockState.mock = await startMockMapbox();
});
after(() => mock().close());
beforeEach(() => {
  mock().requests.length = 0;
  mock().use(undefined);
});

const setup = async (overrides: Partial<MapboxHandlerOptions<User>> = {}) => {
  const events: MapboxEvent<User>[] = [];
  const endpoint = createMapboxHandler<User>({
    accessToken: REAL_TOKEN,
    upstream: mock().url,
    authorize: (info) => {
      const header = info.headers.get('authorization');
      return header?.startsWith('User ')
        ? { id: header.slice(5), plan: header.endsWith('pro') ? 'pro' : 'free' }
        : false;
    },
    allow: [rules.mapRendering()],
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  const server = await startServer(endpoint.middleware);
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    request(`${server.url}${path}`, { method, headers: { authorization: 'User alice', ...headers } });
  return { server, events, get, close: server.close };
};

const upstreamCalls = (prefix: string) => mock().requests.filter((recorded) => recorded.path.startsWith(prefix));

describe('configuration', () => {
  const valid = { accessToken: REAL_TOKEN, authorize: () => true, allow: [rules.mapRendering()] };
  it('warns once when given a secret token, which maps never need', (context) => {
    const warnings = context.mock.method(process, 'emitWarning', ignore);
    createMapboxHandler({ ...valid, accessToken: 'sk.eyJ1IjoiYSJ9.secret' });
    createMapboxHandler({ ...valid, accessToken: 'sk.eyJ1IjoiYSJ9.secret' });
    assert.equal(warnings.mock.callCount(), 1);
  });

  it('fails fast on unsafe or incomplete configuration', () => {
    assert.throws(() => createMapboxHandler({ ...valid, authorize: undefined as never }), /`authorize` is required/);
    assert.throws(() => createMapboxHandler({ ...valid, allow: [] }), /non-empty/);
    assert.throws(() => createMapboxHandler({ ...valid, allow: [/\/styles\//] }), /anchored/);
    assert.throws(() => createMapboxHandler({ ...valid, accessToken: '' }), /accessToken/);
    assert.throws(() => createMapboxHandler({ ...valid, accessToken: PLACEHOLDER_TOKEN }), /placeholder/);
    assert.throws(() => createMapboxHandler({ ...valid, upstream: 'ftp://example.com' }), /http\(s\)/);
    assert.throws(() => createMapboxHandler({ ...valid, timeoutMs: 0 }), /timeoutMs/);
    assert.throws(() => createMapboxHandler({ ...valid, timeoutMs: 2 ** 31 }), /timeoutMs/);
    assert.throws(() => createMapboxHandler({ ...valid, allowlistMode: 'warn' as never }), /allowlistMode/);
    assert.throws(
      () => createMapboxHandler({ ...valid, allowedFetchSites: 'same-site' as never }),
      /allowedFetchSites/,
    );
    assert.throws(() => createMapboxHandler({ ...valid, allowedFetchSites: [] }), /allowedFetchSites/);
    assert.throws(() => createMapboxHandler({ ...valid, allowedFetchSites: ['nearby' as never] }), /allowedFetchSites/);
    assert.throws(
      () => createMapboxHandler({ ...valid, allow: [rules.mapRendering as never] }),
      /call it: rules\.mapRendering\(\)/,
      'a helper passed without parentheses must not silently allow everything',
    );
  });
});

describe('forwarding', () => {
  it('forwards only an exact allowlist of request headers, never browser credentials', async () => {
    const endpoint = await setup();
    try {
      const response = await endpoint.get(
        `/mapbox/styles/v1/mapbox/streets-v12?sdk=js-3.36.1&access_token=${PLACEHOLDER_TOKEN}`,
        {
          accept: 'application/json',
          'accept-language': 'en',
          'if-none-match': '"old"',
          'user-agent': 'test-agent',
          cookie: 'session=super-secret',
          'proxy-authorization': 'Basic c2VjcmV0',
          'x-mapbox-secure-token': 'pk.user.token',
          'x-api-key': 'app-key',
          'x-csrf-token': 'csrf',
          'x-forwarded-for': '203.0.113.9',
          origin: 'https://app.example.com',
          referer: 'https://app.example.com/private/page?id=42',
        },
      );
      assert.equal(response.status, 200);
      const [call] = upstreamCalls('/styles/');
      assert.deepEqual(Object.keys(call?.headers ?? {}).sort(), [
        'accept',
        'accept-encoding',
        'accept-language',
        'connection',
        'host',
        'if-none-match',
        'user-agent',
      ]);
      assert.equal(call?.headers['user-agent'], 'test-agent');
      assert.equal(call?.path, '/styles/v1/mapbox/streets-v12');
      assert.deepEqual(call?.query.getAll('access_token'), [REAL_TOKEN]);
      assert.equal(call?.query.get('sdk'), 'js-3.36.1');
    } finally {
      await endpoint.close();
    }
  });

  it('keeps the rest of the query string byte-for-byte', async () => {
    const endpoint = await setup({ allow: [rules.geocoding()] });
    try {
      await endpoint.get(
        '/mapbox/geocoding/v5/mapbox.places/a%20b.json?proximity=-73.9%2C40.7&types=address,poi&q=a+b',
      );
      assert.match(
        upstreamCalls('/geocoding/')[0]?.url ?? '',
        /\?proximity=-73\.9%2C40\.7&types=address,poi&q=a\+b&access_token=/,
      );
    } finally {
      await endpoint.close();
    }
  });

  it('supports a Referer for URL-restricted tokens and an upstream path prefix', async () => {
    const endpoint = await setup({ referer: 'https://app.example.com/', upstream: `${mock().url}/prefix/` });
    try {
      await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12');
      const [call] = mock().requests;
      assert.equal(call?.path, '/prefix/styles/v1/mapbox/streets-v12');
      assert.equal(call?.headers.referer, 'https://app.example.com/');
    } finally {
      await endpoint.close();
    }
  });
});

describe('token scrubbing', () => {
  it('removes the echoed token from bodies and headers, re-encoding as the browser prefers', async () => {
    const endpoint = await setup();
    try {
      const responses = await sequence(['br, gzip', 'gzip', ''], (acceptEncoding) =>
        endpoint.get(
          '/mapbox/v4/mapbox.mapbox-streets-v8.json?secure',
          acceptEncoding ? { 'accept-encoding': acceptEncoding } : {},
        ),
      );
      assert.deepEqual(
        responses.map((response) => response.headers['content-encoding']),
        ['br', 'gzip', undefined],
      );
      const style = await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', { 'accept-encoding': 'br, gzip' });
      assert.deepEqual(
        [style.headers['content-encoding'], style.headers.etag, style.headers.vary],
        ['br', 'W/"style-etag"', 'accept-encoding'],
        're-encoded bodies get a weak ETag and vary by encoding',
      );
      responses.forEach((response) => {
        assert.equal(response.status, 200);
        assert.ok(!response.raw.includes(REAL_TOKEN) && !response.text.includes(REAL_TOKEN), 'token leaked in body');
        assert.ok(!JSON.stringify(response.headers).includes(REAL_TOKEN), 'token leaked in headers');
        assert.equal(
          JSON.parse(response.text).tiles[0].length,
          `https://api.mapbox.com/v4/mapbox.mapbox-streets-v8/{z}/{x}/{y}.vector.pbf?access_token=${REAL_TOKEN}`.length,
        );
      });
      assert.ok(upstreamCalls('/v4/').every((call) => call.query.get('access_token') === REAL_TOKEN));
    } finally {
      await endpoint.close();
    }
  });

  it('scrubs binary and compressed bodies even when the token spans chunk boundaries', async () => {
    const endpoint = await setup();
    const secretInside = Buffer.concat([
      Buffer.alloc(65_500, 7),
      Buffer.from(`uri=?access_token=${REAL_TOKEN}%2E`),
      Buffer.alloc(9, 1),
    ]);
    const percentEncoded = Buffer.from(REAL_TOKEN.replaceAll('.', '%2E'));
    mock().use((_request, response, url) => {
      if (!url.pathname.endsWith('.glb')) return false;
      const encoded = url.searchParams.get('encoding');
      const body = Buffer.concat([secretInside, percentEncoded]);
      const payload =
        encoded === 'br' ? zlib.brotliCompressSync(body) : encoded === 'deflate' ? zlib.deflateSync(body) : body;
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        ...(encoded ? { 'content-encoding': encoded } : { 'content-length': String(payload.length) }),
      });
      const splitAt = encoded ? Math.floor(payload.length / 2) : 65_530;
      response.write(payload.subarray(0, splitAt));
      setTimeout(() => response.end(payload.subarray(splitAt)), 10);
      return true;
    });
    try {
      const responses = await sequence(['', 'br', 'deflate'], (encoding) =>
        endpoint.get(`/mapbox/3dtiles/v1/mapbox.buildings/14/1/2.glb?encoding=${encoding}`, {
          'accept-encoding': 'gzip',
        }),
      );
      responses.forEach((response) => {
        assert.equal(response.status, 200);
        assert.equal(response.body.length, secretInside.length + percentEncoded.length, 'redaction keeps byte length');
        assert.ok(!response.body.includes(REAL_TOKEN) && !response.body.includes(percentEncoded));
        assert.ok(response.body.subarray(0, 65_500).every((byte) => byte === 7));
      });
      assert.equal(responses[0]?.headers['content-length'], String(secretInside.length + percentEncoded.length));
      assert.equal(
        responses[0]?.headers['content-encoding'],
        undefined,
        'uncompressed upstream bodies are not compressed',
      );
      assert.equal(responses[1]?.headers['content-encoding'], 'gzip');
    } finally {
      await endpoint.close();
    }
  });

  it('streams tiles with safe response headers', async () => {
    const endpoint = await setup();
    try {
      const response = await endpoint.get(tile(1, 0), { 'accept-encoding': 'gzip, deflate, br' });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, TILE_BYTES);
      assert.equal(response.headers['content-type'], 'application/x-protobuf');
      assert.equal(
        response.headers['cache-control'],
        'private, max-age=43200',
        'shared caches must not store authenticated map content',
      );
      assert.equal(response.headers['content-encoding'], 'gzip');
      assert.equal(response.headers.etag, '"tile-etag"', 'compressed tiles pass through byte-for-byte');
      assert.equal(response.headers['content-length'], String(response.raw.length));
      assert.equal(response.headers['set-cookie'], undefined);
      assert.equal(response.headers['access-control-allow-origin'], undefined);
      assert.equal(response.headers['x-amz-cf-id'], undefined);
      assert.equal(response.headers['content-security-policy'], "sandbox; default-src 'none'");
    } finally {
      await endpoint.close();
    }
  });

  it('handles HEAD, 304 and upstream errors', async () => {
    const endpoint = await setup();
    mock().use((request, response, url) => {
      if (url.pathname.endsWith('/broken')) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ message: `Invalid token ${url.searchParams.get('access_token')}` }));
        return true;
      }
      if (request.headers['if-none-match'] !== '"style-etag"') return false;
      response.writeHead(304, { etag: '"style-etag"', 'cache-control': 'max-age=60' });
      response.end();
      return true;
    });
    try {
      const head = await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', {}, 'HEAD');
      assert.equal(head.status, 200);
      assert.equal(mock().requests.at(-1)?.method, 'HEAD');
      const notModified = await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', {
        'if-none-match': '"style-etag"',
      });
      assert.equal(notModified.status, 304);
      assert.equal(notModified.headers['cache-control'], 'private, max-age=60');
      const failed = await endpoint.get('/mapbox/styles/v1/mapbox/broken');
      assert.equal(failed.status, 401);
      assert.ok(!failed.text.includes(REAL_TOKEN));
    } finally {
      await endpoint.close();
    }
  });

  it('refuses redirects and unknown encodings, and reports timeouts and outages', async () => {
    const endpoint = await setup();
    const impatient = await setup({ timeoutMs: 150 });
    mock().use((_request, response, url) => {
      if (url.pathname.endsWith('/slow')) return true;
      if (url.pathname.endsWith('/headers-only')) {
        response.writeHead(200, { 'content-type': 'application/json' }).flushHeaders();
        return true;
      }
      if (url.pathname.endsWith('/zstd')) {
        response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'zstd' });
        response.end('opaque');
        return true;
      }
      response.writeHead(302, { location: 'https://evil.example.com/' });
      response.end();
      return true;
    });
    const closed = await startServer(ignore);
    await closed.close();
    const unreachable = await setup({ upstream: closed.url });
    try {
      const redirected = await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12');
      assert.equal(redirected.status, 502);
      assert.equal(redirected.headers.location, undefined);
      assert.equal((await endpoint.get('/mapbox/styles/v1/mapbox/zstd')).status, 502);
      assert.equal((await impatient.get('/mapbox/styles/v1/mapbox/slow')).status, 504);
      assert.equal((await impatient.get('/mapbox/styles/v1/mapbox/headers-only')).status, 504);
      assert.equal((await unreachable.get('/mapbox/styles/v1/mapbox/streets-v12')).status, 502);
      assert.deepEqual(
        [...endpoint.events, ...impatient.events, ...unreachable.events].map((event) => event.type),
        ['error', 'error', 'error', 'error', 'error'],
      );
      assert.deepEqual(
        impatient.events.map((event) => event.type === 'error' && event.status),
        [504, 504],
      );
    } finally {
      await Promise.all([endpoint.close(), impatient.close(), unreachable.close()]);
    }
  });

  it('uses the HTTP agent it is given and decodes x-gzip', async (context) => {
    const agent = new http.Agent();
    const connections = context.mock.method(agent, 'createConnection');
    const endpoint = await setup({ agent });
    mock().use((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/x-protobuf', 'content-encoding': 'x-gzip' });
      response.end(zlib.gzipSync(TILE_BYTES));
      return true;
    });
    try {
      const response = await endpoint.get(tile(81, 0), { 'accept-encoding': 'gzip' });
      assert.deepEqual(response.body, TILE_BYTES);
      assert.ok(connections.mock.callCount() > 0, 'requests went through the provided agent');
    } finally {
      await endpoint.close();
      agent.destroy();
    }
  });

  it('serves empty bodies labelled as compressed instead of failing to decode them', async () => {
    const endpoint = await setup();
    mock().use((_request, response, url) => {
      const column = Number(url.pathname.split('/')[4]);
      response.writeHead(200, {
        'content-type': column === 3 || column === 5 ? 'application/json' : 'application/x-protobuf',
        'content-encoding': column === 5 ? 'br' : 'gzip',
        ...(column === 1 ? { 'content-length': '0' } : {}),
      });
      response.end();
      return true;
    });
    try {
      const responses = await sequence(
        [
          { column: 1, accept: 'gzip' },
          { column: 2, accept: 'gzip' },
          { column: 3, accept: 'gzip' },
          { column: 4, accept: 'identity' },
          { column: 5, accept: 'br' },
        ],
        ({ column, accept }) => endpoint.get(tile(82, column), { 'accept-encoding': accept }),
      );
      assert.deepEqual(
        responses.map((response) => [response.status, response.body.length]),
        Array(5).fill([200, 0]),
      );
      assert.deepEqual(
        endpoint.events.map((event) => event.type),
        Array(5).fill('completed'),
      );
    } finally {
      await endpoint.close();
    }
  });

  it('reports compressed text cut off inside its compressed data as an error, even when the framing looks whole', async () => {
    const endpoint = await setup();
    const style = zlib.gzipSync(Buffer.from(JSON.stringify({ version: 8, layers: Array(2_000).fill({ id: 'x' }) })));
    const truncated = style.subarray(0, style.length >> 1);
    mock().use((_request, response) => {
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(truncated.length),
      });
      response.end(truncated);
      return true;
    });
    try {
      await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', { 'accept-encoding': 'br' }).catch(ignore);
      await until(() => endpoint.events.length > 0);
      assert.deepEqual(
        endpoint.events.map((event) => event.type),
        ['error'],
      );
    } finally {
      await endpoint.close();
    }
  });

  it('honours encodings the browser refuses and caps browser caching at 30 days', async () => {
    const endpoint = await setup();
    mock().use((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/x-protobuf', 'cache-control': 'max-age=99999999' });
      response.end(TILE_BYTES);
      return true;
    });
    try {
      const response = await endpoint.get(tile(80, 0), { 'accept-encoding': 'gzip;q=0, *' });
      assert.equal(response.headers['cache-control'], 'private, max-age=2592000');
      assert.equal(mock().requests.at(-1)?.headers['accept-encoding'], 'br, deflate');
    } finally {
      await endpoint.close();
    }
  });
});

describe('access control', () => {
  it('never calls Mapbox for anonymous requests, and fails closed when authorize or a rule throws', async () => {
    const endpoint = await setup();
    const broken = await setup({
      authorize: () => {
        throw new Error('session store down');
      },
    });
    const brokenRule = await setup({
      allow: [
        () => {
          throw new Error('feature flags down');
        },
      ],
    });
    try {
      const anonymous = await request(`${endpoint.server.url}/mapbox/styles/v1/mapbox/streets-v12`);
      assert.equal(anonymous.status, 401);
      assert.equal(anonymous.headers['cache-control'], 'no-store');
      assert.equal((await broken.get('/mapbox/styles/v1/mapbox/streets-v12')).status, 500);
      assert.equal((await brokenRule.get('/mapbox/styles/v1/mapbox/streets-v12')).status, 500);
      assert.equal(mock().requests.length, 0);
      assert.deepEqual(
        [...endpoint.events, ...broken.events, ...brokenRule.events].map((event) => event.type),
        ['denied', 'error', 'error'],
      );
    } finally {
      await Promise.all([endpoint.close(), broken.close(), brokenRule.close()]);
    }
  });

  it('refuses repeated query parameters, so rules see exactly what Mapbox gets', async () => {
    const endpoint = await setup({
      allow: [{ path: '/geocoding/v5/mapbox.places/*', when: (info) => Number(info.query.get('limit')) <= 5 }],
    });
    try {
      const path = '/mapbox/geocoding/v5/mapbox.places/x.json';
      const statuses = await sequence(['?limit=1', '?limit=10', '?limit=1&limit=10', '?limit=1&%6cimit=10'], (query) =>
        endpoint.get(`${path}${query}`).then((response) => response.status),
      );
      assert.deepEqual(statuses, [404, 403, 400, 400]);
      assert.equal(upstreamCalls('/geocoding/').length, 1);
    } finally {
      await endpoint.close();
    }
  });

  it('gives authorize the client token, sku and query without the secrets', async () => {
    const seen: Parameters<MapboxHandlerOptions<User>['authorize']>[0][] = [];
    const endpoint = await setup({
      authorize: (info) => {
        seen.push(info);
        return { id: 'alice', plan: 'free' };
      },
    });
    try {
      await endpoint.get(`${tile(3, 0)}&access_token=user-token&x=1`);
      await endpoint.get(`/mapbox/styles/v1/mapbox/streets-v12?access_token=${PLACEHOLDER_TOKEN}`);
      await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12?access_token=from-query', {
        'x-mapbox-secure-token': 'from-header',
        'x-mapbox-secure-sku': sku(4),
      });
      assert.deepEqual(
        seen.map(({ path, clientToken, sku: billingSku, query }) => ({
          path,
          clientToken,
          billingSku,
          query: query.toString(),
        })),
        [
          {
            path: '/v4/mapbox.mapbox-streets-v8/1/0/0.vector.pbf',
            clientToken: 'user-token',
            billingSku: sku(3),
            query: 'x=1',
          },
          { path: '/styles/v1/mapbox/streets-v12', clientToken: undefined, billingSku: undefined, query: '' },
          { path: '/styles/v1/mapbox/streets-v12', clientToken: 'from-header', billingSku: sku(4), query: '' },
        ],
      );
      assert.ok(seen[0]?.context instanceof http.IncomingMessage);
    } finally {
      await endpoint.close();
    }
  });

  it('enforces the allowlist with principal-aware rules', async () => {
    const endpoint = await setup({
      allow: [
        rules.styles('mapbox/streets-v12'),
        { name: 'pro-satellite', path: '/v4/mapbox.satellite.json', when: (info) => info.principal.plan === 'pro' },
      ],
    });
    try {
      const statuses = await sequence(
        [
          ['/mapbox/styles/v1/mapbox/streets-v12', 'User alice'],
          ['/mapbox/styles/v1/mapbox/outdoors-v12', 'User alice'],
          ['/mapbox/v4/mapbox.satellite.json', 'User alice'],
          ['/mapbox/v4/mapbox.satellite.json', 'User bob-pro'],
        ],
        async ([path = '', user = '']) => (await endpoint.get(path, { authorization: user })).status,
      );
      assert.deepEqual(statuses, [200, 403, 403, 200]);
      const served = endpoint.events.filter((event) => event.type === 'completed');
      assert.deepEqual(
        served.map((event) => [event.rule, event.request.principal.id, event.bytes > 0]),
        [
          ['styles(mapbox/streets-v12)', 'alice', true],
          ['pro-satellite', 'bob-pro', true],
        ],
      );
    } finally {
      await endpoint.close();
    }
  });

  it('report mode forwards non-allowlisted requests but still requires authorization', async () => {
    const endpoint = await setup({ allow: [rules.styles('mapbox/streets-v12')], allowlistMode: 'report' });
    try {
      assert.equal((await endpoint.get('/mapbox/styles/v1/mapbox/outdoors-v12')).status, 200);
      assert.equal((await request(`${endpoint.server.url}/mapbox/styles/v1/mapbox/outdoors-v12`)).status, 401);
      const [event] = endpoint.events.filter((candidate) => candidate.type === 'completed');
      assert.deepEqual([event?.rule, event?.allowlisted], [null, false]);
    } finally {
      await endpoint.close();
    }
  });

  it('says which rule applied when a request is cancelled or fails, as completed events do', async () => {
    mock().use((_request, _response, url) => url.pathname.endsWith('/slow'));
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      authorize: () => true,
      allow: [rules.styles('mapbox/*')],
      allowlistMode: 'report',
      timeoutMs: 200,
      onEvent: (event) => events.push(event),
    });
    const controller = new AbortController();
    const cancelled = endpoint.handleRequest(
      new Request('https://app.example.com/mapbox/styles/v1/acme/slow', { signal: controller.signal }),
    );
    await until(() => upstreamCalls('/styles/v1/acme/slow').length === 1);
    controller.abort();
    await cancelled;
    const timedOut = await endpoint.handleRequest(new Request('https://app.example.com/mapbox/styles/v1/mapbox/slow'));
    assert.equal(timedOut.status, 504);
    await until(() => events.length === 2);
    assert.deepEqual(
      events.map((event) => [event.type, 'rule' in event && event.rule, 'allowlisted' in event && event.allowlisted]),
      [
        ['cancelled', null, false],
        ['error', 'styles(mapbox/*)', true],
      ],
    );
  });

  it('blocks account APIs and path tricks no matter what the rules say', async () => {
    const endpoint = await setup({ allow: ['/**'] });
    try {
      const statuses = await sequence(
        [
          '/tokens/v2/acme',
          '/uploads/v1/acme',
          '/styles/v1/acme',
          '/styles/v1/a/..%2f..%2ftokens',
          '/styles/v1/%2e%2e/%2e%2e/tokens/v2/acme',
          '/styles//v1/x',
          '/styles/v1/a\\b',
          '/%64atasets/v1/acme',
          '/%74okens/v2/acme',
          '/TOKENS/v2/acme',
          '/scopes/v1/acme',
          '/statistics/v1/acme',
          '/styles/v2/acme',
          '/%66onts/v1/acme',
        ],
        async (path) => (await endpoint.get(`/mapbox${path}`)).status,
      );
      assert.deepEqual(statuses, [403, 403, 403, 400, 400, 400, 400, 403, 403, 403, 403, 403, 403, 403]);
      assert.equal(mock().requests.length, 0);
    } finally {
      await endpoint.close();
    }
  });

  it('refuses other methods, cross-site requests and tiles without a sku', async () => {
    const endpoint = await setup();
    try {
      const post = await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', {}, 'POST');
      assert.deepEqual([post.status, post.headers.allow], [405, 'GET, HEAD']);
      assert.equal(
        (await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', { 'sec-fetch-site': 'cross-site' })).status,
        403,
      );
      assert.equal(
        (await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', { 'sec-fetch-site': 'same-site' })).status,
        403,
        'sibling subdomains are refused by default',
      );
      assert.equal(
        (await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', { 'sec-fetch-site': 'same-origin' })).status,
        200,
      );
      assert.equal((await endpoint.get('/mapbox/v4/mapbox.mapbox-streets-v8/1/0/0.vector.pbf')).status, 403);
      assert.equal((await endpoint.get('/mapbox/%764/mapbox.mapbox-streets-v8/1/0/0.vector.pbf')).status, 403);
      assert.equal(upstreamCalls('/v4/').length, 0);
    } finally {
      await endpoint.close();
    }
    const subdomains = await setup({ allowedFetchSites: ['same-origin', 'same-site'] });
    try {
      assert.equal(
        (await subdomains.get('/mapbox/styles/v1/mapbox/streets-v12', { 'sec-fetch-site': 'same-site' })).status,
        200,
      );
    } finally {
      await subdomains.close();
    }
  });
});

describe('map sessions', () => {
  it("forwards the browser helper's map-session report with the real token, statelessly", async () => {
    const endpoint = await setup();
    try {
      await endpoint.get(tile(10, 0));
      assert.equal(upstreamCalls('/map-sessions/').length, 0, 'the server never reports sessions on its own');
      const reports = await sequence([1, 2], () => endpoint.get(`/mapbox/map-sessions/v1?sku=${sku(10)}`));
      assert.deepEqual(
        reports.map((response) => response.status),
        [200, 200],
      );
      assert.deepEqual(
        upstreamCalls('/map-sessions/').map((call) => [call.query.get('sku'), call.query.get('access_token')]),
        [
          [sku(10), REAL_TOKEN],
          [sku(10), REAL_TOKEN],
        ],
      );
      assert.ok(
        endpoint.events.some((event) => event.type === 'completed' && event.rule === 'map-sessions'),
        'reports show up as completed events, so apps can count map loads per user',
      );
    } finally {
      await endpoint.close();
    }
  });

  it('requires a valid sku and a signed-in user for map-session reports', async () => {
    const endpoint = await setup();
    try {
      assert.equal((await endpoint.get('/mapbox/map-sessions/v1')).status, 400);
      assert.equal((await endpoint.get('/mapbox/map-sessions/v1?sku=bad!')).status, 400);
      assert.equal((await request(`${endpoint.server.url}/mapbox/map-sessions/v1?sku=${sku(11)}`)).status, 401);
      assert.equal(upstreamCalls('/map-sessions/').length, 0);
    } finally {
      await endpoint.close();
    }
  });
});

describe('protocol edge cases', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  before(() => process.on('unhandledRejection', onUnhandled));
  after(() => process.off('unhandledRejection', onUnhandled));

  it('never forwards Range outside raster arrays, and refuses partial content there', async () => {
    const endpoint = await setup({ requireSku: false });
    mock().use((request, response, url) => {
      if (!url.pathname.endsWith('.mrt') && !url.searchParams.has('force206')) return false;
      response.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': 'bytes 0-9/10',
        'content-length': '10',
      });
      response.end(Buffer.from([request.headers.range ? 1 : 0, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
      return true;
    });
    try {
      await endpoint.get('/mapbox/v4/mapbox.mapbox-streets-v8.json', { range: 'bytes=0-40' });
      assert.equal(upstreamCalls('/v4/')[0]?.headers.range, undefined);
      const forced = await endpoint.get('/mapbox/v4/mapbox.mapbox-streets-v8.json?force206=1', { range: 'bytes=0-3' });
      assert.equal(forced.status, 502, 'a token could be reassembled from partial responses');
      const rasterArray = await endpoint.get('/mapbox/rasterarrays/v1/mapbox.gfs-winds/1/0/0.mrt', {
        range: 'bytes=0-3',
      });
      assert.deepEqual(
        [rasterArray.status, rasterArray.headers['content-range'], rasterArray.body[0]],
        [206, 'bytes 0-3/10', 1],
      );
    } finally {
      await endpoint.close();
    }
  });

  it('never lets partial responses be stitched back into the token', async () => {
    const endpoint = await setup({ requireSku: false });
    const body = Buffer.concat([Buffer.alloc(100, 'a'), Buffer.from(REAL_TOKEN), Buffer.alloc(100, 'b')]);
    const unsatisfiable = '{"message":"Range Not Satisfiable"}';
    mock().use((incoming, response, url) => {
      if (!url.pathname.endsWith('.mrt')) return false;
      if (Number(/^bytes=(\d+)-/.exec(String(incoming.headers.range))?.[1]) >= body.length) {
        response.writeHead(416, {
          'content-type': 'application/json',
          'content-range': `bytes */${body.length}`,
          'content-length': String(unsatisfiable.length),
        });
        response.end(unsatisfiable);
        return true;
      }
      const [, first = '', last = ''] = /^bytes=(\d*)-(\d*)$/.exec(String(incoming.headers.range)) ?? [];
      if (first === '' && last === '') {
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) });
        response.end(body);
        return true;
      }
      const narrowing = url.pathname.includes('mapbox.narrow') ? 10 : 0;
      const start = (first === '' ? Math.max(0, body.length - Number(last)) : Number(first)) + narrowing;
      const end = (first === '' || last === '' ? body.length - 1 : Math.min(Number(last), body.length - 1)) - narrowing;
      response.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': `bytes ${start}-${end}/${body.length}`,
        'content-length': String(end - start + 1),
      });
      response.end(body.subarray(start, end + 1));
      return true;
    });
    const path = '/mapbox/rasterarrays/v1/mapbox.gfs-winds/1/0/0.mrt';
    try {
      const stitched = await sequence(
        Array.from({ length: body.length - 2 }, (_unused, offset) => offset),
        async (offset) => (await endpoint.get(path, { range: `bytes=${offset}-${offset + 2}` })).body.subarray(0, 1),
      );
      const recovered = Buffer.concat(stitched).toString('latin1');
      assert.ok(
        REAL_TOKEN.split('.')
          .filter((segment) => segment.length >= 8)
          .every((segment) => !recovered.includes(segment.slice(0, 4)) && !recovered.includes(segment.slice(-4))),
        recovered,
      );
      const [suffix, open, many, empty, beyond] = await sequence(
        ['bytes=-50', 'bytes=150-', 'bytes=0-1, 5-6', 'bytes=-0', `bytes=${body.length + 5}-${body.length + 9}`],
        (range) => endpoint.get(path, { range }),
      );
      assert.deepEqual(
        [beyond?.status, beyond?.headers['content-range'], beyond?.body.length],
        [416, `bytes */${body.length}`, 0],
      );
      const far = await endpoint.get(path, { range: `bytes=${body.length * 2}-` });
      assert.deepEqual(
        [far.status, far.headers['content-range'], far.headers['content-length'], far.text],
        [416, `bytes */${body.length}`, String(unsatisfiable.length), unsatisfiable],
        "Mapbox's own 416 passes through",
      );
      const narrowed = await endpoint.get(path.replace('gfs-winds', 'narrow'), { range: 'bytes=150-160' });
      assert.equal(narrowed.status, 502, 'an upstream that ignores the extra margin is refused');
      assert.deepEqual(
        [suffix?.status, suffix?.headers['content-range'], suffix?.body.length, suffix?.body.toString().at(-1)],
        [206, `bytes ${body.length - 50}-${body.length - 1}/${body.length}`, 50, 'b'],
      );
      assert.deepEqual(
        [open?.status, open?.headers['content-range'], open?.headers['content-length'], open?.body.length],
        [206, `bytes 150-${body.length - 1}/${body.length}`, String(body.length - 150), body.length - 150],
      );
      assert.deepEqual(
        [many?.status, many?.body.length, empty?.status, empty?.body.length],
        [200, body.length, 200, body.length],
      );
      assert.ok(!many?.body.includes(REAL_TOKEN.split('.')[1] ?? ''));
    } finally {
      await endpoint.close();
    }
  });

  it('never reports a partial response that came up short as complete', async () => {
    const endpoint = await setup({ requireSku: false });
    mock().use((_incoming, response, url) => {
      if (!url.pathname.endsWith('.mrt')) return false;
      const lying = url.pathname.includes('mapbox.lying');
      response.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': 'bytes 0-199/1000',
        ...(lying ? { 'content-length': '100' } : {}),
      });
      response.end(Buffer.alloc(100, 1));
      return true;
    });
    try {
      const [short, lying] = await sequence(['short', 'lying'], (kind) =>
        endpoint
          .get(`/mapbox/rasterarrays/v1/mapbox.${kind}/1/0/0.mrt`, { range: 'bytes=0-149' })
          .catch(() => undefined),
      );
      assert.equal(lying?.status, 502);
      assert.equal(short, undefined, 'the browser never sees a clean end to a short range');
      await until(() => endpoint.events.length === 2);
      assert.deepEqual(
        endpoint.events.map((event) => event.type),
        ['error', 'error'],
      );
    } finally {
      await endpoint.close();
    }
  });

  it('aborts a compressed binary response containing the token instead of passing it through', async () => {
    const endpoint = await setup();
    const planted = Buffer.concat([Buffer.alloc(200_000, 5), Buffer.from(REAL_TOKEN), Buffer.alloc(200_000, 6)]);
    mock().use((_request, response, url) => {
      if (!url.pathname.endsWith('.glb')) return false;
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'br' });
      response.end(zlib.brotliCompressSync(planted));
      return true;
    });
    try {
      const response = await request(`${endpoint.server.url}/mapbox/3dtiles/v1/mapbox.buildings/14/1/2.glb`, {
        headers: { authorization: 'User alice', 'accept-encoding': 'br' },
      });
      assert.deepEqual([response.status, response.headers['content-encoding']], [502, undefined]);
      assert.ok(!REAL_TOKEN.split('.').some((segment) => segment.length >= 8 && response.raw.includes(segment)));
      await until(() => endpoint.events.length > 0);
      assert.deepEqual(
        endpoint.events.map(
          (event) => event.type === 'error' && [event.status, event.error instanceof TokenInBodyError],
        ),
        [[502, true]],
      );
    } finally {
      await endpoint.close();
    }
  });

  it('aborts compressed binary responses that hide data after the body or never produce any', async () => {
    const endpoint = await setup();
    const hidden = Buffer.concat([
      zlib.brotliCompressSync(Buffer.alloc(50_000, 1)),
      zlib.brotliCompressSync(Buffer.from(REAL_TOKEN)),
    ]);
    const noOutput = Buffer.concat([
      Buffer.from([0x78, 0x9c]),
      Buffer.alloc(2_000_000, Buffer.from([0, 0, 0, 0xff, 0xff])),
    ]);
    mock().use((_request, response, url) => {
      const trailing = url.pathname.includes('/1/1/');
      response.writeHead(200, {
        'content-type': 'application/x-protobuf',
        'content-encoding': trailing ? 'br' : 'deflate',
      });
      response.end(trailing ? hidden : noOutput);
      return true;
    });
    try {
      const received = await sequence([1, 2], (column) =>
        endpoint.get(tile(60, column), { 'accept-encoding': 'br, deflate' }).then(
          ({ raw }) => raw.length,
          () => 0,
        ),
      );
      assert.ok(received.every((length) => length < noOutput.length));
      await until(() => endpoint.events.length === 2);
      const [trailing, unproductive] = endpoint.events.map((event) =>
        event.type === 'error' ? event.error : undefined,
      );
      assert.ok(trailing instanceof TrailingDataError && unproductive instanceof UnproductiveBodyError);
    } finally {
      await endpoint.close();
    }
  });

  it('answers 502 for statuses Mapbox never sends, and 205 without a body, in every adapter', async () => {
    mock().use((_request, response, url) => {
      const status = Number(url.pathname.split('/').at(-1));
      if (!Number.isInteger(status)) return false;
      response.writeHead(status, { 'content-type': 'application/json', 'content-length': '19' });
      response.end('{"unexpected":true}');
      return true;
    });
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      authorize: () => true,
      allow: ['/styles/**'],
    });
    const server = await startServer(endpoint.middleware);
    try {
      const statuses = await sequence(['600', '999', '205'], async (status) => {
        const path = `/mapbox/styles/v1/mapbox/${status}`;
        const web = await endpoint.handleRequest(new Request(`https://app.example.com${path}`));
        const node = await request(`${server.url}${path}`);
        return [web.status, await web.text(), node.status, node.text];
      });
      assert.deepEqual(statuses, [
        [502, '{"message":"Unexpected response from Mapbox"}', 502, '{"message":"Unexpected response from Mapbox"}'],
        [502, '{"message":"Unexpected response from Mapbox"}', 502, '{"message":"Unexpected response from Mapbox"}'],
        [205, '', 205, ''],
      ]);
      const reset = await endpoint.handleRequest(new Request('https://app.example.com/mapbox/styles/v1/mapbox/205'));
      assert.equal(reset.headers.get('content-length'), null);
    } finally {
      await server.close();
    }
  });

  it('fails at once when an HTTP/1.1 upstream switches protocols instead of answering', {
    timeout: 2_000,
  }, async () => {
    const upstream = net.createServer((socket) => {
      socket.on('error', ignore).once('data', () => {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      });
    });
    const port = await listenOn(upstream);
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: `http://127.0.0.1:${port}`,
      http2: false,
      timeoutMs: 10_000,
      authorize: () => true,
      allow: ['/styles/**'],
      onEvent: (event) => events.push(event),
    });
    try {
      const response = await endpoint.handleRequest(
        new Request('https://app.example.com/mapbox/styles/v1/mapbox/streets-v12'),
      );
      assert.equal(response.status, 502);
      assert.deepEqual(
        events.map((event) => event.type),
        ['error'],
      );
    } finally {
      await closeServer(upstream);
    }
  });

  it('keeps the token out of the errors it reports, even when Mapbox sends it back in a malformed response', async () => {
    const upstream = net.createServer((socket) => {
      socket.on('error', ignore).once('data', () => {
        socket.end(`HTTP/1.1 200 OK\r\nX-Bad Header: ${REAL_TOKEN}\r\n\r\n`);
      });
    });
    const port = await listenOn(upstream);
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: `http://127.0.0.1:${port}`,
      http2: false,
      authorize: () => true,
      allow: ['/styles/**'],
      onEvent: (event) => events.push(event),
    });
    try {
      const response = await endpoint.handleRequest(
        new Request('https://app.example.com/mapbox/styles/v1/mapbox/streets-v12'),
      );
      assert.equal(response.status, 502);
      const texts = (value: unknown, depth = 0): string[] => {
        if (typeof value === 'string') return [value];
        if (value instanceof Uint8Array) return [Buffer.from(value).toString('latin1')];
        if (value === null || typeof value !== 'object' || depth > 6) return [];
        return Object.getOwnPropertyNames(value).flatMap((key) =>
          texts((value as Record<string, unknown>)[key], depth + 1),
        );
      };
      const careless = createMapboxHandler({
        accessToken: REAL_TOKEN,
        upstream: mock().url,
        authorize: () => {
          throw new Error(`could not check ${REAL_TOKEN}`, { cause: new Error(`because of ${REAL_TOKEN}`) });
        },
        allow: ['/styles/**'],
        onEvent: (thrown) => events.push(thrown),
      });
      await careless.handleRequest(new Request('https://app.example.com/mapbox/styles/v1/mapbox/streets-v12'));
      await until(() => events.length === 2);
      const reported = events.map((reportedEvent) => texts(reportedEvent.type === 'error' && reportedEvent.error));
      assert.ok(reported[0]?.some((text) => text.includes('Parse Error')));
      assert.ok(reported[1]?.some((text) => text.includes('because of pk.')));
      assert.ok(
        REAL_TOKEN.split('.')
          .filter((segment) => segment.length >= 8)
          .every((segment) => reported.flat().every((text) => !text.includes(segment))),
        'no part of the token anywhere in the reported errors',
      );
    } finally {
      await closeServer(upstream);
    }
  });

  it('keeps upstream connections alive across HEAD and 304 responses', async () => {
    const endpoint = await setup();
    mock().use((request, response) => {
      if (request.headers['if-none-match'] !== '"style-etag"') return false;
      response.writeHead(304, { etag: '"style-etag"' });
      response.end();
      return true;
    });
    try {
      const before = mock().connections();
      await sequence([1, 2, 3, 4, 5], () => endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', {}, 'HEAD'));
      await sequence([1, 2, 3, 4, 5], () =>
        endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', { 'if-none-match': '"style-etag"' }),
      );
      assert.ok(mock().connections() - before <= 1, `opened ${mock().connections() - before} connections`);
    } finally {
      await endpoint.close();
    }
  });

  it('survives an onEvent hook that throws or rejects', async () => {
    const endpoints = await Promise.all([
      setup({
        onEvent: async () => {
          throw new Error('logger down');
        },
      }),
      setup({
        onEvent: () => {
          throw new Error('logger down');
        },
      }),
    ]);
    try {
      const statuses = await Promise.all(endpoints.map(async (endpoint) => (await endpoint.get(tile(70, 0))).status));
      assert.deepEqual(statuses, [200, 200]);
      await new Promise(setImmediate);
      assert.deepEqual(unhandled, []);
    } finally {
      await Promise.all(endpoints.map((endpoint) => endpoint.close()));
    }
  });

  it('ends a response nobody reads once timeoutMs passes, with one error event', async () => {
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      timeoutMs: 500,
      authorize: () => true,
      allow: [rules.mapRendering()],
      onEvent: (event) => events.push(event),
    });
    const response = await endpoint.handleRequest(new Request(`https://app.example.com${tile(90, 0)}`));
    assert.equal(response.status, 200);
    await until(() => events.length > 0, 2000);
    assert.deepEqual(
      events.map((event) => event.type),
      ['error'],
    );
  });

  it('serves behind an HTTP/2 server without choking on pseudo-headers', async () => {
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      authorize: () => ({ id: 'alice' }),
      allow: [rules.mapRendering()],
    });
    const server = http2.createServer((request, response) => endpoint.middleware(request, response));
    const session = http2.connect(`http://127.0.0.1:${await listenOn(server)}`);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const stream = session.request({ ':path': '/mapbox/styles/v1/mapbox/streets-v12' }, { endStream: true });
        stream.once('response', (headers) => resolve(Number(headers[':status'])));
        stream.once('error', reject);
        stream.resume();
      });
      assert.equal(status, 200);
    } finally {
      session.destroy();
      await closeServer(server);
    }
  });
});
