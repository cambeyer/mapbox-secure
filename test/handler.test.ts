import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { after, before, beforeEach, describe, it } from 'node:test';
import util from 'node:util';
import vm from 'node:vm';
import zlib from 'node:zlib';
import {
  createMapboxHandler,
  type MapboxEvent,
  type MapboxHandlerOptions,
  mapboxGlAssets,
  OversizedBodyError,
  PLACEHOLDER_TOKEN,
  rules,
  TokenInBodyError,
  UnproductiveBodyError,
} from '../src/index.ts';
import { rewriteThreeDTileUrls } from '../src/tilejson.ts';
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
  wait,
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
    assert.throws(() => createMapboxHandler({ ...valid, timeoutMs: '100' as never }), /timeoutMs/);
    assert.throws(() => createMapboxHandler({ ...valid, timeoutMs: 0.5 }), /timeoutMs/);
    assert.throws(() => createMapboxHandler({ ...valid, allowlistMode: 'warn' as never }), /allowlistMode/);
    assert.throws(
      () => createMapboxHandler({ ...valid, allowedFetchSites: 'same-site' as never }),
      /allowedFetchSites/,
    );
    assert.throws(() => createMapboxHandler({ ...valid, allowedFetchSites: [] }), /allowedFetchSites/);
    assert.throws(() => createMapboxHandler({ ...valid, allowedFetchSites: ['nearby' as never] }), /allowedFetchSites/);
    assert.throws(() => createMapboxHandler({ ...valid, basePath: 123 as never }), /`basePath` must be a path/);
    assert.throws(
      () => createMapboxHandler({ ...valid, basePath: 'https://app.example.com/mapbox' }),
      /`basePath` must be a path/,
    );
    assert.throws(() => createMapboxHandler({ ...valid, basePath: '/mapbox?x=1' }), /`basePath` must be a path/);
    assert.throws(
      () => createMapboxHandler({ ...valid, upstream: 'https://user:secret@gateway.example.com' }),
      /must not contain credentials/,
    );
    assert.throws(() => createMapboxHandler({ ...valid, requireSku: 'yes' as never }), /true or false/);
    assert.throws(() => createMapboxHandler({ ...valid, http2: 1 as never }), /true or false/);
    assert.throws(() => createMapboxHandler({ ...valid, agent: {} as never }), /`agent` must be an http\.Agent/);
    assert.throws(() => createMapboxHandler({ ...valid, basePath: '/map box' }), /`basePath` must be a path/);
    assert.throws(() => createMapboxHandler({ ...valid, referer: 'not a url' }), /`referer`/);
    assert.throws(() => createMapboxHandler({ ...valid, agent: new http.Agent() }), /must match `upstream`/);
    assert.throws(() => rules.styles(42 as never), /"owner\/styleId" strings/);
    assert.throws(() => rules.tilesets(42 as never), /invalid tileset id/);
    assert.doesNotThrow(() =>
      createMapboxHandler({ ...valid, onEvent: undefined, basePath: undefined, referer: undefined }),
    );
    assert.throws(() => createMapboxHandler({ ...valid, referer: 'https://app.example.com/\nx' }), /`referer`/);
    assert.throws(() => createMapboxHandler({ ...valid, basepath: '/x' } as never), /has no option "basepath"/);
    ['http://api.mapbox.com', 'http://api.mapbox.com.', 'http://api.mapbox.com%2E/', 'http://API.MAPBOX.CN'].forEach(
      (upstream) => {
        assert.throws(() => createMapboxHandler({ ...valid, upstream }), /must use https/);
      },
    );
    assert.throws(
      () => createMapboxHandler({ ...valid, allow: [{ path: '/styles/**', When: () => false } as never] }),
      /has no field "When"/,
    );
    ['//mapbox', '/a/../b', '\\mapbox', '/a/./b', ' ', '//', '/mapbox/*', '/:tenant/mapbox'].forEach((basePath) => {
      assert.throws(() => createMapboxHandler({ ...valid, basePath }), /`basePath` must be a path/);
    });
    assert.doesNotThrow(() =>
      createMapboxHandler({ ...valid, requireSku: null, http2: null, onEvent: null, agent: null } as never),
    );
    assert.throws(() => mapboxGlAssets({ cnd: 'https://cdn.example.com' } as never), /has no option "cnd"/);
    assert.throws(() => createMapboxHandler({ ...valid, onEvent: 'log' as never }), /`onEvent` must be a function/);
    assert.throws(() => createMapboxHandler({ ...valid, allow: [{ path: 123 as never }] }), /glob string or a RegExp/);
    assert.throws(() => createMapboxHandler({ ...valid, allow: [{ when: 'x' as never }] }), /when must be a function/);
    assert.throws(
      () => createMapboxHandler({ ...valid, allow: [{ path: '/x', name: 5 as never }] }),
      /name must be a string/,
    );
    assert.throws(
      () => createMapboxHandler({ ...valid, allow: [{ path: null, when: null } as never] }),
      /needs a path/,
    );
    assert.doesNotThrow(() =>
      createMapboxHandler({
        ...valid,
        allow: [{ path: '/x', when: null, name: null } as never, { path: null, when: () => true } as never],
      }),
    );
    assert.throws(() => mapboxGlAssets({ cdn: 'https://cdn.example.com/x?y=1' }), /without a query/);
    assert.throws(() => mapboxGlAssets({ cdn: 'https://cdn.example.com/gl?' }), /without a query/);
    assert.throws(() => mapboxGlAssets({ cdn: 'https://cdn.example.com/gl#' }), /without a query/);
    assert.throws(() => mapboxGlAssets({ cdn: 'cdn.example.com' }), /http\(s\) URL/);
    assert.doesNotThrow(() => mapboxGlAssets(null as never));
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
      assert.equal(responses[1]?.raw[8], 4, 'gzip is written at its fastest level, like the fast Brotli');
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
      const compress = { gzip: zlib.gzipSync, br: zlib.brotliCompressSync, deflate: zlib.deflateSync }[encoded ?? ''];
      const payload = compress ? compress(body) : body;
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
      const glb = (encoding: string) =>
        `/mapbox/3dtiles/v1/mapbox.buildings/14/1/2.glb?encoding=${encoding}&sku=${sku(1)}`;
      const responses = await sequence(['', 'gzip'], (encoding) =>
        endpoint.get(glb(encoding), { 'accept-encoding': 'identity' }),
      );
      const refused = await sequence(['br', 'deflate'], (encoding) =>
        endpoint.get(glb(encoding), { 'accept-encoding': 'identity' }),
      );
      assert.deepEqual(
        refused.map((response) => response?.status),
        [502, 502],
        'only the gzip Mapbox is asked for is decoded',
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
      assert.equal(responses[1]?.headers['content-encoding'], undefined, 'decoded binary is not compressed again');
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

  it('handles HEAD, 304 and upstream errors, answering a Mapbox 401 with 502 so it never looks like signing out', async () => {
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
      const before = mock().requests.length;
      const head = await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', {}, 'HEAD');
      assert.equal(head.status, 200);
      assert.ok(
        mock()
          .requests.slice(before)
          .some((call) => call.method === 'HEAD'),
      );
      const notModified = await endpoint.get('/mapbox/styles/v1/mapbox/streets-v12', {
        'if-none-match': '"style-etag"',
      });
      assert.equal(notModified.status, 304);
      assert.equal(notModified.headers['cache-control'], 'private, max-age=60');
      const failed = await endpoint.get('/mapbox/styles/v1/mapbox/broken');
      assert.equal(failed.status, 502);
      assert.ok(!failed.text.includes(REAL_TOKEN));
      await until(() => endpoint.events.length > 0);
      const refused = endpoint.events.at(-1);
      assert.match(String(refused?.type === 'error' && refused.error), /Mapbox refused the access token/);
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
      if (url.pathname.endsWith('/echoed')) {
        response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': REAL_TOKEN });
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
      assert.equal((await endpoint.get('/mapbox/styles/v1/mapbox/echoed')).status, 502);
      assert.equal((await impatient.get('/mapbox/styles/v1/mapbox/slow')).status, 504);
      assert.equal((await impatient.get('/mapbox/styles/v1/mapbox/headers-only')).status, 504);
      assert.equal((await unreachable.get('/mapbox/styles/v1/mapbox/streets-v12')).status, 502);
      assert.deepEqual(
        [...endpoint.events, ...impatient.events, ...unreachable.events].map((event) => event.type),
        ['error', 'error', 'error', 'error', 'error', 'error'],
      );
      const echoed = String(endpoint.events[2]?.type === 'error' && endpoint.events[2].error).toLowerCase();
      assert.ok(
        REAL_TOKEN.split('.')
          .filter((segment) => segment.length >= 8)
          .every((segment) => !echoed.includes(segment.toLowerCase())),
        `the token echoed in a header stays out of the error: ${echoed}`,
      );
      assert.deepEqual(
        impatient.events.map((event) => event.type === 'error' && [event.status, String(event.error)]),
        [
          [504, 'Error: Mapbox did not respond within timeoutMs'],
          [504, 'Error: No progress for timeoutMs'],
        ],
      );
    } finally {
      await Promise.all([endpoint.close(), impatient.close(), unreachable.close()]);
    }
  });

  it('never sends a request for an https upstream over a connection without TLS', async (context) => {
    const received: Buffer[] = [];
    const sockets: net.Socket[] = [];
    const listener = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('data', (chunk: Buffer) => received.push(chunk));
    });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const { port } = listener.address() as net.AddressInfo;
    class ForwardingAgent extends http.Agent {}
    const agent = Object.assign(new ForwardingAgent(), { protocol: 'https:' });
    context.mock.method(agent, 'createConnection', () => net.connect(port, '127.0.0.1'));
    const events: MapboxEvent[] = [];
    const mapbox = createMapboxHandler({
      accessToken: REAL_TOKEN,
      agent,
      authorize: () => true,
      allow: [rules.mapRendering()],
      onEvent: (event) => events.push(event),
    });
    try {
      const response = await mapbox.handleRequest(new Request(`https://app.example.com${tile(1)}`));
      assert.equal(response.status, 502);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(Buffer.concat(received).length, 0);
      assert.match(String(events[0]?.type === 'error' && events[0].error), /without TLS/);
    } finally {
      sockets.forEach((socket) => {
        socket.destroy();
      });
      listener.close();
      agent.destroy();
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
        'content-encoding': 'gzip',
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
      const call = upstreamCalls('/v4/').find((candidate) => candidate.query.get('sku') === sku(80));
      assert.equal(call?.headers['accept-encoding'], 'identity', 'Mapbox is only ever asked for gzip');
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

  it('refuses repeated or bracketed query parameters, so rules see exactly what Mapbox gets', async () => {
    const endpoint = await setup({
      allow: [{ path: '/geocoding/v5/mapbox.places/*', when: (info) => Number(info.query.get('limit')) <= 5 }],
    });
    try {
      const path = '/mapbox/geocoding/v5/mapbox.places/x.json';
      const statuses = await sequence(
        [
          '?limit=1',
          '?limit=10',
          '?limit=1&limit=10',
          '?limit=1&%6cimit=10',
          '?limit[]=10',
          '?limit%5B%5D=10&limit=1',
          '?access_token[]=pk.mine',
          '?&?limit=1&limit=10',
          '???limit=1&limit=10',
          '?access_token=x&?limit=1&limit=10',
          '?sku=x&?limit=10',
          '?limit=1]=x',
          '?limit=1%5d=x',
          '?limit=1%5D%3Dx',
          `?limit=1${'&'.repeat(200)}`,
          `?limit=1${'&'.repeat(199)}`,
        ],
        (query) => endpoint.get(`${path}${query}`).then((response) => response.status),
      );
      assert.deepEqual(statuses, [404, 403, 400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 403, 400, 404]);
      assert.equal(upstreamCalls('/geocoding/').length, 2);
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
      assert.equal((await endpoint.get('/mapbox/3dtiles/v1/mapbox.mapbox-3dbuildings-v1/14/1/2.glb')).status, 403);
      assert.equal((await endpoint.get('/mapbox/%764/mapbox.mapbox-streets-v8/1/0/0.vector.pbf')).status, 403);
      assert.equal(upstreamCalls('/v4/').length, 0);
    } finally {
      await endpoint.close();
    }
    const reporting = await setup({ allowlistMode: 'report' });
    try {
      const statuses = await sequence(
        [
          '/1.0/0/0.png',
          '/%2B1/0/0.png',
          '/1/0/0e0.png',
          '/tilequery/-122.4,37.8.json',
          '/-122.4,37.8,10/1/600x400.png',
        ],
        (tail) => reporting.get(`/mapbox/v4/mapbox.satellite${tail}`).then((response) => response.status),
      );
      assert.deepEqual(statuses.slice(0, 3), [403, 403, 403], 'tile coordinates Mapbox reads as numbers need a sku');
      assert.deepEqual(
        statuses.slice(3).map((status) => status === 403),
        [false, false],
        'other paths under a tile prefix do not',
      );
    } finally {
      await reporting.close();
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
      assert.equal(
        (await endpoint.get(`/mapbox/MAP-SESSIONS/V1?sku=${sku(12)}`)).status,
        403,
        'only the exact path skips the rules',
      );
      assert.equal(upstreamCalls('/map-sessions/').length + upstreamCalls('/MAP-SESSIONS/').length, 0);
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
        etag: '"layer"',
        'cache-control': 'max-age=43200',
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
        [
          beyond?.status,
          beyond?.headers['content-range'],
          beyond?.body.length,
          beyond?.headers.etag,
          beyond?.headers['cache-control'],
        ],
        [416, `bytes */${body.length}`, 0, undefined, 'no-store'],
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
      assert.equal(short?.status, 502, 'a short range that fails before any byte is sent gets a clean 502');
      await until(() => endpoint.events.length === 2);
      assert.deepEqual(
        endpoint.events.map((event) => event.type === 'error' && event.status),
        [502, 502],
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
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' });
      response.end(zlib.gzipSync(planted));
      return true;
    });
    try {
      const response = await request(
        `${endpoint.server.url}/mapbox/3dtiles/v1/mapbox.buildings/14/1/2.glb?sku=${sku(1)}`,
        {
          headers: { authorization: 'User alice', 'accept-encoding': 'gzip' },
        },
      );
      assert.deepEqual([response.status, response.headers['content-encoding']], [502, undefined]);
      assert.match(response.text, /Unexpected response from Mapbox/);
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

  it('aborts compressed responses that expand far beyond any map content', async () => {
    const endpoint = await setup();
    const bomb = zlib.gzipSync(Buffer.alloc(80 * 1024 * 1024), { level: 1 });
    mock().use((_request, response, url) => {
      const text = url.pathname.includes('/1/1/');
      response.writeHead(200, {
        'content-type': text ? 'application/json' : 'application/x-protobuf',
        'content-encoding': 'gzip',
      });
      response.end(bomb);
      return true;
    });
    try {
      await sequence([1, 2], (column) => endpoint.get(tile(61, column), { 'accept-encoding': 'gzip' }).catch(ignore));
      await until(() => endpoint.events.length === 2);
      assert.deepEqual(
        endpoint.events.map(
          (event) =>
            event.type === 'error' &&
            event.error instanceof OversizedBodyError &&
            event.error.name === 'OversizedBodyError',
        ),
        [true, true],
      );
    } finally {
      await endpoint.close();
    }
  });

  it('masks the start of a token at the end of any body, but not endings too short to guess from', async () => {
    const endpoint = await setup();
    const signature = REAL_TOKEN.split('.')[2] ?? '';
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/endings/')) return false;
      const body = `{"a":"${signature.slice(0, Number(url.pathname.split('/').at(-1)))}`;
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) });
      response.end(body);
      return true;
    });
    try {
      const [short, long] = await sequence(['7', '8'], (length) =>
        endpoint.get(`/mapbox/styles/v1/endings/${length}`, { 'accept-encoding': 'identity' }),
      );
      assert.equal(short?.text, `{"a":"${signature.slice(0, 7)}`);
      assert.equal(long?.text, `{"a":"${'x'.repeat(8)}`);
    } finally {
      await endpoint.close();
    }
  });

  it('caps decompression well below what a hostile tile could expand to, and never re-compresses binary', async () => {
    const endpoint = await setup();
    const bomb = zlib.gzipSync(Buffer.alloc(30 * 1024 * 1024));
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/1/7/')) return false;
      response.writeHead(200, { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' });
      response.end(url.pathname.includes('/1/7/1') ? bomb : zlib.gzipSync(TILE_BYTES));
      return true;
    });
    try {
      const plain = await endpoint.get(tile(62, 7), { 'accept-encoding': 'br' });
      assert.deepEqual(
        [plain.headers['content-encoding'], Buffer.from(plain.raw).equals(TILE_BYTES)],
        [undefined, true],
      );
      await endpoint.get(tile(63, 7).replace('/1/7/0', '/1/7/1'), { 'accept-encoding': 'gzip' }).catch(ignore);
      await until(() => endpoint.events.length === 2);
      const failed = endpoint.events.at(-1);
      assert.ok(failed?.type === 'error' && failed.error instanceof OversizedBodyError);
    } finally {
      await endpoint.close();
    }
  });

  it('aborts compressed binary responses that hide data after the body or never produce any', async () => {
    const endpoint = await setup();
    const bodies = {
      1: Buffer.concat([zlib.gzipSync(Buffer.alloc(50_000, 1)), Buffer.from('harmless trailing bytes')]),
      2: Buffer.concat([zlib.gzipSync(Buffer.alloc(50_000, 1)), Buffer.from(REAL_TOKEN)]),
      3: Buffer.concat([
        Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3]),
        Buffer.alloc(2_000_000, Buffer.from([0, 0, 0, 0xff, 0xff])),
      ]),
    };
    mock().use((_request, response, url) => {
      const column = Number(url.pathname.split('/')[4]) as 1 | 2 | 3;
      response.writeHead(200, { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' });
      response.end(bodies[column]);
      return true;
    });
    try {
      const received = await sequence([1, 2, 3], (column) =>
        endpoint.get(tile(60, column), { 'accept-encoding': 'gzip' }).then(
          ({ raw }) => raw.length,
          () => 0,
        ),
      );
      assert.ok(
        received.every((length) => length < 1_000),
        String(received),
      );
      await until(() => endpoint.events.length === 3);
      const [trailing, token, unproductive] = endpoint.events.map((event) =>
        event.type === 'error' ? event.error : undefined,
      );
      assert.match(String(trailing), /incorrect header check/);
      assert.ok(token instanceof TokenInBodyError && unproductive instanceof UnproductiveBodyError);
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

  it('ends a response nobody reads after four times timeoutMs, as the browser giving up', async () => {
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
    await wait(1_200);
    assert.equal(events.length, 0, 'a slow browser gets four times timeoutMs');
    await until(() => events.length > 0, 4_000);
    assert.deepEqual(
      events.map((event) => event.type === 'cancelled' && event.stage),
      ['streaming'],
    );
    const failure = await response.arrayBuffer().catch((error: Error) => error);
    assert.deepEqual(
      failure instanceof Error && [failure.name, (failure as NodeJS.ErrnoException).code],
      ['AbortError', 'ERR_STREAM_PREMATURE_CLOSE'],
      'frameworks treat it as a cancellation: Next.js by its name, Hono by its code',
    );
  });

  it('reports as cancelled bytes only what was written to the response', async (context) => {
    const bodyBytes = 8_000_000;
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/counted-reader/')) return false;
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bodyBytes) });
      response.end(Buffer.alloc(bodyBytes, 3));
      return true;
    });
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      timeoutMs: 200,
      authorize: () => true,
      allow: ['/v4/**'],
      requireSku: false,
      onEvent: (event) => events.push(event),
    });
    const writes: { calls: readonly { arguments: readonly unknown[] }[] }[] = [];
    const server = http.createServer((request, response) => {
      writes.push(context.mock.method(response, 'write').mock);
      endpoint.middleware(request, response);
    });
    const client = net.connect(await listenOn(server), '127.0.0.1').on('error', ignore);
    try {
      client.write('GET /mapbox/v4/counted-reader/1/0/0.vector.pbf HTTP/1.1\r\nHost: app.example.com\r\n\r\n');
      client.pause();
      await until(() => events.length === 1, 5_000);
      const written = writes
        .flatMap((spy) => spy.calls)
        .reduce((total, call) => total + ((call.arguments[0] as Buffer | undefined)?.length ?? 0), 0);
      const [event] = events;
      assert.equal(event?.type, 'cancelled');
      assert.equal(event?.type === 'cancelled' && event.bytes, written);
    } finally {
      client.destroy();
      server.close();
    }
  });

  it('cuts off a response a browser stopped reading without an error frameworks would log', async () => {
    const bodyBytes = 40_000_000;
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/stopped-reader/')) return false;
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bodyBytes) });
      response.end(Buffer.alloc(bodyBytes, 3));
      return true;
    });
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      timeoutMs: 100,
      authorize: () => true,
      allow: ['/v4/**'],
      requireSku: false,
      onEvent: (event) => events.push(event),
    });
    const path = '/mapbox/v4/stopped-reader/1/0/0.vector.pbf';
    const socketErrors: Error[] = [];
    const plain = http.createServer((request, response) => {
      request.socket.on('error', (error) => socketErrors.push(error));
      endpoint.middleware(request, response);
    });
    const multiplexed = http2.createServer(endpoint.middleware);
    const listening = async (server: net.Server) => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return (server.address() as net.AddressInfo).port;
    };
    const [plainPort, multiplexedPort] = [await listening(plain), await listening(multiplexed)];
    const client = net.connect(plainPort, '127.0.0.1').on('error', ignore);
    const session = http2.connect(`http://127.0.0.1:${multiplexedPort}`).on('error', ignore);
    try {
      client.write(`GET ${path} HTTP/1.1\r\nHost: app.example.com\r\n\r\n`);
      client.pause();
      const stream = session.request({ ':path': path }).on('error', ignore);
      stream.pause();
      await until(() => events.length === 2, 5_000);
      await until(() => stream.closed, 2_000);
      assert.deepEqual(
        events.map((event) => event.type === 'cancelled' && event.stage),
        ['streaming', 'streaming'],
      );
      assert.equal(socketErrors.length, 0);
      assert.equal(stream.rstCode, http2.constants.NGHTTP2_CANCEL);
    } finally {
      client.destroy();
      session.destroy();
      plain.close();
      multiplexed.close();
    }
  });

  it('fails a response Mapbox stops sending after timeoutMs, however much the browser took before', async () => {
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/goes-quiet/')) return false;
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.write(Buffer.alloc(1_024, 1));
      return true;
    });
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      timeoutMs: 400,
      authorize: () => true,
      allow: ['/v4/**'],
      requireSku: false,
      onEvent: (event) => events.push(event),
    });
    const started = performance.now();
    const response = await endpoint.handleRequest(
      new Request('https://app.example.com/mapbox/v4/goes-quiet/1/0/0.vector.pbf'),
    );
    await response.arrayBuffer().catch(ignore);
    const elapsed = performance.now() - started;
    await until(() => events.length === 1);
    assert.equal(events[0]?.type, 'error');
    assert.ok(elapsed < 700, `failed after ${Math.round(elapsed)} ms`);
  });

  it('cancels a browser that stopped reading after four times timeoutMs, not later', async () => {
    const bodyBytes = 40_000_000;
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/paused-reader/')) return false;
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bodyBytes) });
      response.end(Buffer.alloc(bodyBytes, 3));
      return true;
    });
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      timeoutMs: 500,
      authorize: () => true,
      allow: ['/v4/**'],
      requireSku: false,
      onEvent: (event) => events.push(event),
    });
    const server = http.createServer(endpoint.middleware);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1').on('error', ignore);
    try {
      const started = performance.now();
      client.write('GET /mapbox/v4/paused-reader/1/0/0.vector.pbf HTTP/1.1\r\nHost: app.example.com\r\n\r\n');
      client.pause();
      await until(() => events.length === 1, 5_000);
      const elapsed = performance.now() - started;
      assert.equal(events[0]?.type, 'cancelled');
      assert.ok(elapsed > 1_900 && elapsed < 2_350, `cancelled after ${Math.round(elapsed)} ms`);
    } finally {
      client.destroy();
      server.close();
    }
  });

  it('cancels a stopped browser after four times timeoutMs behind an HTTP/2 server too', async () => {
    const bodyBytes = 40_000_000;
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/paused-h2-reader/')) return false;
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bodyBytes) });
      response.end(Buffer.alloc(bodyBytes, 3));
      return true;
    });
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      timeoutMs: 500,
      authorize: () => true,
      allow: ['/v4/**'],
      requireSku: false,
      onEvent: (event) => events.push(event),
    });
    const server = http2.createServer(endpoint.middleware);
    const session = http2.connect(`http://127.0.0.1:${await listenOn(server)}`).on('error', ignore);
    try {
      const started = performance.now();
      session.request({ ':path': '/mapbox/v4/paused-h2-reader/1/0/0.vector.pbf' }).on('error', ignore).pause();
      await until(() => events.length === 1, 5_000);
      const elapsed = performance.now() - started;
      assert.equal(events[0]?.type, 'cancelled');
      assert.ok(elapsed > 1_900 && elapsed < 2_350, `cancelled after ${Math.round(elapsed)} ms`);
    } finally {
      session.destroy();
      server.close();
    }
  });

  it('reports an empty body nobody reads as cancelled, like any other unread body', async () => {
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/empty-unread/')) return false;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end();
      return true;
    });
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      timeoutMs: 200,
      authorize: () => true,
      allow: ['/styles/**'],
      onEvent: (event) => events.push(event),
    });
    const response = await endpoint.handleRequest(
      new Request('https://app.example.com/mapbox/styles/v1/empty-unread/style'),
    );
    assert.equal(response.status, 200);
    await until(() => events.length === 1, 5_000);
    assert.deepEqual(
      events.map((event) => event.type === 'cancelled' && event.stage),
      ['streaming'],
    );
  });

  it('cancels a stopped browser even while Mapbox keeps trickling data', async () => {
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/trickle/')) return false;
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      const timer = setInterval(() => response.write(Buffer.alloc(1_024, 1)), 100);
      response.on('close', () => clearInterval(timer));
      return true;
    });
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      timeoutMs: 300,
      authorize: () => true,
      allow: ['/v4/**'],
      requireSku: false,
      onEvent: (event) => events.push(event),
    });
    const started = performance.now();
    const response = await endpoint.handleRequest(
      new Request('https://app.example.com/mapbox/v4/trickle/1/0/0.vector.pbf'),
    );
    assert.equal(response.status, 200);
    await until(() => events.length === 1, 10_000);
    const elapsed = performance.now() - started;
    assert.deepEqual(
      events.map((event) => event.type === 'cancelled' && event.stage),
      ['streaming'],
    );
    assert.ok(elapsed < 3_000, `cancelled after ${Math.round(elapsed)} ms`);
  });

  it('keeps serving a browser on a slow link that reads the whole time', async () => {
    const bodyBytes = 1_200_000;
    mock().use((_request, response, url) => {
      if (!url.pathname.includes('/slow-link/')) return false;
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bodyBytes) });
      response.end(Buffer.alloc(bodyBytes, 3));
      return true;
    });
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      timeoutMs: 200,
      authorize: () => true,
      allow: ['/v4/**'],
      requireSku: false,
      onEvent: (event) => events.push(event),
    });
    const path = join(tmpdir(), `mapbox-secure-slow-${process.pid}-${Date.now()}.sock`);
    const server = http.createServer(endpoint.middleware);
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      const received = await new Promise<number>((resolve) => {
        const tally = { bytes: 0 };
        const socket = net.connect(path, () => {
          socket.write('GET /mapbox/v4/slow-link/1.bin HTTP/1.1\r\nHost: app.example.com\r\nConnection: close\r\n\r\n');
        });
        socket.pause();
        socket.on('close', () => resolve(tally.bytes)).on('error', ignore);
        const sip = (): void => {
          const chunk: Buffer | null = socket.read(15_000) ?? socket.read();
          tally.bytes += chunk?.length ?? 0;
          if (!socket.destroyed) setTimeout(sip, 50);
        };
        sip();
      });
      await until(() => events.length === 1);
      assert.equal(events[0]?.type, 'completed');
      assert.ok(received > bodyBytes, `the browser got ${received} bytes`);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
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

describe('paths, caching and reported errors', () => {
  it('treats one trailing slash as no slash, so redirects to slashed URLs keep working', async () => {
    const endpoint = await setup();
    try {
      const statuses = await sequence(
        [
          '/mapbox/styles/v1/mapbox/streets-v12/',
          `/mapbox/map-sessions/v1/?sku=${sku(3)}`,
          '/mapbox/styles/v1/mapbox/',
          '/mapbox/styles/v1/mapbox/streets-v12//',
        ],
        async (path) => (await endpoint.get(path)).status,
      );
      assert.deepEqual(statuses, [200, 200, 403, 400]);
      assert.deepEqual(
        mock().requests.map((call) => call.path),
        ['/styles/v1/mapbox/streets-v12', '/map-sessions/v1'],
      );
    } finally {
      await endpoint.close();
    }
  });

  it("routes TileJSON's absolute 3D tile URLs through the endpoint, as GL JS does for mapbox:// ones", async () => {
    const endpoint = await setup();
    const tilejson = (token: string) =>
      JSON.stringify({
        tiles: [
          `http://a.tiles.mapbox.com/3dtiles/v1/mapbox.mapbox-3d-events/{z}/{x}/{y}.glb?access_token=${token}`,
          `https://b.tiles.mapbox.com/3dtiles/v1/mapbox.mapbox-3d-events/{z}/{x}/{y}.glb?access_token=${token}&worldview=US`,
          `https://a.tiles.mapbox.com/v4/mapbox.mapbox-streets-v8/{z}/{x}/{y}.vector.pbf?access_token=${token}`,
          `https://api.mapbox.cn/3dtiles/v1/mapbox.mapbox-3d-events/{z}/{x}/{y}.glb?access_token=${token}`,
        ],
      });
    mock().use((_request, response, url) => {
      if (!url.pathname.endsWith('.json')) return false;
      const body = Buffer.from(tilejson(url.searchParams.get('access_token') ?? ''));
      const gzip = url.pathname.includes('gzipped');
      response.writeHead(200, {
        'content-type': 'application/json',
        etag: '"tilejson"',
        ...(gzip ? { 'content-encoding': 'gzip' } : { 'content-length': String(body.length) }),
      });
      response.end(gzip ? zlib.gzipSync(body) : body);
      return true;
    });
    try {
      const responses = await sequence(['mapbox.mapbox-3d-events', 'mapbox.gzipped-events'], (tileset) =>
        endpoint.get(`/mapbox/v4/${tileset}.json?language=fr`),
      );
      responses.forEach((response) => {
        const { tiles } = JSON.parse(response.text) as { tiles: string[] };
        assert.deepEqual(tiles.slice(0, 2), [
          'mapbox://3dtiles/mapbox.mapbox-3d-events/{z}/{x}/{y}.glb',
          'mapbox://3dtiles/mapbox.mapbox-3d-events/{z}/{x}/{y}.glb?worldview=US',
        ]);
        assert.match(tiles[2] ?? '', /^https:\/\/a\.tiles\.mapbox\.com\/v4\/.*access_token=pk\.x+\.x+$/);
        assert.equal(tiles[3], 'mapbox://3dtiles/mapbox.mapbox-3d-events/{z}/{x}/{y}.glb');
        assert.equal(response.headers['content-length'], undefined);
        assert.equal(response.headers.etag, 'W/"tilejson"');
      });
    } finally {
      await endpoint.close();
    }
  });

  it('rewrites TileJSON in linear time, and leaves documents that are not JSON alone', async () => {
    const rewrite = async (text: string) =>
      (await buffer(Readable.from([Buffer.from(text)]).pipe(rewriteThreeDTileUrls()))).toString('utf8');
    const hostile = JSON.stringify({ tiles: [`${'https://a.mapbox.com/3dtiles/v1/'.repeat(16_000)} `] });
    const started = performance.now();
    assert.equal(await rewrite(hostile), hostile);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2_000, `a 512 KB TileJSON took ${Math.round(elapsed)} ms`);
    const broken = '{"tiles":["https://a.tiles.mapbox.com/3dtiles/v1/x/{z}/{x}/{y}.glb"]';
    assert.equal(await rewrite(broken), broken);
    const latin1 = Buffer.from([...Buffer.from('{"name":"caf'), 0xe9, 0xff, 0x80, ...Buffer.from('"}')]);
    assert.deepEqual(await buffer(Readable.from([latin1]).pipe(rewriteThreeDTileUrls())), latin1);
  });

  it('keeps Mapbox freshness, capping what is left of it at 30 days', async (context) => {
    const endpoint = await setup();
    const zone = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    context.after(() => {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    });
    const date = new Date('2026-01-01T00:00:00Z');
    context.mock.timers.enable({ apis: ['Date'], now: date });
    const later = (seconds: number) => new Date(date.getTime() + seconds * 1000).toUTCString();
    const year = 'max-age=31536000';
    const cases: Record<string, Record<string, string>> = {
      '1': { 'cache-control': 'public', expires: later(3_600), age: '120' },
      '2': { 'cache-control': 'public', expires: later(400 * 86_400), age: '120' },
      '3': { 'cache-control': 'public', expires: 'never', age: '120' },
      '4': { 'cache-control': year, age: '12388558' },
      '5': { 'cache-control': year, age: 'abc' },
      '6': { 'cache-control': 'public', 'last-modified': later(-730 * 86_400), age: '120' },
      '7': { 'cache-control': 'max-age=abc', expires: later(3_600) },
      '8': { 'last-modified': later(-730 * 86_400) },
      '9': { 'cache-control': 'max-age=43200' },
      '10': { 'cache-control': 'must-revalidate', 'last-modified': later(-730 * 86_400) },
      '11': { pragma: 'no-cache', 'last-modified': later(-730 * 86_400) },
      '12': { 'cache-control': 'max-age=600', vary: '*' },
      '13': { 'cache-control': 'max-age=2592000, stale-while-revalidate=31536000, stale-if-error=18000' },
      '14': { 'cache-control': 'max-age=60, stale-while-revalidate=abc' },
      '15': { 'cache-control': year, date: later(-100 * 86_400) },
      '16': { 'cache-control': 'max-age=600', pragma: 'no-cache' },
      '17': { 'cache-control': 'max-age=600', vary: 'Accept-Encoding, *' },
      '18': { 'cache-control': 'no-store, max-age=60' },
      '19': { 'cache-control': 'max-age="60"' },
      '20': { 'cache-control': 'max-age=60, stale-while-revalidate="30"' },
      '21': { 'cache-control': 'public', expires: '2027' },
      '22': { 'cache-control': 'public', expires: 'Thu Jan  1 01:00:00 2026' },
      '23': { 'cache-control': 'public', expires: 'Thursday, 01-Jan-26 02:00:00 GMT' },
      '24': { 'cache-control': 'public', 'last-modified': '2024-01-01' },
      '25': { 'cache-control': 'private="set-cookie, x-foo", max-age=60' },
      '26': { 'cache-control': 'no-cache="foo, max-age=100' },
      '27': { 'cache-control': 'no-cache="a\\"b", max-age=100' },
    };
    mock().use((_request, response, url) => {
      const headers = cases[url.pathname.split('/').at(-2) ?? ''];
      if (headers === undefined) return false;
      const status = { '8': 503, '9': 404, '18': 404 }[url.pathname.split('/').at(-2) ?? ''] ?? 200;
      response.writeHead(status, { 'content-type': 'application/x-protobuf', date: date.toUTCString(), ...headers });
      response.end(TILE_BYTES);
      return true;
    });
    try {
      const responses = await sequence(
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
        (index) => endpoint.get(tile(index)),
      );
      assert.deepEqual(
        responses.map(({ headers }) => [headers['cache-control'], headers.expires, headers.age]),
        [
          ['private, max-age=3600', undefined, '120'],
          ['private, max-age=2592120', undefined, '120'],
          ['private, max-age=0', undefined, '120'],
          ['private, max-age=14980558', undefined, '12388558'],
          ['private, max-age=2592000', undefined, '0'],
          ['private, max-age=2592120', undefined, '120'],
          ['private, max-age=0', undefined, '0'],
          ['private, no-cache', undefined, '0'],
          ['private, no-cache', undefined, '0'],
          ['private, must-revalidate', undefined, '0'],
          ['private, no-cache', undefined, '0'],
          ['private, no-cache', undefined, '0'],
          ['private, max-age=2592000, stale-while-revalidate=2592000, stale-if-error=18000', undefined, '0'],
          ['private, max-age=60', undefined, '0'],
          ['private, max-age=11232000', undefined, '0'],
          ['private, no-cache', undefined, '0'],
          ['private, no-cache', undefined, '0'],
          ['private, no-store', undefined, '0'],
          ['private, max-age=0', undefined, '0'],
          ['private, max-age=60', undefined, '0'],
          ['private, max-age=0', undefined, '0'],
          ['private, max-age=3600', undefined, '0'],
          ['private, max-age=7200', undefined, '0'],
          ['private, max-age=0', undefined, '0'],
          ['private, max-age=60', undefined, '0'],
          ['private, no-cache', undefined, '0'],
          ['private, no-cache="a\\"b", max-age=100', undefined, '0'],
        ],
      );
      assert.ok(
        responses
          .filter((_response, index) => index !== 14)
          .every(({ headers }) => headers.date === date.toUTCString()),
        'Date passes through',
      );
    } finally {
      await endpoint.close();
    }
  });

  it("answers a 304 with the validators the browser's cached copy has", async () => {
    const endpoint = await setup();
    mock().use((request, response, url) => {
      if (request.headers['if-none-match'] === undefined) return false;
      const variants: Record<string, Record<string, string>> = {
        bare: { age: '100' },
        long: { 'cache-control': 'max-age=31536000' },
        expires: { expires: new Date(Date.now() + 3_600_000).toUTCString() },
        encoded: { 'cache-control': 'max-age=60', 'content-encoding': 'gzip' },
        unfresh: {
          'cache-control': 'public',
          'last-modified': new Date(Date.now() - 2 * 365 * 86_400_000).toUTCString(),
        },
        brotli: { 'cache-control': 'max-age=60', 'content-encoding': 'br' },
        ranged: { 'cache-control': 'max-age=60', 'content-range': 'bytes 0-1/2' },
      };
      const extra = variants[url.pathname.split('/').at(-1) ?? ''] ?? { 'cache-control': 'max-age=60' };
      response.writeHead(304, { etag: '"style-etag"', ...extra });
      response.end();
      return true;
    });
    try {
      const style = '/mapbox/styles/v1/mapbox/streets-v12';
      const weak = await endpoint.get(style, { 'if-none-match': 'W/"style-etag"', 'accept-encoding': 'br' });
      const strong = await endpoint.get(style, { 'if-none-match': '"style-etag"' });
      assert.deepEqual(
        [weak.status, weak.headers.etag, weak.headers.vary, weak.headers.age],
        [304, 'W/"style-etag"', 'accept-encoding', undefined],
      );
      assert.deepEqual(
        [strong.status, strong.headers.etag, strong.headers.vary],
        [304, '"style-etag"', 'accept-encoding'],
      );
      const bare = await endpoint.get('/mapbox/styles/v1/mapbox/bare', { 'if-none-match': '"style-etag"' });
      assert.deepEqual(
        [bare.status, bare.headers['cache-control'], bare.headers.age],
        [304, undefined, undefined],
        "a 304 without Cache-Control keeps the browser's stored freshness and age",
      );
      const [long, expires] = await sequence(['long', 'expires'], (name) =>
        endpoint.get(`/mapbox/styles/v1/mapbox/${name}`, { 'if-none-match': '"style-etag"' }),
      );
      assert.deepEqual(
        [long?.headers['cache-control'], long?.headers.age],
        ['private, max-age=2592000', '0'],
        'a capped 304 resets the stored age, so the cap counts from now',
      );
      assert.equal(expires?.headers['cache-control'], undefined, 'a 304 with only Expires keeps the stored max-age');
      const encoded = await endpoint.get('/mapbox/styles/v1/mapbox/encoded', {
        'if-none-match': '"style-etag"',
        'accept-encoding': 'br',
      });
      assert.deepEqual(
        [encoded.status, encoded.headers['content-encoding'], encoded.headers.etag],
        [304, undefined, '"style-etag"'],
        'a 304 has no body to label, and keeps the validator the browser sent',
      );
      const [unfresh, brotli, ranged] = await sequence(['unfresh', 'brotli', 'ranged'], (name) =>
        endpoint.get(`/mapbox/styles/v1/mapbox/${name}`, { 'if-none-match': '"style-etag"' }),
      );
      assert.deepEqual(
        [unfresh?.status, unfresh?.headers['cache-control']],
        [304, undefined],
        'a 304 without freshness keeps the capped freshness the browser stored',
      );
      assert.deepEqual(
        [brotli?.status, ranged?.status],
        [304, 304],
        'headers describing a body never turn a 304 into an error',
      );
    } finally {
      await endpoint.close();
    }
  });

  it('refuses transfer codings other than chunked, which would hide the token from scrubbing', async () => {
    const compressed = zlib.gzipSync(Buffer.from(JSON.stringify({ tiles: [`?access_token=${REAL_TOKEN}`] })));
    const upstream = net.createServer((socket) => {
      socket.on('error', ignore).once('data', () => {
        socket.end(
          Buffer.concat([
            Buffer.from(
              'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: gzip, chunked\r\n\r\n',
            ),
            Buffer.from(`${compressed.length.toString(16)}\r\n`),
            compressed,
            Buffer.from('\r\n0\r\n\r\n'),
          ]),
        );
      });
    });
    const port = await listenOn(upstream);
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: `http://127.0.0.1:${port}`,
      http2: false,
      authorize: () => true,
      allow: ['/v4/**'],
      onEvent: (event) => events.push(event),
    });
    try {
      const response = await endpoint.handleRequest(new Request('https://app.example.com/mapbox/v4/x.json'));
      const body = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, 502);
      assert.ok(!body.includes(compressed.subarray(10, 40)));
      await until(() => events.length === 1);
      assert.match(String(events[0]?.type === 'error' && events[0].error), /transfer-encoding "gzip, chunked"/);
    } finally {
      await closeServer(upstream);
    }
  });

  it("never hands the app Mapbox's raw parse errors, which can quote the token", async () => {
    const body = Buffer.from(JSON.stringify({ tiles: [`?access_token=${REAL_TOKEN}`] }));
    const upstream = net.createServer((socket) => {
      socket.on('error', ignore).once('data', () => {
        const opening = Buffer.from(`{"padding":"${'x'.repeat(4_000)}",`);
        socket.write(
          Buffer.concat([
            Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n'),
            Buffer.from(`${opening.length.toString(16)}\r\n`),
            opening,
            Buffer.from('\r\n'),
          ]),
        );
        setTimeout(() => {
          socket.end(Buffer.concat([Buffer.from(`${body.length.toString(16)}\r\n`), body, Buffer.from('\r\nzz\r\n')]));
        }, 50);
      });
    });
    const port = await listenOn(upstream);
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: `http://127.0.0.1:${port}`,
      http2: false,
      authorize: () => true,
      allow: ['/styles/**'],
      requireSku: false,
    });
    const clientErrors: unknown[] = [];
    const server = http.createServer(endpoint.middleware).on('clientError', (error) => clientErrors.push(error));
    const seen = (value: unknown, depth = 0): boolean =>
      Buffer.isBuffer(value) || typeof value === 'string'
        ? value.includes(REAL_TOKEN)
        : depth < 6 &&
          typeof value === 'object' &&
          value !== null &&
          Reflect.ownKeys(value).some((key) => seen(Reflect.get(value, key), depth + 1));
    try {
      const response = await endpoint.handleRequest(
        new Request('https://app.example.com/mapbox/styles/v1/mapbox/streets-v12', {
          headers: { 'accept-encoding': 'identity' },
        }),
      );
      const failure = await response.arrayBuffer().catch((error: unknown) => error);
      assert.ok(failure instanceof Error && !seen(failure), 'the web stream fails with a generic error');
      const front = await listenOn(server);
      await fetch(`http://127.0.0.1:${front}/mapbox/styles/v1/mapbox/streets-v12`, {
        headers: { 'accept-encoding': 'identity' },
      })
        .then((answer) => answer.arrayBuffer())
        .catch(ignore);
      await wait(50);
      assert.ok(!clientErrors.some(seen), 'the server sees no raw parse error');
    } finally {
      server.close();
      await closeServer(upstream);
    }
  });

  it('never serves Mapbox script, so JSONP cannot run on the app origin', async () => {
    const endpoint = await setup();
    mock().use((_request, response, url) => {
      if (!url.pathname.endsWith('.grid.json')) return false;
      const listed = url.pathname.includes('mapbox.listed');
      response.writeHead(200, {
        'content-type': listed ? 'text/plain, text/javascript' : 'text/javascript; charset=utf-8',
      });
      response.end("/**/ typeof alert === 'function' && alert({});");
      return true;
    });
    try {
      const jsonp = await endpoint.get(
        `/mapbox/v4/mapbox.mapbox-streets-v8/1/0/0.grid.json?sku=${sku(1)}&callback=alert`,
      );
      assert.equal(jsonp.status, 502);
      const listed = await endpoint.get(`/mapbox/v4/mapbox.listed/1/0/0.grid.json?sku=${sku(2)}`);
      assert.equal(listed.status, 502, 'browsers run the last type in a list, so any script type is refused');
      const call = upstreamCalls('/v4/').find((candidate) => candidate.path.endsWith('.grid.json'));
      assert.ok(call !== undefined && call.query.get('callback') === null, 'callback is never forwarded');
    } finally {
      await endpoint.close();
    }
  });

  it('reads the token a request presents the same way for every caller, refusing repeated token parameters', async () => {
    const seen: unknown[] = [];
    const endpoint = await setup({
      authorize: (info) => {
        seen.push(info.clientToken);
        return { id: 'alice', plan: 'free' };
      },
    });
    try {
      const withEmptyHeader = await endpoint.get(`${tile(1)}&access_token=pk.someone.signature`, {
        'x-mapbox-secure-token': '',
      });
      assert.deepEqual([withEmptyHeader.status, seen], [200, [undefined]], 'an empty header is the presented token');
      const [repeatedToken, repeatedSku] = await sequence(
        [`${tile(2)}&access_token=pk.a.b&access_token=pk.c.d`, `${tile(3)}&sku=${sku(4)}`],
        (path) => endpoint.get(path),
      );
      assert.deepEqual([repeatedToken?.status, repeatedSku?.status], [400, 400]);
    } finally {
      await endpoint.close();
    }
  });

  it('releases a compressed tile one upstream chunk behind, not two', async () => {
    const endpoint = await setup();
    const compressed = zlib.gzipSync(randomBytes(48_000));
    const third = Math.floor(compressed.length / 3);
    const finish = Promise.withResolvers<void>();
    mock().use((_request, response, url) => {
      if (!url.pathname.endsWith('.glb')) return false;
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' });
      response.write(compressed.subarray(0, third));
      setTimeout(() => response.write(compressed.subarray(third, 2 * third)), 30);
      void finish.promise.then(() => response.end(compressed.subarray(2 * third)));
      return true;
    });
    const received = { bytes: 0 };
    try {
      const done = new Promise<number>((resolve, reject) => {
        http
          .get(
            `${endpoint.server.url}/mapbox/3dtiles/v1/mapbox.buildings/14/1/2.glb?sku=${sku(1)}`,
            { headers: { authorization: 'User alice', 'accept-encoding': 'gzip' } },
            (response) => {
              response.on('data', (chunk: Buffer) => {
                received.bytes += chunk.length;
              });
              response.on('end', () => resolve(received.bytes)).on('error', reject);
            },
          )
          .on('error', reject);
      });
      await until(() => received.bytes > 0, 2_000);
      assert.ok(received.bytes <= third, 'only the first chunk was released');
      finish.resolve();
      assert.equal(await done, compressed.length);
    } finally {
      finish.resolve();
      await endpoint.close();
    }
  });

  it('reports errors as clean copies that keep useful fields but none of the token', async () => {
    const tokenUrl = `https://api.mapbox.com/?access_token=${REAL_TOKEN}`;
    const loop = new Error(`loop ${REAL_TOKEN}`);
    loop.cause = loop;
    const thrown = [
      Object.freeze(
        Object.assign(new TypeError(`bad ${REAL_TOKEN}`), {
          code: 'E_LEAKY',
          status: 500,
          config: { url: tokenUrl },
          location: new URL(tokenUrl),
          raw: Buffer.from(REAL_TOKEN),
          [Symbol('secret')]: REAL_TOKEN,
          cause: { detail: `token ${REAL_TOKEN}`, nested: { url: tokenUrl } },
        }),
      ),
      new DOMException(`aborted ${REAL_TOKEN}`, 'AbortError'),
      new AggregateError([{ url: tokenUrl }, new Error(REAL_TOKEN)], `several ${REAL_TOKEN}`),
      { message: `plain ${REAL_TOKEN}`, url: new URL(tokenUrl) },
      Object.defineProperty(new Error('getter'), 'detail', { get: () => REAL_TOKEN, enumerable: true }),
      [...Array(12)].reduce<Error>((cause) => new Error(`level ${REAL_TOKEN}`, { cause }), new Error(REAL_TOKEN)),
      new Error('from a URL', { cause: new URL(tokenUrl) }),
      loop,
      new Error('wrapped values', {
        cause: { bytes: new Uint16Array(Buffer.from(REAL_TOKEN)), text: Object(REAL_TOKEN), [tokenUrl]: 503 },
      }),
      new (class LeakyError extends RangeError {
        toJSON() {
          return { url: tokenUrl };
        }
        [util.inspect.custom]() {
          return tokenUrl;
        }
      })('custom class'),
      new Proxy(new Error('trap'), {
        getPrototypeOf: () => {
          throw new Error(REAL_TOKEN);
        },
      }),
      new Error('binary cause', { cause: new Uint16Array(Buffer.from(REAL_TOKEN)) }),
      vm.runInNewContext(`new TypeError(${JSON.stringify(`realm ${REAL_TOKEN}`)})`),
      new AggregateError(new Array(100_000).fill(new Error('one of many')), 'many'),
      [...Array(4)].reduce<Error>(
        (inner) => new AggregateError(new Array(100).fill(inner), 'nested'),
        new Error('shared leaf'),
      ),
      null,
    ];
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock().url,
      authorize: (info) => {
        throw thrown[Number(info.query.get('case'))];
      },
      allow: ['/styles/**'],
      onEvent: (event) => events.push(event),
    });
    await sequence(
      thrown.map((_value, index) => index),
      (index) => endpoint.handleRequest(new Request(`https://app.example.com/mapbox/styles/v1/a/b?case=${index}`)),
    );
    await until(() => events.length === thrown.length);
    const reported = events.map((event) => (event.type === 'error' ? event.error : undefined));
    const shown = util.inspect(reported, { depth: Number.POSITIVE_INFINITY, showHidden: true, getters: true });
    assert.ok(
      REAL_TOKEN.split('.')
        .filter((segment) => segment.length >= 8)
        .every((segment) => !shown.includes(segment) && !shown.includes(Buffer.from(segment).toString('hex'))),
      'no part of the token anywhere in the reported errors',
    );
    const [leaky, domException, aggregate] = reported as [Record<string, unknown>, DOMException, AggregateError];
    assert.ok(
      leaky instanceof TypeError && domException instanceof DOMException && aggregate instanceof AggregateError,
    );
    assert.deepEqual([domException.name, domException.code], ['AbortError', 20]);
    assert.match(String((reported[7] as Error).message), /^loop pk\.x+\.x+$/);
    const chainLength = (value: unknown, length = 0): number =>
      value instanceof Error && length < 100 ? chainLength(value.cause, length + 1) : length;
    assert.ok(chainLength(reported[7]) <= 10, 'a cause that loops is copied only a few levels deep');
    assert.deepEqual((reported[8] as Error).cause, {});
    const custom = reported[9] as Error;
    assert.ok(custom instanceof RangeError && !('toJSON' in custom), 'class code never runs on the copy');
    assert.deepEqual([custom.name, custom.message], ['RangeError', 'custom class']);
    assert.ok(JSON.stringify(reported.slice(0, 10)).length > 0);
    assert.match(
      String((reported[10] as Error).message),
      /could not be copied safely/,
      'even a hostile thrown Proxy reports cleanly',
    );
    assert.equal((reported[11] as Error).cause, undefined);
    assert.equal(reported[15], null, 'a thrown null is reported as null');
    assert.equal((reported[13] as AggregateError).errors.length, 100, 'only the first items of a long list are copied');
    assert.match(String((reported[12] as Error).message), /^realm pk\.x+\.x+$/, 'errors from another realm too');
    assert.match(String((reported[6] as Error).cause), /^https:\/\/api\.mapbox\.com\/\?access_token=pk\.x+\.x+$/);
    assert.deepEqual([leaky.code, leaky.status, leaky.config, leaky.raw], ['E_LEAKY', 500, undefined, undefined]);
    assert.match(String(leaky.message), /^bad pk\.x+\.x+$/);
    assert.match(domException.message, /^aborted pk\./);
    assert.equal(aggregate.errors.length, 2);
  });
});
