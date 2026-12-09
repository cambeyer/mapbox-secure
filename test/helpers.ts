import assert from 'node:assert/strict';
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import { pipeline, type Transform, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { after, before, beforeEach, type TestContext } from 'node:test';
import zlib from 'node:zlib';
import { createMapboxHandler, type MapboxEvent, type MapboxHandlerOptions, rules } from '../src/index.ts';
import { closeServer, ignore, listenOn, wait } from './net.ts';

export { closeServer, ignore, listenOn, wait };

export const REAL_TOKEN = 'pk.eyJ1IjoicmVhbC1hY2NvdW50IiwiYSI6InJlYWwtdG9rZW4ifQ.REALsecretSIGNATURE_123-xyz';
export const TOKEN_SEGMENTS = REAL_TOKEN.split('.').filter((segment) => segment.length >= 8);
export const MASKED_TOKEN = REAL_TOKEN.split('.')
  .map((segment) => (segment.length >= 8 ? 'x'.repeat(segment.length) : segment))
  .join('.');
export const TILE_BYTES = Buffer.from([0x1a, 0x05, 0x0a, 0x03, 0x72, 0x6f, 0x61, 0x64, 0x00, 0xff, 0x10, 0x20]);

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
}

export type MockHandler = (request: IncomingMessage, response: ServerResponse, url: URL) => boolean;

export type MockResponder = (request: IncomingMessage, response: ServerResponse, url: URL) => void;

export interface MockMapbox {
  url: string;
  requests: RecordedRequest[];
  connections: () => number;
  use: (handler: MockHandler | undefined) => void;
  on: (matches: RegExp | ((request: IncomingMessage, url: URL) => boolean), respond: MockResponder) => void;
  close: () => Promise<void>;
}

export interface MockResponse {
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: Buffer, callback?: () => void): unknown;
  end(): unknown;
  end(chunk: Buffer): unknown;
  on(event: 'close', listener: () => void): unknown;
  destroy(error?: Error): unknown;
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
}

export interface Server {
  url: string;
  close: () => Promise<void>;
}

export const rawHttp1Upstream = async (context: TestContext, answer: (socket: net.Socket) => void) => {
  const upstream = net.createServer((socket) => {
    socket.on('error', ignore).once('data', () => answer(socket));
  });
  const port = await listenOn(upstream);
  context.after(() => closeServer(upstream));
  return `http://127.0.0.1:${port}`;
};

export const listen = async (server: http.Server): Promise<Server> => {
  const port = await listenOn(server);
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      return closeServer(server);
    },
  };
};

export const startServer = (listener: http.RequestListener): Promise<Server> => listen(http.createServer(listener));

const send = (
  request: IncomingMessage,
  response: ServerResponse,
  type: string,
  body: Buffer,
  headers: Record<string, string> = {},
  status = 200,
) => {
  const gzip = /\bgzip\b/.test(String(request.headers['accept-encoding'] ?? ''));
  const payload = gzip ? zlib.gzipSync(body) : body;
  response.writeHead(status, {
    'content-type': type,
    'content-length': String(payload.length),
    ...(gzip ? { 'content-encoding': 'gzip' } : {}),
    ...headers,
  });
  response.end(request.method === 'HEAD' ? undefined : payload);
  return true;
};

const defaultRoutes: MockHandler = (request, response, url) => {
  const token = url.searchParams.get('access_token') ?? '';
  const path = url.pathname;
  if (path === '/map-sessions/v1') return send(request, response, 'application/json', Buffer.from('{}'));
  if (/^\/styles\/v1\/[^/]+\/[^/]+$/.test(path)) {
    return send(
      request,
      response,
      'application/json; charset=utf-8',
      Buffer.from(JSON.stringify({ version: 8, name: 'Test' })),
      {
        'cache-control': 'max-age=300, s-maxage=900, public',
        etag: '"style-etag"',
        'set-cookie': 'tracking=1; Path=/',
        'access-control-allow-origin': '*',
      },
    );
  }
  const tilejson = /^\/v4\/([^/]+)\.json$/.exec(path);
  if (tilejson) {
    const tiles = [`https://api.mapbox.com/v4/${tilejson[1]}/{z}/{x}/{y}.vector.pbf?access_token=${token}`];
    return send(request, response, 'application/json', Buffer.from(JSON.stringify({ tilejson: '2.2.0', tiles })), {
      link: `<https://api.mapbox.com/v4/x.json?access_token=${token}>; rel="self"`,
    });
  }
  if (/^\/(?:v4|raster\/v1)\/[^/]+\/\d+\/\d+\/\d+/.test(path)) {
    return send(request, response, 'application/x-protobuf', TILE_BYTES, {
      'cache-control': 'max-age=43200,s-maxage=300,public',
      'set-cookie': 'tile=1',
      'access-control-allow-origin': '*',
      'x-amz-cf-id': 'internal',
      etag: '"tile-etag"',
    });
  }
  if (path.startsWith('/fonts/v1/')) return send(request, response, 'application/x-protobuf', Buffer.from([1, 2, 3]));
  return send(request, response, 'application/json', Buffer.from('{"message":"Not Found"}'), {}, 404);
};

export const startMockMapbox = async (context?: TestContext): Promise<MockMapbox> => {
  const requests: RecordedRequest[] = [];
  const routes: MockHandler[] = [];
  const counters = { connections: 0 };
  const httpServer = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://mock');
    requests.push({
      method: request.method ?? 'GET',
      url: request.url ?? '',
      path: url.pathname,
      query: url.searchParams,
      headers: request.headers,
    });
    if (!routes.some((route) => route(request, response, url))) defaultRoutes(request, response, url);
  });
  httpServer.on('connection', () => {
    counters.connections += 1;
  });
  const server = await listen(httpServer);
  context?.after(server.close);
  return {
    ...server,
    connections: () => counters.connections,
    requests,
    use: (handler) => {
      routes.splice(0, routes.length, ...(handler ? [handler] : []));
    },
    on: (matches, respond) => {
      routes.push((request, response, url) => {
        const applies = matches instanceof RegExp ? matches.test(url.pathname) : matches(request, url);
        if (applies) respond(request, response, url);
        return applies;
      });
    },
  };
};

export const useMockMapbox = () => {
  const state: { mock?: MockMapbox } = {};
  const mock = () => state.mock ?? assert.fail('the mock Mapbox has not started');
  before(async () => {
    state.mock = await startMockMapbox();
  });
  after(() => mock().close());
  beforeEach(() => {
    mock().requests.length = 0;
    mock().use(undefined);
  });
  return mock;
};

export const endpointWithEvents = <Principal = unknown>(options: Partial<MapboxHandlerOptions<Principal>>) => {
  const events: MapboxEvent<Principal>[] = [];
  const endpoint = createMapboxHandler({
    accessToken: REAL_TOKEN,
    authorize: () => true,
    allow: [rules.mapRendering()],
    onEvent: (event: MapboxEvent<Principal>) => events.push(event),
    ...options,
  } as MapboxHandlerOptions<Principal>);
  return { endpoint, events };
};

export const serve = async (context: TestContext, listener: http.RequestListener) => {
  const server = await startServer(listener);
  context.after(server.close);
  return server;
};

export const serveEndpoint = async <Principal = unknown>(
  context: TestContext,
  options: Partial<MapboxHandlerOptions<Principal>>,
) => {
  const { endpoint, events } = endpointWithEvents(options);
  const server = await serve(context, endpoint.middleware);
  return { endpoint, events, server, url: (path: string) => `${server.url}${path}` };
};

export interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  raw: Buffer;
  body: Buffer;
  text: string;
}

export const leaks = (data: Buffer | string) => TOKEN_SEGMENTS.some((segment) => data.includes(segment));

export const through = (transform: Transform, source: Iterable<Buffer> | AsyncIterable<Buffer>) =>
  new Promise<{ output: Buffer; error: Error | undefined }>((resolve) => {
    const output: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        output.push(chunk);
        callback();
      },
    });
    pipeline(source, transform, sink, (error) => resolve({ output: Buffer.concat(output), error: error ?? undefined }));
  });

const decoders: Record<string, () => Transform> = {
  gzip: zlib.createGunzip,
  br: zlib.createBrotliDecompress,
  deflate: zlib.createInflate,
};

export const decodeBody = async (raw: Buffer, encoding: string | undefined) => {
  const decoder = decoders[encoding ?? ''];
  return decoder && raw.length > 0 ? (await through(decoder(), [raw])).output : raw;
};

export const request = (
  url: string,
  { method = 'GET', headers = {} }: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> => {
  const { origin, hostname, port } = new URL(url);
  return new Promise<IncomingMessage>((resolve, reject) => {
    http
      .request({ hostname, port, path: url.slice(origin.length) || '/', method, headers }, resolve)
      .on('error', reject)
      .end();
  }).then(async (response) => {
    const raw = await buffer(response);
    const body = await decodeBody(raw, response.headers['content-encoding']);
    return { status: response.statusCode ?? 0, headers: response.headers, raw, body, text: body.toString('utf8') };
  });
};

export const captureWarnings = (context: TestContext, code?: string) => {
  const warnings: (Error & { code?: string })[] = [];
  const listener = (warning: Error & { code?: string }) => {
    if (code === undefined || warning.code === code) warnings.push(warning);
  };
  process.on('warning', listener);
  context.after(() => process.off('warning', listener));
  return warnings;
};

export const useEnvironment = (context: TestContext, name: string) => {
  const assign = (value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const previous = process.env[name];
  context.after(() => assign(previous));
  return assign;
};

export const cancelledStages = (events: MapboxEvent<unknown>[]) =>
  events.map((event) => (event.type === 'cancelled' ? event.stage : event.type));

export const onHeaderRead = (request: Request, listener: () => void) => {
  const read = request.headers.get.bind(request.headers);
  request.headers.get = (name) => {
    listener();
    return read(name);
  };
  return request;
};

export const appRequest = (path: string, init?: RequestInit) => new Request(`https://app.example.com${path}`, init);

export const sku = (index = 0) => `101abcdefgh${String(index).padStart(2, '0')}`;

export const tile = (index = 1, column = index) =>
  `/mapbox/v4/mapbox.mapbox-streets-v8/1/${column}/0.vector.pbf?sku=${sku(index)}`;

export const until = async (predicate: () => boolean, timeoutMs = 3000, started = performance.now()): Promise<void> => {
  if (predicate()) return;
  if (performance.now() - started > timeoutMs) throw new Error('until(): timed out');
  await wait(5);
  return until(predicate, timeoutMs, started);
};

export const timed = async (operation: () => unknown) => {
  const started = performance.now();
  await operation();
  return performance.now() - started;
};

export const sequence = <Item, Result>(items: Item[], operation: (item: Item) => Promise<Result>) =>
  items.reduce<Promise<Result[]>>(
    async (previous, item) => [...(await previous), await operation(item)],
    Promise.resolve([]),
  );

const xorshift = (value: number) => {
  const first = value ^ (value << 13);
  const second = first ^ (first >>> 17);
  return (second ^ (second << 5)) >>> 0;
};

export const randomFor = (index: number, seed = 1) => {
  const state = { value: xorshift((seed + Math.imul(index + 1, 0x9e3779b9)) >>> 0) || 1 };
  const below = (limit: number) => {
    state.value = xorshift(state.value);
    return Math.floor((state.value / 2 ** 32) * limit);
  };
  return {
    below,
    between: (low: number, high: number) => low + below(high - low),
    pick: <Item>(items: readonly Item[]) => items[below(items.length)] as Item,
    chance: (probability: number) => below(1_000) < probability * 1_000,
  };
};

export type Random = ReturnType<typeof randomFor>;
