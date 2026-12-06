import assert from 'node:assert/strict';
import http2 from 'node:http2';
import net from 'node:net';
import { buffer } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createMapboxHandler, type MapboxEvent, rules } from '../src/index.ts';
import { createHttp2Transport, type UpstreamResponse } from '../src/upstream.ts';
import type { LateSettingsMessage } from './fixtures/late-settings-server.ts';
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
  const server = http2.createServer({ settings });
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
        events.map((event) => event.type),
        ['error', 'error'],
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
