import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import { after, before, beforeEach, type TestContext } from 'node:test';
import zlib from 'node:zlib';
import { createMapboxHandler, type MapboxEvent, type MapboxHandlerOptions, rules } from '../src/index.ts';
import { closeServer, ignore, listenOn, wait } from './net.ts';

export { closeServer, ignore, listenOn, wait };

export const REAL_TOKEN = 'pk.eyJ1IjoicmVhbC1hY2NvdW50IiwiYSI6InJlYWwtdG9rZW4ifQ.REALsecretSIGNATURE_123-xyz';
export const TOKEN_SEGMENTS = REAL_TOKEN.split('.').filter((segment) => segment.length >= 8);
export const TILE_BYTES = Buffer.from([0x1a, 0x05, 0x0a, 0x03, 0x72, 0x6f, 0x61, 0x64, 0x00, 0xff, 0x10, 0x20]);

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
}

export type MockHandler = (request: IncomingMessage, response: ServerResponse, url: URL) => boolean;

export interface MockMapbox {
  url: string;
  requests: RecordedRequest[];
  connections: () => number;
  use: (handler: MockHandler | undefined) => void;
  close: () => Promise<void>;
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
  const handlers: { custom?: MockHandler | undefined } = {};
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
    if (!handlers.custom?.(request, response, url)) defaultRoutes(request, response, url);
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
      handlers.custom = handler;
    },
  };
};

export const useMockMapbox = () => {
  const state: { mock?: MockMapbox } = {};
  const mock = () => state.mock as MockMapbox;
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

const decoders: Record<string, (buffer: Buffer) => Buffer> = {
  gzip: zlib.gunzipSync,
  br: zlib.brotliDecompressSync,
  deflate: zlib.inflateSync,
};

export const request = (
  url: string,
  { method = 'GET', headers = {} }: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> => {
  const { origin, hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    http
      .request({ hostname, port, path: url.slice(origin.length) || '/', method, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const raw = Buffer.concat(chunks);
          const decode = decoders[String(response.headers['content-encoding'])];
          const body = decode && raw.length > 0 ? decode(raw) : raw;
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            raw,
            body,
            text: body.toString('utf8'),
          });
        });
        response.on('error', reject);
      })
      .on('error', reject)
      .end();
  });
};

export const cancelledStages = (events: MapboxEvent<unknown>[]) =>
  events.map((event) => event.type === 'cancelled' && event.stage);

export const appRequest = (path: string, init?: RequestInit) => new Request(`https://app.example.com${path}`, init);

export const sku = (index = 0) => `101abcdefgh${String(index).padStart(2, '0')}`;

export const tile = (index = 1, column = index) =>
  `/mapbox/v4/mapbox.mapbox-streets-v8/1/${column}/0.vector.pbf?sku=${sku(index)}`;

export const until = async (predicate: () => boolean, timeoutMs = 3000, started = Date.now()): Promise<void> => {
  if (predicate()) return;
  if (Date.now() - started > timeoutMs) throw new Error('until(): timed out');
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
