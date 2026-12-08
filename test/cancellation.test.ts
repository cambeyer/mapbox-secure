import assert from 'node:assert/strict';
import http, { type IncomingMessage } from 'node:http';
import http2 from 'node:http2';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { streamBody } from '../src/handler.ts';
import { createMapboxHandler, type MapboxEvent, type MapboxHandlerOptions, rules } from '../src/index.ts';
import {
  closeServer,
  ignore,
  listenOn,
  REAL_TOKEN,
  type Server,
  sequence,
  startServer,
  tile,
  until,
  wait,
} from './helpers.ts';

interface UpstreamCall {
  path: string;
  closedAt?: number;
  bytesWritten: number;
}

interface MockResponse {
  writeHead: (status: number, headers: Record<string, string>) => unknown;
  write: (chunk: Buffer, callback?: () => void) => unknown;
  end: (chunk?: Buffer) => unknown;
  on: (event: 'close', listener: () => void) => unknown;
  destroy: () => unknown;
  destroyed: boolean;
  writableEnded: boolean;
}

type Behaviour = (response: MockResponse, call: UpstreamCall) => void;

const chunk = Buffer.from(Array.from({ length: 16_384 }, (_unused, index) => index % 251));

const isOpen = (response: MockResponse, call: UpstreamCall) =>
  call.closedAt === undefined && !response.destroyed && !response.writableEnded;

const streamEvery =
  (intervalMs: number): Behaviour =>
  (response, call) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    const writeChunk = () => {
      if (!isOpen(response, call)) return;
      response.write(chunk, () => {
        call.bytesWritten += chunk.length;
      });
      setTimeout(writeChunk, intervalMs);
    };
    writeChunk();
  };

const streamForever = streamEvery(5);

const gzipForever: Behaviour = (response, call) => {
  response.writeHead(200, { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' });
  const gzip = zlib.createGzip();
  gzip.on('data', (compressed: Buffer) => {
    if (!response.destroyed) response.write(compressed);
  });
  const writeChunk = () => {
    if (!isOpen(response, call)) return;
    gzip.write(chunk);
    gzip.flush(() => {
      if (isOpen(response, call)) call.bytesWritten += chunk.length;
    });
    setTimeout(writeChunk, 5);
  };
  writeChunk();
};

const respondOnce: Behaviour = (response) => {
  response.writeHead(200, { 'content-type': 'application/x-protobuf' });
  response.end(Buffer.from('ok'));
};

interface MockMapbox extends Server {
  calls: UpstreamCall[];
  connections: Set<Socket>;
  opened: () => number;
  resetOpened: () => void;
  behave: (behaviour: Behaviour) => void;
}

const startMock = async (protocol: 'http1' | 'http2'): Promise<MockMapbox> => {
  const calls: UpstreamCall[] = [];
  const connections = new Set<Socket>();
  const state: { behaviour: Behaviour; opened: number } = { behaviour: streamForever, opened: 0 };
  const onRequest = (request: { url?: string | undefined }, response: MockResponse) => {
    const call: UpstreamCall = { path: new URL(request.url ?? '/', 'http://mock').pathname, bytesWritten: 0 };
    calls.push(call);
    response.on('close', () => {
      call.closedAt = Date.now();
    });
    state.behaviour(response, call);
  };
  const server =
    protocol === 'http2'
      ? http2.createServer({ settings: { maxConcurrentStreams: 1000 } }, (request, response) =>
          onRequest(request, response as unknown as MockResponse),
        )
      : http.createServer((request, response) => onRequest(request, response as unknown as MockResponse));
  server.on('connection', (socket: Socket) => {
    connections.add(socket);
    state.opened += 1;
    socket.on('close', () => connections.delete(socket));
  });
  const port = await listenOn(server);
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    connections,
    opened: () => state.opened,
    resetOpened: () => {
      state.opened = 0;
    },
    behave: (behaviour) => {
      state.behaviour = behaviour;
    },
    close: () => {
      [...connections].forEach((socket) => {
        socket.destroy();
      });
      return closeServer(server);
    },
  };
};

const startRequest = (url: string, headers: Record<string, string> = {}) => {
  const state = { bytes: 0, response: undefined as IncomingMessage | undefined };
  const outgoing = http.get(url, { headers }, (response) => {
    state.response = response;
    response.on('data', (received: Buffer) => {
      state.bytes += received.length;
    });
  });
  outgoing.on('error', ignore);
  return { outgoing, state };
};

const stages = (events: MapboxEvent[]) =>
  events.map((event) => [event.type, event.type === 'cancelled' ? event.stage : null]);

(['http1', 'http2'] as const).forEach((protocol) => {
  describe(`cancellation over ${protocol === 'http2' ? 'HTTP/2' : 'HTTP/1.1'} to Mapbox`, () => {
    const context: { mock?: MockMapbox } = {};
    const mock = () => context.mock as MockMapbox;
    before(async () => {
      context.mock = await startMock(protocol);
    });
    after(() => mock().close());
    beforeEach(() => {
      mock().calls.length = 0;
      mock().resetOpened();
      mock().behave(streamForever);
    });

    const setup = async (overrides: Partial<MapboxHandlerOptions<{ id: string }>> = {}) => {
      const events: MapboxEvent<{ id: string }>[] = [];
      const endpoint = createMapboxHandler<{ id: string }>({
        accessToken: REAL_TOKEN,
        upstream: mock().url,
        http2: protocol === 'http2',
        authorize: () => ({ id: 'alice' }),
        allow: [rules.mapRendering()],
        onEvent: (event) => events.push(event),
        ...overrides,
      });
      const server = await startServer(endpoint.middleware);
      return { endpoint, server, events, url: (path: string) => `${server.url}${path}` };
    };

    it('never contacts Mapbox when cancelled while authorize runs, and aborts its signal', async () => {
      const seen: { signal?: AbortSignal; returned?: boolean } = {};
      const endpoint = await setup({
        authorize: async (info) => {
          seen.signal = info.signal;
          await new Promise((resolve) => info.signal.addEventListener('abort', resolve, { once: true }));
          seen.returned = true;
          return { id: 'alice' };
        },
      });
      try {
        const { outgoing } = startRequest(endpoint.url(tile()));
        await until(() => seen.signal !== undefined);
        outgoing.destroy();
        await until(() => seen.returned === true && endpoint.events.length > 0, 1000);
        await new Promise(setImmediate);
        assert.equal(mock().calls.length, 0);
        assert.deepEqual(stages(endpoint.events), [['cancelled', 'authorizing']]);
      } finally {
        await endpoint.server.close();
      }
    });

    it('aborts the upstream request while waiting for Mapbox to respond', async () => {
      mock().behave(ignore);
      const endpoint = await setup();
      try {
        const { outgoing } = startRequest(endpoint.url(tile()));
        await until(() => mock().calls.length === 1);
        outgoing.destroy();
        await until(() => mock().calls[0]?.closedAt !== undefined, 1000);
        await until(() => endpoint.events.length > 0);
        assert.deepEqual(stages(endpoint.events), [['cancelled', 'awaiting-upstream']]);
      } finally {
        await endpoint.server.close();
      }
    });

    [
      ['uncompressed', streamForever],
      ['gzip re-encoded as brotli', gzipForever],
    ].forEach(([label, behaviour]) => {
      it(`stops streaming from Mapbox as soon as the browser cancels (${label})`, async () => {
        mock().behave(behaviour as Behaviour);
        const endpoint = await setup();
        try {
          const { outgoing, state } = startRequest(endpoint.url(tile()), { 'accept-encoding': 'br, gzip' });
          await until(() => state.bytes > 0, 2000);
          outgoing.destroy();
          await until(() => mock().calls[0]?.closedAt !== undefined, 1000);
          const call = mock().calls[0];
          const writtenAtClose = call?.bytesWritten ?? 0;
          await wait(100);
          assert.equal(call?.bytesWritten, writtenAtClose);
          await until(() => endpoint.events.length > 0);
          const [event] = endpoint.events;
          assert.ok(
            event?.type === 'cancelled' && event.stage === 'streaming' && event.bytes > 0,
            JSON.stringify(stages(endpoint.events)),
          );
        } finally {
          await endpoint.server.close();
        }
      });
    });

    it('resets a cancelled tile at once, even when only a little of it is left', async () => {
      mock().behave((response) => {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(chunk.length + 1),
        });
        response.write(chunk);
      });
      const endpoint = await setup();
      try {
        const { outgoing, state } = startRequest(endpoint.url(tile(1)));
        await until(() => state.bytes > 0);
        outgoing.destroy();
        await until(() => mock().calls[0]?.closedAt !== undefined, 1000);
        await until(() => endpoint.events.length > 0);
        assert.deepEqual(stages(endpoint.events), [['cancelled', 'streaming']]);
        mock().behave(respondOnce);
        assert.equal(await (await fetch(endpoint.url(tile(2)))).text(), 'ok');
      } finally {
        await endpoint.server.close();
      }
    });

    it('reports a stalled or truncated body as an error and lets go of Mapbox', async () => {
      const endpoint = await setup({ timeoutMs: 150 });
      try {
        mock().behave((response) => {
          response.writeHead(200, { 'content-type': 'application/octet-stream' });
          response.write(chunk);
        });
        const stalled = startRequest(endpoint.url(tile(1)));
        await until(() => mock().calls[0]?.closedAt !== undefined, 2000);
        mock().behave((response) => {
          response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '100000' });
          response.write(chunk, () => response.destroy());
        });
        const truncated = startRequest(endpoint.url(tile(2)));
        await until(() => endpoint.events.length === 2, 2000);
        assert.deepEqual(
          endpoint.events.map((event) => event.type),
          ['error', 'error'],
        );
        await until(() => stalled.state.response?.complete === false || stalled.outgoing.destroyed, 2000);
        assert.equal(truncated.state.response?.complete ?? false, false, 'the browser never sees a clean end');
      } finally {
        await endpoint.server.close();
      }
    });

    it('web handler: aborts upstream when the request signal fires or the body is cancelled', async () => {
      mock().behave(ignore);
      const { endpoint, server, events } = await setup();
      try {
        const controller = new AbortController();
        const pending = endpoint.handleRequest(
          new Request(`https://app.example.com${tile(1)}`, { signal: controller.signal }),
        );
        await until(() => mock().calls.length === 1);
        controller.abort();
        assert.equal((await pending).status, 499);
        await until(() => mock().calls[0]?.closedAt !== undefined, 1000);

        mock().behave(streamForever);
        const response = await endpoint.handleRequest(new Request(`https://app.example.com${tile(2)}`));
        const reader = response.body?.getReader();
        await reader?.read();
        await reader?.cancel();
        await until(() => mock().calls[1]?.closedAt !== undefined, 1000);
        await until(() => events.length === 2);

        mock().behave(streamEvery(10_000));
        const leaving = new AbortController();
        const slow = await endpoint.handleRequest(
          new Request(`https://app.example.com${tile(3)}`, { signal: leaving.signal }),
        );
        const slowReader = slow.body?.getReader();
        await slowReader?.read();
        const waiting = slowReader?.read();
        await new Promise((resolve) => setTimeout(resolve, 50));
        leaving.abort();
        await assert.rejects(
          Promise.resolve(waiting),
          { name: 'AbortError' },
          'a cancellation is never a Mapbox failure',
        );
        await until(() => events.length === 3);
        assert.deepEqual(stages(events), [
          ['cancelled', 'awaiting-upstream'],
          ['cancelled', 'streaming'],
          ['cancelled', 'streaming'],
        ]);
      } finally {
        await server.close();
      }
    });

    it('survives hundreds of concurrent cancellations without leaking connections or listeners', async () => {
      const warnings: Error[] = [];
      const onWarning = (warning: Error) => warnings.push(warning);
      process.on('warning', onWarning);
      mock().behave(streamEvery(200));
      const earlier = new Set(mock().connections);
      const endpoint = await setup();
      try {
        const waves = await sequence([0, 1, 2, 3, 4, 5], async (wave) => {
          const opened = Array.from({ length: 50 }, (_unused, index) =>
            startRequest(endpoint.url(tile((wave * 50 + index) % 90))),
          );
          await until(() => opened.every(({ state }) => state.bytes > 0), 10_000);
          return opened;
        });
        const requests = waves.flat();
        assert.equal(requests.length, 300);
        requests.forEach(({ outgoing }) => {
          outgoing.destroy();
        });
        await until(
          () => mock().calls.length === 300 && mock().calls.every((call) => call.closedAt !== undefined),
          5000,
        );
        await until(() => endpoint.events.length === 300, 5000);
        assert.ok(endpoint.events.every((event) => event.type === 'cancelled'));
        if (protocol === 'http2') {
          assert.ok(mock().opened() <= 3, 'HTTP/2 multiplexes up to 128 streams per warm connection');
        } else await until(() => [...mock().connections].every((socket) => earlier.has(socket)), 5000);
        mock().behave(respondOnce);
        assert.equal(await (await fetch(endpoint.url(tile(1)))).text(), 'ok');
        assert.deepEqual(
          warnings.map((warning) => warning.name),
          [],
        );
      } finally {
        process.off('warning', onWarning);
        await endpoint.server.close();
      }
    });
  });
});

describe('browsers connected over HTTP/2', () => {
  it('cancels Mapbox the moment the browser resets its stream, at every stage', async () => {
    const mock = await startMock('http1');
    mock.behave((response, call) => (call.path.includes('/1/3/') ? streamForever(response, call) : undefined));
    const events: MapboxEvent[] = [];
    const authorizing = { holding: false };
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock.url,
      authorize: async (info) => {
        if (!info.path.includes('/1/1/')) return true;
        authorizing.holding = true;
        await new Promise((resolve) => info.signal.addEventListener('abort', resolve, { once: true }));
        return true;
      },
      allow: [rules.mapRendering()],
      onEvent: (event) => events.push(event),
    });
    const server = http2.createServer((request, response) => endpoint.middleware(request, response));
    const session = http2.connect(`http://127.0.0.1:${await listenOn(server)}`);
    const open = (path: string) => session.request({ ':path': path }, { endStream: true }).on('error', ignore);
    try {
      const whileAuthorizing = open(tile(1));
      await until(() => authorizing.holding);
      whileAuthorizing.close(http2.constants.NGHTTP2_CANCEL);
      await until(() => events.length === 1, 2000);
      const whileWaiting = open(tile(2));
      await until(() => mock.calls.length === 1);
      whileWaiting.close(http2.constants.NGHTTP2_CANCEL);
      await until(() => events.length === 2 && mock.calls[0]?.closedAt !== undefined, 2000);
      const whileStreaming = open(tile(3));
      const received = { bytes: 0 };
      whileStreaming.on('data', (data: Buffer) => {
        received.bytes += data.length;
      });
      await until(() => received.bytes > 0);
      whileStreaming.close(http2.constants.NGHTTP2_CANCEL);
      await until(() => events.length === 3 && mock.calls[1]?.closedAt !== undefined, 2000);
      assert.deepEqual(stages(events), [
        ['cancelled', 'authorizing'],
        ['cancelled', 'awaiting-upstream'],
        ['cancelled', 'streaming'],
      ]);
    } finally {
      session.destroy();
      await closeServer(server);
      await mock.close();
    }
  });
});

describe('browsers that leave early', () => {
  it('notices a browser that left before the handler ran, but not one whose request body was read', async () => {
    const mock = await startMock('http1');
    const events: MapboxEvent[] = [];
    const endpoint = createMapboxHandler({
      accessToken: REAL_TOKEN,
      upstream: mock.url,
      authorize: () => ({ id: 'alice' }),
      allow: [rules.mapRendering()],
      onEvent: (event) => events.push(event),
    });
    const arrived = { count: 0 };
    const server = await startServer((request, response) => {
      arrived.count += 1;
      if (request.url?.includes('left')) request.socket.once('close', () => endpoint.middleware(request, response));
      else request.resume().once('end', () => setImmediate(() => endpoint.middleware(request, response)));
    });
    try {
      const { outgoing } = startRequest(`${server.url}${tile(1)}&left`);
      await until(() => arrived.count === 1);
      outgoing.destroy();
      await until(() => events.length > 0, 2000);
      assert.equal(mock.calls.length, 0);
      assert.deepEqual(stages(events), [['cancelled', 'authorizing']]);
      mock.behave(respondOnce);
      const afterBodyRead = await fetch(`${server.url}${tile(2)}`, { signal: AbortSignal.timeout(2000) });
      assert.equal(await afterBodyRead.text(), 'ok', 'an app that already read the request body still gets an answer');
    } finally {
      await server.close();
      await mock.close();
    }
  });
});

describe('upstream bodies that stop without ending', () => {
  it('fails a body Mapbox abandons while the browser is not reading, instead of waiting for timeoutMs', async () => {
    const source = new Readable({
      read: ignore,
      destroy(error, callback) {
        this.push(null);
        callback(error);
      },
    });
    const outcome: { error?: unknown } = {};
    const { body } = streamBody(
      { status: 200, headers: {}, body: source, complete: () => true, cancel: () => source.destroy() },
      {
        status: 200,
        headers: new Headers(),
        hasBody: true,
        expectedLength: undefined,
        emptyEncodedBody: undefined,
        transforms: () => [],
      },
      {
        signal: new AbortController().signal,
        stalledSignal: new AbortController().signal,
        onProgress: ignore,
        watchOutflow: ignore,
        browserIdleAllowanceMs: 0,
        finish: (_bytes, error) => {
          outcome.error = error;
        },
      },
    );
    const feed = async (): Promise<void> => {
      if (source.isPaused()) return;
      source.push(Buffer.alloc(16_384, 1));
      await new Promise(setImmediate);
      return feed();
    };
    await feed();
    assert.equal(source.readableLength, 0, 'everything Mapbox sent was handed on before the browser stopped reading');
    source.destroy();
    await until(() => outcome.error !== undefined, 500);
    body.destroy();
  });
});
