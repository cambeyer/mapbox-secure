import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import diagnostics from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import http2 from 'node:http2';
import net from 'node:net';
import { buffer } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createMapboxHandler, type MapboxEvent, rules } from '../src/index.ts';
import { createHttp2Transport, type UpstreamResponse } from '../src/upstream.ts';
import type { LateSettingsMessage } from './fixtures/late-settings-server.ts';
import type { SlowServerMessage } from './fixtures/slow-http2-server.ts';
import {
  closeServer,
  ignore,
  listenOn,
  REAL_TOKEN,
  sequence,
  startMockMapbox,
  startServer,
  tile,
  until,
  wait,
} from './helpers.ts';

type Transport = ReturnType<typeof createHttp2Transport>;
type Route = 'pipe' | 'hold' | 'reset';

const stallEventLoop = (milliseconds: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

const rawHttp2 = async (
  onStream: (stream: http2.ServerHttp2Stream, index: number) => void,
  settings: http2.Settings = {},
) => {
  const counters = { streams: 0, sessions: 0, finished: 0 };
  const listeners: { ping?: () => void } = {};
  const sessions = new Set<http2.ServerHttp2Session>();
  const sockets = new Map<number | undefined, net.Socket>();
  const server = http2.createServer({ settings });
  server.on('connection', (socket: net.Socket) => sockets.set(socket.remotePort, socket));
  server.on('session', (session) => {
    counters.sessions += 1;
    sessions.add(session);
    session
      .on('error', ignore)
      .on('ping', () => listeners.ping?.())
      .on('close', () => sessions.delete(session));
  });
  server.on('stream', (stream) => {
    counters.streams += 1;
    stream.on('error', ignore).once('finish', () => {
      counters.finished += 1;
    });
    onStream(stream as http2.ServerHttp2Stream, counters.streams);
  });
  const port = await listenOn(server);
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    streams: () => counters.streams,
    sessions: () => counters.sessions,
    openSessions: () => sessions.size,
    finished: () => counters.finished,
    onPing: (listener: () => void) => {
      listeners.ping = listener;
    },
    drop: (session: http2.Http2Session | undefined) => sockets.get(session?.socket.remotePort)?.end(),
    close: () => {
      sessions.forEach((session) => {
        session.destroy();
      });
      return closeServer(server);
    },
  };
};

const respondOk = (stream: http2.ServerHttp2Stream) => {
  stream.respond({ ':status': 200, 'content-type': 'application/x-protobuf' });
  stream.end('ok');
};

const respondLater = (stream: http2.ServerHttp2Stream, delayMs: number, body: string | Buffer = 'ok') =>
  setTimeout(() => {
    if (stream.destroyed) return;
    stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
    stream.end(body);
  }, delayMs);

const startRelay = async ({
  targetPort = 0,
  route = () => 'pipe',
  bytesPerSecond,
}: {
  targetPort?: number;
  route?: (index: number, http2: boolean) => Route;
  bytesPerSecond?: number;
}) => {
  const state = { connections: 0, http2Attempts: 0, closed: 0 };
  const silenced = new Set<number>();
  const sockets = new Set<net.Socket>();
  const forward = (index: number, client: net.Socket, first: Buffer) => {
    const target = net.connect(targetPort, '127.0.0.1');
    const queue: Buffer[] = [];
    const deliver = (budget: number): void => {
      const next = queue.shift();
      if (next === undefined) return;
      const piece = next.subarray(0, budget);
      if (piece.length < next.length) queue.unshift(next.subarray(piece.length));
      client.write(piece);
      if (budget > piece.length) deliver(budget - piece.length);
    };
    const ticker = bytesPerSecond === undefined ? undefined : setInterval(() => deliver(bytesPerSecond / 100), 10);
    sockets.add(target);
    target
      .on('error', ignore)
      .on('close', () => client.destroy())
      .on('data', (data: Buffer) => {
        if (silenced.has(index)) return;
        if (ticker === undefined) client.write(data);
        else queue.push(data);
      });
    client
      .on('close', () => {
        clearInterval(ticker);
        target.destroy();
      })
      .on('data', (data: Buffer) => {
        if (!silenced.has(index)) target.write(data);
      });
    target.write(first);
  };
  const server = net.createServer((client) => {
    state.connections += 1;
    const index = state.connections;
    sockets.add(client);
    client
      .on('error', ignore)
      .on('close', () => {
        state.closed += 1;
      })
      .once('data', (first: Buffer) => {
        const http2Preface = first.toString('latin1').startsWith('PRI * HTTP/2.0');
        if (http2Preface) state.http2Attempts += 1;
        const decision = route(index, http2Preface);
        if (decision === 'reset') client.resetAndDestroy();
        if (decision === 'pipe') forward(index, client, first);
      });
  });
  const port = await listenOn(server);
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    connections: () => state.connections,
    http2Attempts: () => state.http2Attempts,
    closed: () => state.closed,
    silence: (index: number) => {
      silenced.add(index);
    },
    close: () => {
      sockets.forEach((socket) => {
        socket.destroy();
      });
      return closeServer(server);
    },
  };
};

const requestTile = (
  transport: Transport,
  origin: string,
  index: number,
  signal: AbortSignal = AbortSignal.timeout(3_000),
) => transport(new URL(`${origin}${tile(index)}`), { method: 'GET', headers: {}, signal });

const statusOf = (pending: Promise<UpstreamResponse>) =>
  pending.then(
    (response) => response.status,
    () => 0,
  );

const lengthOf = (pending: Promise<UpstreamResponse>) =>
  pending.then(
    async (response) => (await buffer(response.body)).length,
    () => 0,
  );

const handlerFor = async (upstream: string, { timeoutMs = 2_000 }: { timeoutMs?: number } = {}) => {
  const events: MapboxEvent[] = [];
  const endpoint = createMapboxHandler({
    accessToken: REAL_TOKEN,
    upstream,
    http2: true,
    timeoutMs,
    authorize: () => ({ id: 'alice' }),
    allow: [rules.mapRendering()],
    onEvent: (event) => events.push(event),
  });
  const server = await startServer(endpoint.middleware);
  return { endpoint, events, server, url: (path: string) => `${server.url}${path}` };
};

describe('HTTP/2 streams', () => {
  it('retries when Mapbox closes a stream without responding, instead of hanging', async () => {
    const upstream = await rawHttp2((stream, index) =>
      index === 1 ? stream.close(http2.constants.NGHTTP2_NO_ERROR) : respondOk(stream),
    );
    const { server, url } = await handlerFor(upstream.url);
    try {
      const response = await fetch(url(tile(1)), { signal: AbortSignal.timeout(3000) });
      assert.deepEqual([response.status, await response.text()], [200, 'ok']);
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it('reports a body cut short by a stream reset as an error, never as completed', async () => {
    const codes = [http2.constants.NGHTTP2_CANCEL, http2.constants.NGHTTP2_NO_ERROR];
    const upstream = await rawHttp2((stream, index) => {
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream', 'content-length': '100000' });
      stream.write(Buffer.alloc(30_000, 1), () => stream.close(codes[index - 1]));
    });
    const { events, server, url } = await handlerFor(upstream.url);
    try {
      await sequence([1, 2], (index) =>
        fetch(url(tile(index)))
          .then((response) => response.arrayBuffer())
          .catch(ignore),
      );
      await until(() => events.length === 2);
      assert.deepEqual(
        events.map((event) => event.type === 'error' && event.status),
        [200, 200],
        "Mapbox's status, which the browser already received",
      );
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it('reports a body cut short by a dropped connection as an error, even without a Content-Length', async () => {
    const upstream = await rawHttp2((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
      stream.write(Buffer.alloc(30_000, 1), () => setTimeout(() => stream.session?.destroy(), 20));
    });
    const { events, server, url } = await handlerFor(upstream.url);
    try {
      const outcomes = await sequence([1, 2, 3], (index) =>
        fetch(url(tile(index)))
          .then((response) => response.arrayBuffer())
          .then(
            () => 'complete',
            () => 'failed',
          ),
      );
      await until(() => events.length === 3);
      assert.deepEqual(outcomes, ['failed', 'failed', 'failed']);
      assert.deepEqual(
        events.map((event) => event.type === 'error' && String(event.error)),
        Array(3).fill('Error: Mapbox ended the response early'),
      );
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it('fails a response at once when Mapbox cancels it mid-body, instead of waiting for timeoutMs', async () => {
    const upstream = await rawHttp2((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' }, { waitForTrailers: true });
      const writeNext = (sent: number): void => {
        if (sent >= 150_000) return void stream.close(http2.constants.NGHTTP2_CANCEL);
        stream.write(Buffer.alloc(16_384, 1), () => writeNext(sent + 16_384));
      };
      writeNext(0);
    });
    const { events, server, url } = await handlerFor(upstream.url, { timeoutMs: 1_000 });
    try {
      const durations = await sequence(
        Array.from({ length: 20 }, (_unused, index) => index + 1),
        async (index) => {
          const started = performance.now();
          await fetch(url(tile(index)))
            .then((response) => response.arrayBuffer())
            .catch(ignore);
          return performance.now() - started;
        },
      );
      await until(() => events.length === 20);
      assert.deepEqual(
        events.map((event) => event.type),
        Array(20).fill('error'),
      );
      assert.ok(Math.max(...durations) < 500, `slowest failure took ${Math.round(Math.max(...durations))} ms`);
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it('spreads a burst over new connections at the stream limit Mapbox last announced', async () => {
    const upstream = await rawHttp2((stream) => respondLater(stream, 100), { maxConcurrentStreams: 5 });
    const transport = createHttp2Transport({ healthCheckMs: 1_000, connectTimeoutMs: 5_000 });
    const created = { streams: 0 };
    const count = () => {
      created.streams += 1;
    };
    diagnostics.subscribe('http2.client.stream.created', count);
    try {
      assert.equal(await lengthOf(requestTile(transport, upstream.url, 0)), 2);
      await new Promise(setImmediate);
      const lengths = await Promise.all(
        Array.from({ length: 40 }, (_unused, index) => lengthOf(requestTile(transport, upstream.url, index + 1))),
      );
      assert.deepEqual(lengths, Array(40).fill(2), 'nothing fell back to HTTP/1.1, which this server lacks');
      assert.equal(created.streams, 41, 'no stream was sent only to be refused');
      assert.equal(upstream.sessions(), 8, 'five streams per connection');
    } finally {
      diagnostics.unsubscribe('http2.client.stream.created', count);
      await upstream.close();
    }
  });

  it('retries streams Mapbox refuses, without giving up on HTTP/2', async () => {
    const upstream = await rawHttp2((stream, index) =>
      index <= 3 ? stream.close(http2.constants.NGHTTP2_REFUSED_STREAM) : respondOk(stream),
    );
    const { server, url } = await handlerFor(upstream.url);
    try {
      const response = await fetch(url(tile(1)));
      assert.deepEqual([response.status, await response.text()], [200, 'ok']);
      assert.deepEqual(
        [upstream.streams(), upstream.sessions()],
        [4, 2],
        'each retry avoids the connection that refused it',
      );
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it('closes its socket when Mapbox says goodbye on a connection, even if Mapbox never closes it', async () => {
    const upstream = await rawHttp2((stream) => {
      respondOk(stream);
      stream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR);
    });
    const sockets: net.Socket[] = [];
    const track = (message: unknown) => {
      const { socket } = message as { socket: net.Socket };
      socket.once('connect', () => {
        if (socket.remotePort === upstream.port) sockets.push(socket);
      });
    };
    diagnostics.subscribe('net.client.socket', track);
    const { server, url } = await handlerFor(upstream.url);
    try {
      assert.equal(await (await fetch(url(tile(1)))).text(), 'ok');
      assert.equal(await (await fetch(url(tile(2)))).text(), 'ok');
      await until(() => sockets.length === 2 && sockets.every((socket) => socket.destroyed), 2_000);
    } finally {
      diagnostics.unsubscribe('net.client.socket', track);
      await server.close();
      await upstream.close();
    }
  });

  it('retries on a fresh connection when Mapbox resets a waiting request just before dropping the connection', async () => {
    const first: { session?: http2.Http2Session | undefined; waiting?: http2.ServerHttp2Stream } = {};
    const upstream = await rawHttp2((stream, index) => {
      const session = stream.session;
      if (index === 1) {
        first.session = session;
        first.waiting = stream;
        return;
      }
      if (session !== first.session) return respondOk(stream);
      if (index === 2) {
        first.waiting?.close(http2.constants.NGHTTP2_NO_ERROR);
        setTimeout(() => upstream.drop(session), 30);
      }
    });
    const { server, url } = await handlerFor(upstream.url);
    const read = (index: number) =>
      fetch(url(tile(index))).then(async (response) => [response.status, await response.text()]);
    try {
      const waiting = read(1);
      await until(() => upstream.streams() === 1);
      assert.deepEqual(await Promise.all([waiting, read(2)]), [
        [200, 'ok'],
        [200, 'ok'],
      ]);
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it('does not time out a response that arrived during an event-loop stall longer than timeoutMs', async () => {
    const seen = { port: 0, streams: 0 };
    const slowServer = new Worker(new URL('./fixtures/slow-http2-server.ts', import.meta.url), {
      workerData: { delayMs: 50 },
    });
    slowServer.on('message', (message: SlowServerMessage) => {
      if (message.type === 'listening') seen.port = message.port;
      if (message.type === 'stream') seen.streams += 1;
    });
    try {
      await until(() => seen.port > 0);
      const { server, url } = await handlerFor(`http://127.0.0.1:${seen.port}`, { timeoutMs: 300 });
      try {
        const pending = fetch(url(tile(1))).then(async (response) => [response.status, await response.text()]);
        await until(() => seen.streams === 1);
        await new Promise<void>((resolve) =>
          setImmediate(() => {
            stallEventLoop(600);
            resolve();
          }),
        );
        assert.deepEqual(await pending, [200, 'ok']);
      } finally {
        await server.close();
      }
    } finally {
      await slowServer.terminate();
    }
  });

  it('reports a timed-out request without exposing the connection, which carries the token', async () => {
    const upstream = await rawHttp2((stream, index) => (index === 1 ? respondOk(stream) : undefined));
    const { events, server, url } = await handlerFor(upstream.url, { timeoutMs: 300 });
    const reachable = (value: unknown, seen: Set<unknown>, depth: number): unknown[] => {
      if (value === null || typeof value !== 'object' || seen.has(value) || depth > 6) return [];
      seen.add(value);
      return [value, ...Reflect.ownKeys(value).flatMap((key) => reachable(Reflect.get(value, key), seen, depth + 1))];
    };
    try {
      assert.equal((await fetch(url(tile(1)))).status, 200);
      assert.equal((await fetch(url(tile(2)))).status, 504);
      await until(() => events.length === 2);
      const [, timedOut] = events;
      assert.equal(timedOut?.type, 'error');
      const objects = reachable(timedOut?.type === 'error' ? timedOut.error : undefined, new Set(), 0);
      assert.ok(objects.length > 0);
      assert.ok(
        objects.every((object) => !(object instanceof EventEmitter)),
        'no session or stream is reachable',
      );
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it('lets in-flight responses finish when Mapbox gracefully closes a connection', async () => {
    const body = Buffer.alloc(40_000, 3);
    const upstream = await rawHttp2((stream, index) => {
      if (index === 2) return stream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR, stream.id);
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream', 'content-length': '40000' });
      const pieces = Array.from({ length: 8 }, (_unused, piece) => body.subarray(piece * 5000, piece * 5000 + 5000));
      const writeNext = () => {
        const piece = pieces.shift();
        if (piece === undefined) stream.end();
        else stream.write(piece, () => setTimeout(writeNext, 40));
      };
      return writeNext();
    });
    const { events, server, url } = await handlerFor(upstream.url);
    const abandoned = new AbortController();
    try {
      const streaming = fetch(url(tile(1))).then(async (response) => (await response.arrayBuffer()).byteLength);
      await until(() => upstream.streams() === 1);
      fetch(url(tile(2)), { signal: abandoned.signal }).catch(ignore);
      await until(() => upstream.streams() === 2);
      assert.equal(events.length, 0);
      abandoned.abort();
      assert.equal(await streaming, 40_000);
      await until(() => events.length === 2);
      assert.deepEqual(events.map((event) => event.type).sort(), ['cancelled', 'completed']);
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it("moves to a fresh connection before the server's rapid-reset limit, so requests on the old one finish", async () => {
    const slow: { stream?: http2.ServerHttp2Stream } = {};
    const upstream = await rawHttp2((stream, index) => {
      if (index !== 1) return;
      slow.stream = stream;
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream', 'content-length': '100000' });
      stream.write(Buffer.alloc(50_000, 1));
    });
    const { endpoint, server } = await handlerFor(upstream.url);
    try {
      const download = endpoint
        .handleRequest(new Request(`https://app.example.com${tile(0)}`))
        .then(async (response) => (await response.arrayBuffer()).byteLength);
      await until(() => upstream.streams() === 1);
      await sequence(
        Array.from({ length: 12 }, (_unused, wave) => wave),
        async (wave) => {
          const before = upstream.streams();
          const controllers = Array.from({ length: 100 }, () => new AbortController());
          const pending = controllers.map((controller, index) =>
            endpoint
              .handleRequest(
                new Request(`https://app.example.com${tile(wave * 100 + index + 1)}`, { signal: controller.signal }),
              )
              .catch(ignore),
          );
          await until(() => upstream.streams() === before + 100);
          controllers.forEach((controller) => {
            controller.abort();
          });
          await Promise.all(pending);
        },
      );
      slow.stream?.end(Buffer.alloc(50_000, 2));
      assert.equal(await download, 100_000, 'the long download survived 1,200 cancellations around it');
      assert.equal(upstream.sessions(), 3, 'a fresh connection every 500 cancellations');
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it('releases a stream whose response arrived in full but was cancelled unread', async () => {
    const body = Buffer.alloc(500_000, 5);
    const upstream = await rawHttp2((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream', 'content-length': '500000' });
      stream.end(body);
    });
    const { endpoint, server } = await handlerFor(upstream.url);
    try {
      await sequence(
        Array.from({ length: 140 }, (_unused, index) => index),
        async (index) => {
          const response = await endpoint.handleRequest(new Request(`https://app.example.com${tile(index)}`));
          await until(() => upstream.finished() === index + 1);
          await new Promise(setImmediate);
          await response.body?.cancel();
        },
      );
      assert.equal(upstream.sessions(), 1, 'cancelled streams no longer count against the connection');
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it("opens another connection only when the server's stream limit is reached", async () => {
    const upstream = await rawHttp2(
      (stream) => {
        stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
        stream.write(Buffer.alloc(1_000, 1));
      },
      { maxConcurrentStreams: 10 },
    );
    const { server, url } = await handlerFor(upstream.url);
    const controller = new AbortController();
    const download = (index: number) => fetch(url(tile(index)), { signal: controller.signal });
    try {
      await download(0);
      await Promise.all(Array.from({ length: 29 }, (_unused, index) => download(index + 1)));
      assert.equal(upstream.sessions(), 3, '30 concurrent streams at 10 per connection');
    } finally {
      controller.abort();
      await server.close();
      await upstream.close();
    }
  });
});

describe('HTTP/2 health checks', () => {
  it('drops a connection that goes silent mid-session and retries on a fresh one, well within timeoutMs', async () => {
    const upstream = await rawHttp2(respondOk);
    const relay = await startRelay({ targetPort: upstream.port });
    const { server, url } = await handlerFor(relay.origin, { timeoutMs: 1_200 });
    try {
      assert.equal((await fetch(url(tile(1)))).status, 200);
      relay.silence(1);
      const response = await fetch(url(tile(2)));
      assert.deepEqual([response.status, await response.text()], [200, 'ok']);
      assert.equal(relay.connections(), 2);
    } finally {
      await server.close();
      await relay.close();
      await upstream.close();
    }
  });

  it("keeps probing a waiting request's connection after its ping was answered, until Mapbox answers", async () => {
    const upstream = await rawHttp2((stream, index) => {
      if (index !== 2) respondOk(stream);
    });
    const relay = await startRelay({ targetPort: upstream.port });
    const { server, url } = await handlerFor(relay.origin, { timeoutMs: 1_600 });
    try {
      assert.equal((await fetch(url(tile(1)))).status, 200);
      upstream.onPing(() => setTimeout(() => relay.silence(1), 30));
      const response = await fetch(url(tile(2)));
      assert.deepEqual([response.status, await response.text()], [200, 'ok']);
      assert.equal(relay.connections(), 2);
    } finally {
      await server.close();
      await relay.close();
      await upstream.close();
    }
  });

  it('postpones, rather than skips, a probe that finds the connection has just answered a ping', async () => {
    const upstream = await rawHttp2((stream, index) => respondLater(stream, index === 1 ? 150 : 300));
    const relay = await startRelay({ targetPort: upstream.port });
    const transport = createHttp2Transport({ healthCheckMs: 100, connectTimeoutMs: 5_000 });
    try {
      const first = statusOf(requestTile(transport, relay.origin, 1));
      await wait(50);
      const second = statusOf(requestTile(transport, relay.origin, 2, AbortSignal.timeout(1_500)));
      assert.equal(await first, 200);
      relay.silence(1);
      assert.equal(await second, 200);
      assert.equal(relay.connections(), 2);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it('checks a connection when a request on it is cancelled before Mapbox answers', async () => {
    const upstream = await rawHttp2(respondOk);
    const relay = await startRelay({ targetPort: upstream.port });
    const transport = createHttp2Transport({ healthCheckMs: 100, connectTimeoutMs: 5_000 });
    try {
      assert.equal(await statusOf(requestTile(transport, relay.origin, 1)), 200);
      relay.silence(1);
      const controller = new AbortController();
      const cancelled = statusOf(requestTile(transport, relay.origin, 2, controller.signal));
      await wait(20);
      controller.abort();
      await cancelled;
      await until(() => relay.closed() === 1, 1_000);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it('stops probing a connection once the request waiting on it is cancelled', async () => {
    const pings = { received: 0 };
    const upstream = await rawHttp2((stream, index) => {
      if (index === 1) respondOk(stream);
    });
    const transport = createHttp2Transport({ healthCheckMs: 100, connectTimeoutMs: 5_000 });
    try {
      assert.equal(await statusOf(requestTile(transport, upstream.url, 1)), 200);
      upstream.onPing(() => {
        pings.received += 1;
      });
      const controller = new AbortController();
      const cancelled = statusOf(requestTile(transport, upstream.url, 2, controller.signal));
      await until(() => upstream.streams() === 2);
      controller.abort();
      await cancelled;
      await wait(50);
      const afterCancel = pings.received;
      await wait(400);
      assert.equal(pings.received, afterCancel, 'no pings once nothing waits on the connection');
    } finally {
      await upstream.close();
    }
  });

  it('stops probing a connection when a request cannot even be sent on it', async () => {
    const pings = { received: 0 };
    const upstream = await rawHttp2(respondOk);
    const transport = createHttp2Transport({ healthCheckMs: 100, connectTimeoutMs: 5_000 });
    try {
      assert.equal(await statusOf(requestTile(transport, upstream.url, 1)), 200);
      upstream.onPing(() => {
        pings.received += 1;
      });
      const refused = transport(new URL(`${upstream.url}${tile(2)}`), {
        method: 'GET',
        headers: { connection: 'close' },
        signal: AbortSignal.timeout(1_000),
      });
      await statusOf(refused);
      await wait(400);
      assert.equal(pings.received, 0, 'no probe outlived the refused request');
    } finally {
      await upstream.close();
    }
  });

  it('keeps a busy connection whose ping reply is queued behind data on a slow link', async () => {
    const upstream = await rawHttp2((stream, index) => {
      if (index === 2) return void respondLater(stream, 200, Buffer.alloc(1_000, 2));
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
      stream.end(Buffer.alloc(60_000, 1));
    });
    const relay = await startRelay({ targetPort: upstream.port, bytesPerSecond: 100_000 });
    const transport = createHttp2Transport({ healthCheckMs: 100, connectTimeoutMs: 5_000 });
    try {
      const streamed = lengthOf(requestTile(transport, relay.origin, 1));
      await until(() => upstream.streams() === 1);
      const waited = lengthOf(requestTile(transport, relay.origin, 2));
      assert.deepEqual(await Promise.all([streamed, waited]), [60_000, 1_000]);
      assert.equal(upstream.sessions(), 1, 'the busy connection was kept');
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it('does not count an event-loop stall against a health-check ping that has not been sent yet', async () => {
    const upstream = await rawHttp2((stream, index) => {
      if (index === 2) return void respondLater(stream, 600, Buffer.alloc(20_000, 2));
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream', 'content-length': '20000' });
      stream.write(Buffer.alloc(10_000, 1));
      setTimeout(() => stream.end(Buffer.alloc(10_000, 1)), 800);
    });
    const transport = createHttp2Transport({ healthCheckMs: 200, connectTimeoutMs: 5_000 });
    try {
      const streaming = lengthOf(requestTile(transport, upstream.url, 1));
      await until(() => upstream.streams() === 1);
      const waiting = lengthOf(requestTile(transport, upstream.url, 2));
      setTimeout(() => stallEventLoop(300), 200);
      assert.deepEqual(await Promise.all([streaming, waiting]), [20_000, 20_000]);
      assert.equal(upstream.sessions(), 1, 'the healthy connection was kept');
    } finally {
      await upstream.close();
    }
  });

  it('pings a connection at most once per health-check interval, however many requests wait on it', async () => {
    const pingTimes: number[] = [];
    const upstream = await rawHttp2((stream) => respondLater(stream, 300));
    const transport = createHttp2Transport({ healthCheckMs: 100, connectTimeoutMs: 5_000 });
    const fetchText = (index: number) =>
      requestTile(transport, upstream.url, index).then((response) => buffer(response.body).then(String));
    try {
      await fetchText(0);
      upstream.onPing(() => pingTimes.push(performance.now()));
      const started = Array.from({ length: 20 }, (_unused, index) => wait(index * 10).then(() => fetchText(index + 1)));
      assert.deepEqual(await Promise.all(started), Array(20).fill('ok'));
      const gaps = pingTimes.slice(1).map((time, index) => Math.round(time - (pingTimes[index] ?? 0)));
      assert.ok(pingTimes.length >= 1, 'the waiting requests were checked');
      assert.ok(
        gaps.every((gap) => gap >= 80),
        `${pingTimes.length} pings for 20 waiting requests, ${gaps.join(', ')} ms apart`,
      );
    } finally {
      await upstream.close();
    }
  });

  it('pings a connection at most once per health-check interval as requests are cancelled before Mapbox answers', async () => {
    const pings = { received: 0 };
    const upstream = await rawHttp2((stream, index) => (index === 1 ? respondOk(stream) : respondLater(stream, 1_000)));
    const transport = createHttp2Transport({ healthCheckMs: 500, connectTimeoutMs: 5_000 });
    try {
      assert.equal(await statusOf(requestTile(transport, upstream.url, 0)), 200);
      upstream.onPing(() => {
        pings.received += 1;
      });
      await sequence(
        Array.from({ length: 20 }, (_unused, index) => index + 1),
        async (index) => {
          const controller = new AbortController();
          const cancelled = statusOf(requestTile(transport, upstream.url, index, controller.signal));
          await until(() => upstream.streams() === index + 1);
          controller.abort();
          await cancelled;
        },
      );
      assert.ok(pings.received >= 1, 'the cancellations prompted a check');
      assert.ok(pings.received <= 2, `${pings.received} pings for 20 cancellations`);
    } finally {
      await upstream.close();
    }
  });
});

describe('HTTP/2 connection setup', () => {
  it('keeps using HTTP/2 after a network failure', async () => {
    const upstream = await rawHttp2(respondOk);
    const relay = await startRelay({ targetPort: upstream.port, route: (index) => (index === 1 ? 'reset' : 'pipe') });
    const { server, url } = await handlerFor(relay.origin);
    try {
      await fetch(url(tile(1)));
      const second = await fetch(url(tile(2)));
      assert.deepEqual([second.status, await second.text()], [200, 'ok']);
    } finally {
      await server.close();
      await relay.close();
      await upstream.close();
    }
  });

  it('keeps using HTTP/2 after every address of a host refused the connection', async (context) => {
    const vacant = await rawHttp2(ignore);
    await vacant.close();
    const { events, server, url } = await handlerFor(`http://localhost:${vacant.port}`);
    const upstream = http2.createServer();
    const sessions = new Set<http2.ServerHttp2Session>();
    upstream.on('stream', respondOk).on('session', (session) => sessions.add(session));
    try {
      assert.equal((await fetch(url(tile(1)))).status, 502);
      const [refused] = events;
      assert.ok(refused?.type === 'error' && refused.error instanceof Error && refused.error.message !== '');
      const listening = await new Promise<boolean>((resolve) => {
        upstream.once('error', () => resolve(false)).listen(vacant.port, '127.0.0.1', () => resolve(true));
      });
      if (!listening) return context.skip('another process took the port');
      const response = await fetch(url(tile(2)));
      assert.deepEqual([response.status, await response.text()], [200, 'ok']);
    } finally {
      await server.close();
      sessions.forEach((session) => {
        session.destroy();
      });
      await closeServer(upstream);
    }
  });

  it('gives up on a connection whose TLS handshake never completes, without switching to HTTP/1.1', async () => {
    const relay = await startRelay({ route: () => 'hold' });
    const transport = createHttp2Transport({ healthCheckMs: 100, connectTimeoutMs: 100 });
    const origin = `https://127.0.0.1:${relay.port}`;
    try {
      await sequence([1, 2], (index) => statusOf(requestTile(transport, origin, index, AbortSignal.timeout(250))));
      assert.equal(relay.connections(), 4, 'each request tried HTTP/2 again, then HTTP/1.1');
    } finally {
      await relay.close();
    }
  });

  it('reads SETTINGS that arrived during an event-loop stall before giving up on the handshake', async () => {
    const seen = { port: 0, connections: 0, http1: false };
    const settingsServer = new Worker(new URL('./fixtures/late-settings-server.ts', import.meta.url));
    settingsServer.on('message', (message: LateSettingsMessage) => {
      if (message.type === 'listening') seen.port = message.port;
      if (message.type === 'connection') seen.connections += 1;
      if (message.type === 'http1') seen.http1 = true;
    });
    const transport = createHttp2Transport({ healthCheckMs: 200, connectTimeoutMs: 5_000 });
    const start = (index: number) => {
      const controller = new AbortController();
      const origin = `http://127.0.0.1:${seen.port}`;
      return { controller, pending: statusOf(requestTile(transport, origin, index, controller.signal)) };
    };
    try {
      await until(() => seen.port > 0);
      const first = start(1);
      await until(() => seen.connections === 1);
      await wait(30);
      await new Promise(setImmediate);
      stallEventLoop(400);
      await wait(50);
      const second = start(2);
      await wait(50);
      [first, second].forEach(({ controller }) => {
        controller.abort();
      });
      await Promise.all([first.pending, second.pending]);
      await wait(50);
      assert.equal(seen.http1, false, 'the stall did not switch the origin to HTTP/1.1');
      assert.equal(seen.connections, 1, 'the established connection was kept');
    } finally {
      await settingsServer.terminate();
    }
  });

  it('survives an event-loop stall while connecting, and keeps using HTTP/2 afterwards', async () => {
    const upstream = await rawHttp2(respondOk);
    const transport = createHttp2Transport({ healthCheckMs: 400, connectTimeoutMs: 5_000 });
    const signal = new AbortController().signal;
    try {
      const first = statusOf(requestTile(transport, upstream.url, 1, signal));
      stallEventLoop(600);
      await first;
      assert.equal(await statusOf(requestTile(transport, upstream.url, 2, signal)), 200);
    } finally {
      await upstream.close();
    }
  });

  it('keeps using HTTP/2 when one connection stalls while another to the same origin works', async () => {
    const upstream = await rawHttp2(
      (stream, index) => {
        stream.respond({ ':status': 200, 'content-type': 'application/x-protobuf' });
        if (index === 1) setTimeout(() => stream.end('slow'), 300);
        else stream.end('ok');
      },
      { maxConcurrentStreams: 1 },
    );
    const relay = await startRelay({ targetPort: upstream.port, route: (index) => (index === 2 ? 'hold' : 'pipe') });
    const { server, url } = await handlerFor(relay.origin, { timeoutMs: 400 });
    try {
      const slow = fetch(url(tile(1))).then((response) => response.text());
      await until(() => relay.connections() === 1);
      await fetch(url(tile(2))).catch(ignore);
      assert.equal(await slow, 'slow');
      const after = await fetch(url(tile(3)));
      assert.deepEqual([after.status, await after.text()], [200, 'ok'], 'still HTTP/2 on the working connection');
    } finally {
      await server.close();
      await relay.close();
      await upstream.close();
    }
  });

  it('stops opening HTTP/2 connections to a server that allows no streams at all', async () => {
    const upstream = await rawHttp2(ignore, { maxConcurrentStreams: 0 });
    const relay = await startRelay({ targetPort: upstream.port });
    const transport = createHttp2Transport({ healthCheckMs: 200, connectTimeoutMs: 5_000 });
    try {
      await sequence([1, 2, 3, 4, 5], (index) =>
        statusOf(requestTile(transport, relay.origin, index, AbortSignal.timeout(1_000))),
      );
      assert.equal(relay.http2Attempts(), 1, 'one HTTP/2 connection, then HTTP/1.1');
      await until(() => upstream.openSessions() === 0, 2_000);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it('closes a connection whose server later stops allowing streams, and opens a fresh one', async () => {
    const upstream = await rawHttp2((stream, index) => {
      respondOk(stream);
      if (index === 1) stream.session?.settings({ maxConcurrentStreams: 0 });
    });
    const transport = createHttp2Transport({ healthCheckMs: 200, connectTimeoutMs: 5_000 });
    try {
      assert.equal(await lengthOf(requestTile(transport, upstream.url, 1)), 2);
      await until(() => upstream.openSessions() === 0, 1_000);
      assert.equal(await lengthOf(requestTile(transport, upstream.url, 2)), 2);
      assert.equal(upstream.sessions(), 2);
    } finally {
      await upstream.close();
    }
  });
});

describe('HTTP/2 connections and process exit', () => {
  const runChild = async (script: string) => {
    const child = spawn(process.execPath, ['--dns-result-order=ipv6first', '--input-type=module', '--eval', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: fileURLToPath(new URL('./fixtures/localhost-cert.pem', import.meta.url)),
      },
    });
    const output: Buffer[] = [];
    const answered = { at: Number.POSITIVE_INFINITY };
    child.stdout.on('data', (chunk: Buffer) => {
      answered.at = Math.min(answered.at, performance.now());
      output.push(chunk);
    });
    const deadline = setTimeout(() => child.kill(), 10_000);
    const code = await new Promise((resolve) => child.once('exit', resolve));
    clearTimeout(deadline);
    return { code, output: Buffer.concat(output).toString(), seconds: (performance.now() - answered.at) / 1000 };
  };
  const childPrelude = (fixture: string, workerData: unknown) => `
    import { Worker } from 'node:worker_threads';
    import { createMapboxHandler } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
    const server = new Worker(new URL(${JSON.stringify(new URL(`./fixtures/${fixture}`, import.meta.url).href)}), {
      workerData: ${JSON.stringify(workerData)},
      execArgv: [],
    });
    const port = await new Promise((resolve) => server.on('message', (message) => message.type === 'listening' && resolve(message.port)));
    server.unref();
    const handler = (upstream, timeoutMs) => createMapboxHandler({
      accessToken: 'pk.eyJ1IjoicmVhbCJ9.signature',
      upstream,
      http2: true,
      timeoutMs,
      authorize: () => true,
      allow: ['/v4/**'],
      requireSku: false,
    });
    const tileRequest = (signal) => new Request('https://app.example.com/mapbox/v4/x/1/1/1.mvt', { signal });
  `;

  [false, true].forEach((tls) => {
    it(`keeps the process alive for a pending request, and lets it exit while the connection idles (${tls ? 'TLS' : 'h2c'} to a dual-stack name)`, async () => {
      const result = await runChild(`${childPrelude('slow-http2-server.ts', { delayMs: 300, tls })}
        const response = await handler('${tls ? 'https' : 'http'}://localhost:' + port, 15_000).handleRequest(tileRequest());
        process.stdout.write(await response.text());
      `);
      assert.deepEqual([result.code, result.output], [0, 'ok'], 'the pending request kept the process alive');
      assert.ok(result.seconds < 2, `the idle connection kept the process alive for ${result.seconds.toFixed(1)} s`);
    });
  });

  const slowHandshake = (scenario: string) => `
    import { readFileSync } from 'node:fs';
    import http2 from 'node:http2';
    import net from 'node:net';
    import { createHttp2Transport } from ${JSON.stringify(new URL('../src/upstream.ts', import.meta.url).href)};
    const fixture = (name) => readFileSync(new URL(name, ${JSON.stringify(new URL('./fixtures/', import.meta.url).href)}));
    const delayedRelay = async (delayMs) => {
      const server = http2.createSecureServer({ key: fixture('localhost-key.pem'), cert: fixture('localhost-cert.pem') });
      server.on('stream', (stream) => stream.respond({ ':status': 200 }) || stream.end('ok'));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const counted = { connections: 0 };
      const relay = net.createServer((client) => {
        counted.connections += 1;
        const target = net.connect(server.address().port, '127.0.0.1');
        client.on('error', () => target.destroy());
        target.on('error', () => client.destroy());
        setTimeout(() => client.pipe(target).pipe(client), delayMs);
      });
      await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
      return { url: new URL('https://localhost:' + relay.address().port + '/v4/x/1/1/1.mvt'), connections: () => counted.connections };
    };
    const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
    const fetchText = async (transport, url, signal) => {
      const response = await transport(url, { method: 'GET', headers: {}, signal });
      const chunks = [];
      for await (const chunk of response.body) chunks.push(chunk);
      return response.status + ' ' + Buffer.concat(chunks).toString();
    };
    const cancelled = (transport, url, milliseconds) =>
      fetchText(transport, url, AbortSignal.timeout(milliseconds)).catch(() => 'cancelled');
    process.stdout.write(JSON.stringify(await (async () => { ${scenario} })()));
    process.exit(0);
  `;
  const handshakeOutcome = async (scenario: string) => {
    const result = await runChild(slowHandshake(scenario));
    assert.equal(result.code, 0);
    return JSON.parse(result.output) as unknown;
  };

  it('reuses a connection still opening when a new request arrives within its grace period', async () => {
    const outcome = await handshakeOutcome(`
      const relay = await delayedRelay(600);
      const transport = createHttp2Transport({ healthCheckMs: 200, connectTimeoutMs: 5_000 });
      await cancelled(transport, relay.url, 50);
      await wait(20);
      return [await fetchText(transport, relay.url, AbortSignal.timeout(5_000)), relay.connections()];
    `);
    assert.deepEqual(outcome, ['200 ok', 1]);
  });

  it('keeps a connection that finished opening during its grace period', async () => {
    const outcome = await handshakeOutcome(`
      const relay = await delayedRelay(100);
      const transport = createHttp2Transport({ healthCheckMs: 400, connectTimeoutMs: 5_000 });
      await cancelled(transport, relay.url, 50);
      await wait(10);
      const first = await fetchText(transport, relay.url, AbortSignal.timeout(5_000));
      await wait(600);
      return [first, await fetchText(transport, relay.url, AbortSignal.timeout(5_000)), relay.connections()];
    `);
    assert.deepEqual(outcome, ['200 ok', '200 ok', 1]);
  });

  it('restarts the grace period each time a connection still opening goes idle', async () => {
    const outcome = await handshakeOutcome(`
      const relay = await delayedRelay(1_200);
      const transport = createHttp2Transport({ healthCheckMs: 400, connectTimeoutMs: 5_000 });
      const first = cancelled(transport, relay.url, 50);
      await wait(60);
      await cancelled(transport, relay.url, 340);
      await first;
      await wait(100);
      return [await fetchText(transport, relay.url, AbortSignal.timeout(5_000)), relay.connections()];
    `);
    assert.deepEqual(outcome, ['200 ok', 1]);
  });

  it('counts only requests that reached Mapbox toward the cancellation limit', async () => {
    const outcome = await handshakeOutcome(`
      const relay = await delayedRelay(800);
      const transport = createHttp2Transport({ healthCheckMs: 3_750, connectTimeoutMs: 5_000 });
      await [1, 2, 3, 4, 5].reduce(
        (previous) => previous.then(() => Promise.all(Array.from({ length: 100 }, () => cancelled(transport, relay.url, 50)))),
        Promise.resolve(),
      );
      return [await fetchText(transport, relay.url, AbortSignal.timeout(5_000)), relay.connections()];
    `);
    assert.deepEqual(outcome, ['200 ok', 1], '500 requests cancelled before the connection opened');
  });

  [
    ['times out', 500, 'undefined', '504'],
    ['is cancelled', 15_000, 'AbortSignal.timeout(200)', '499'],
  ].forEach(([outcome, timeoutMs, signal, status]) => {
    it(`lets the process exit when a request ${outcome} while a TCP connection to Mapbox is still unanswered`, async (context) => {
      const unanswered = await new Promise<boolean>((resolve) => {
        const probe = net.connect(443, '192.0.2.1').once('error', () => resolve(false));
        setTimeout(() => {
          resolve(probe.connecting);
          probe.destroy();
        }, 300);
      });
      if (!unanswered) return context.skip('this network refuses 192.0.2.1 at once instead of leaving it unanswered');
      const result = await runChild(`${childPrelude('silent-server.ts', {})}
        const response = await handler('https://192.0.2.1', ${timeoutMs}).handleRequest(tileRequest(${signal}));
        process.stdout.write(String(response.status));
      `);
      assert.deepEqual([result.code, result.output], [0, status]);
      assert.ok(
        result.seconds < 2,
        `the unanswered connection kept the process alive for ${result.seconds.toFixed(1)} s`,
      );
    });
  });

  ['127.0.0.1', 'localhost'].forEach((host) => {
    it(`lets the process exit when a cancelled request leaves a TLS handshake to ${host} hanging`, async () => {
      const result = await runChild(`${childPrelude('silent-server.ts', {})}
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 200);
        const response = await handler('https://${host}:' + port, 15_000).handleRequest(tileRequest(controller.signal));
        process.stdout.write(String(response.status));
      `);
      assert.deepEqual([result.code, result.output], [0, '499']);
      assert.ok(result.seconds < 2, `the hanging handshake kept the process alive for ${result.seconds.toFixed(1)} s`);
    });
  });
});

describe('HTTP/1.1 fallback', () => {
  it('falls back to HTTP/1.1 when Mapbox does not speak HTTP/2', async () => {
    const mock = await startMockMapbox();
    const { server, url } = await handlerFor(mock.url);
    try {
      const statuses = await Promise.all([1, 2, 3].map(async (index) => (await fetch(url(tile(index)))).status));
      const later = await sequence([4, 5, 6], async (index) => (await fetch(url(tile(index)))).status);
      assert.deepEqual([...statuses, ...later], Array(6).fill(200));
      assert.ok(mock.connections() <= 4, `HTTP/1.1 is remembered instead of retrying HTTP/2 (${mock.connections()})`);
    } finally {
      await server.close();
      await mock.close();
    }
  });

  it('falls back to HTTP/1.1 when opening an HTTP/2 connection throws', async (context) => {
    const mock = await startMockMapbox();
    context.mock.method(http2, 'connect', () => {
      throw new Error('out of file descriptors');
    });
    const { events, server, url } = await handlerFor(mock.url);
    try {
      const response = await fetch(url(tile(1)));
      assert.deepEqual([response.status, (await response.arrayBuffer()).byteLength > 0], [200, true]);
      await until(() => events.length === 1);
      assert.equal(events[0]?.type, 'completed');
    } finally {
      await server.close();
      await mock.close();
    }
  });

  it('remembers HTTP/1.1 for exactly five minutes, even after the handshake timer fires', async (context) => {
    const mock = await startMockMapbox();
    const { server, url } = await handlerFor(mock.url, { timeoutMs: 200 });
    try {
      assert.equal((await fetch(url(tile(1)))).status, 200);
      await wait(200);
      const opened = mock.connections();
      context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      context.mock.timers.tick(299_000);
      assert.equal((await fetch(url(tile(2)))).status, 200);
      assert.equal(mock.connections(), opened, 'still HTTP/1.1 just before five minutes');
      context.mock.timers.tick(2_000);
      assert.equal((await fetch(url(tile(3)))).status, 200);
      assert.ok(mock.connections() > opened, 'HTTP/2 is tried again after five minutes');
    } finally {
      await server.close();
      await mock.close();
    }
  });

  it('gives up on an HTTP/2 handshake that never completes, and uses HTTP/1.1 for a minute', async (context) => {
    const http1 = await startServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/x-protobuf' });
      response.end('ok');
    });
    const relay = await startRelay({
      targetPort: Number(new URL(http1.url).port),
      route: (_index, http2Preface) => (http2Preface ? 'hold' : 'pipe'),
    });
    const { server, url } = await handlerFor(relay.origin, { timeoutMs: 600 });
    try {
      const responses = await sequence([1, 2, 3], async (index) => {
        const response = await fetch(url(tile(index)));
        return [response.status, await response.text()];
      });
      assert.deepEqual(responses, Array(3).fill([200, 'ok']));
      assert.equal(relay.http2Attempts(), 1, 'only the first request waited for the stuck handshake');
      context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      context.mock.timers.tick(59_000);
      assert.equal((await fetch(url(tile(4)))).status, 200);
      assert.equal(relay.http2Attempts(), 1, 'still HTTP/1.1 just before a minute');
      context.mock.timers.tick(2_000);
      assert.equal((await fetch(url(tile(5)))).status, 200);
      assert.equal(relay.http2Attempts(), 2, 'HTTP/2 is tried again after a minute');
    } finally {
      await server.close();
      await relay.close();
      await http1.close();
    }
  });
});
