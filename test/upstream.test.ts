import assert from 'node:assert/strict';
import diagnostics from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import http2 from 'node:http2';
import net from 'node:net';
import { buffer } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createMapboxHandler, type MapboxEvent } from '../src/index.ts';
import { createHttp1Transport, createHttp2Transport } from '../src/upstream.ts';
import type { LateSettingsMessage } from './fixtures/late-settings-server.ts';
import { startRawHttp2Server } from './fixtures/raw-http2-server.ts';
import type { SlowServerMessage } from './fixtures/slow-http2-server.ts';
import {
  handlerFor,
  lengthOf,
  rawHttp2,
  requestTile,
  respondLater,
  respondOk,
  stallEventLoop,
  startRelay,
  statusOf,
} from './fixtures/upstream-helpers.ts';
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

  (['cancel', 'fin'] as const).forEach((cut) => {
    it(`fails at once when Mapbox ${cut === 'fin' ? 'drops the connection' : 'cancels the stream'} while the browser has paused reading`, async () => {
      const raw = await startRawHttp2Server({ mode: 'cut', tls: false, bodyBytes: 600_000, cut });
      const { port } = raw;
      const { endpoint, events, server } = await handlerFor(`http://127.0.0.1:${port}`, { timeoutMs: 5_000 });
      const started = performance.now();
      try {
        const response = await endpoint.handleRequest(new Request(`https://app.example.com${tile(1)}`));
        const reader = response.body?.getReader();
        await reader?.read();
        await until(() => events.length === 1, 4_000).catch(ignore);
        await reader?.cancel().catch(ignore);
        const elapsed = performance.now() - started;
        assert.equal(events[0]?.type, 'error');
        assert.ok(elapsed < 2_000, `the browser waited ${Math.round(elapsed)} ms for a response that was gone`);
        const failure = events[0]?.type === 'error' ? (events[0].error as Error) : undefined;
        assert.match(
          String((failure?.cause as Error | undefined)?.message),
          cut === 'fin' ? /closed the connection mid-response/ : /stream reset with code 8/,
        );
      } finally {
        await server.close();
        await raw.close();
      }
    });
  });

  (['reset', 'goaway-error'] as const).forEach((ending) => {
    it(`delivers a whole response that arrived before Mapbox ${ending === 'reset' ? 'reset the connection' : 'sent GOAWAY with an error'}, while the browser had paused reading`, async () => {
      const raw = await startRawHttp2Server({ mode: 'close', tls: false, bodyBytes: 2_800_000, ending });
      const { endpoint, events, server } = await handlerFor(`http://127.0.0.1:${raw.port}`, { timeoutMs: 5_000 });
      try {
        const response = await endpoint.handleRequest(new Request(`https://app.example.com${tile(1)}`));
        await wait(500);
        const received = await response.arrayBuffer().then(
          (body) => body.byteLength,
          () => -1,
        );
        await until(() => events.length === 1, 1_000).catch(ignore);
        assert.deepEqual(
          [response.status, received, events.map((event) => event.type)],
          [200, 2_800_000, ['completed']],
        );
      } finally {
        await server.close();
        await raw.close();
      }
    });
  });

  it('refuses a response that lists its content encoding twice, which Node 22 and 24 would collapse into one', async () => {
    const raw = await startRawHttp2Server({
      mode: 'burst',
      tls: false,
      streams: 1,
      bodyBytes: 100,
      gzip: true,
      extraHeaders: [['content-encoding', 'gzip']],
    });
    const { endpoint, server } = await handlerFor(`http://127.0.0.1:${raw.port}`);
    try {
      const response = await endpoint.handleRequest(
        new Request(`https://app.example.com${tile(1)}`, { headers: { 'accept-encoding': 'gzip' } }),
      );
      assert.equal(response.status, 502);
    } finally {
      await server.close();
      await raw.close();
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
      assert.equal(upstream.sessions(), 7, 'no connection takes more than 200 cancellations');
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  it('goes back to a connection once it is no longer too busy for its cancellation budget', async () => {
    const mode = { hold: true };
    const held: http2.ServerHttp2Stream[] = [];
    const served = new Map<unknown, number>();
    const answer = (stream: http2.ServerHttp2Stream) => {
      if (stream.closed || stream.destroyed) return;
      stream.respond({ ':status': 200, 'content-type': 'application/x-protobuf' });
      stream.end('ok');
    };
    const upstream = await rawHttp2((stream) => {
      served.set(stream.session, (served.get(stream.session) ?? 0) + 1);
      if (mode.hold) held.push(stream);
      else answer(stream);
    });
    const { endpoint, server } = await handlerFor(upstream.url);
    const get = (index: number, signal?: AbortSignal) =>
      endpoint.handleRequest(new Request(`https://app.example.com${tile(index)}`, signal ? { signal } : {}));
    try {
      await sequence([0, 1], async (wave) => {
        const before = upstream.streams();
        const controllers = Array.from({ length: 75 }, () => new AbortController());
        const pending = controllers.map((controller, index) =>
          get(wave * 75 + index + 1, controller.signal).catch(ignore),
        );
        await until(() => upstream.streams() === before + 75);
        controllers.forEach((controller) => {
          controller.abort();
        });
        await Promise.all(pending);
      });
      const burst = Array.from({ length: 60 }, (_unused, index) => get(200 + index));
      await until(() => upstream.streams() === 210);
      assert.equal(upstream.sessions(), 2, 'the burst needed a second connection');
      mode.hold = false;
      held.splice(0).forEach(answer);
      await Promise.all(burst);
      const [first] = served.keys();
      const before = served.get(first) ?? 0;
      await sequence(
        Array.from({ length: 20 }, (_unused, index) => index),
        async (index) => {
          await (await get(300 + index)).arrayBuffer();
        },
      );
      assert.ok((served.get(first) ?? 0) > before, 'the first connection is used again');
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
  it('retries once on a fresh connection when a reused keep-alive connection was already closed', async () => {
    const served = new WeakMap<object, number>();
    const opened = { connections: 0 };
    const server = await startServer((incoming, response) => {
      const count = (served.get(incoming.socket) ?? 0) + 1;
      served.set(incoming.socket, count);
      if (count > 1) incoming.socket.destroy();
      else response.end('ok');
    });
    const transport = createHttp1Transport();
    const read = async (index: number) => {
      const response = await transport(new URL(`${server.url}/v4/x/${index}.mvt`), {
        method: 'GET',
        headers: {},
        signal: AbortSignal.timeout(2_000),
      });
      return `${response.status} ${(await buffer(response.body)).toString()}`;
    };
    const countConnection = () => {
      opened.connections += 1;
    };
    diagnostics.subscribe('net.client.socket', countConnection);
    try {
      assert.deepEqual(await sequence([1, 2, 3], read), ['200 ok', '200 ok', '200 ok']);
      assert.equal(opened.connections, 3);
    } finally {
      diagnostics.unsubscribe('net.client.socket', countConnection);
      await server.close();
    }
  });

  it('keeps retrying past every keep-alive connection the server already closed', async () => {
    const served = new WeakMap<object, number>();
    const server = await startServer((incoming, response) => {
      const count = (served.get(incoming.socket) ?? 0) + 1;
      served.set(incoming.socket, count);
      if (count > 1) incoming.socket.destroy();
      else response.end('ok');
    });
    const transport = createHttp1Transport();
    const read = async (index: number) => {
      const response = await transport(new URL(`${server.url}/v4/x/${index}.mvt`), {
        method: 'GET',
        headers: {},
        signal: AbortSignal.timeout(2_000),
      });
      return `${response.status} ${(await buffer(response.body)).toString()}`;
    };
    try {
      assert.deepEqual(await Promise.all([read(1), read(2), read(3)]), ['200 ok', '200 ok', '200 ok']);
      assert.equal(await read(4), '200 ok', 'three stale connections in a row');
    } finally {
      await server.close();
    }
  });

  it('never sends a request again once its response had started, even if the reused connection then drops', async () => {
    const served = new WeakMap<object, number>();
    const paths: string[] = [];
    const server = await startServer((incoming, response) => {
      paths.push(incoming.url ?? '');
      const count = (served.get(incoming.socket) ?? 0) + 1;
      served.set(incoming.socket, count);
      if (count === 1) response.end('ok');
      else {
        response.writeHead(200, { 'content-length': '100' });
        response.write('partial');
        setTimeout(() => incoming.socket.resetAndDestroy(), 20);
      }
    });
    const transport = createHttp1Transport();
    const send = (index: number) =>
      transport(new URL(`${server.url}/v4/x/${index}.mvt`), {
        method: 'GET',
        headers: {},
        signal: AbortSignal.timeout(2_000),
      });
    try {
      assert.equal((await buffer((await send(1)).body)).toString(), 'ok');
      await assert.rejects(buffer((await send(2)).body));
      await wait(200);
      assert.deepEqual(paths, ['/v4/x/1.mvt', '/v4/x/2.mvt']);
    } finally {
      await server.close();
    }
  });

  it('reports a body without a length that a connection reset cut short as an error, not complete', async () => {
    const upstream = net.createServer((socket) => {
      socket.on('error', ignore).once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n');
        socket.write(Buffer.alloc(50_000, 1), () => setTimeout(() => socket.resetAndDestroy(), 50));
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
      requireSku: false,
      onEvent: (event) => events.push(event),
    });
    try {
      const response = await endpoint.handleRequest(new Request('https://app.example.com/mapbox/v4/x/1/1/1.mvt'));
      await response.arrayBuffer().catch(ignore);
      await until(() => events.length === 1);
      assert.equal(events[0]?.type, 'error');
    } finally {
      await closeServer(upstream);
    }
  });

  it('keeps a sized HTTP/1.1 response that fully arrived before the connection was reset', async () => {
    const upstream = net.createServer((socket) => {
      socket.on('error', ignore).once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 60000\r\n\r\n');
        socket.write(Buffer.alloc(60_000, 1), () => setTimeout(() => socket.resetAndDestroy(), 100));
      });
    });
    const port = await listenOn(upstream);
    try {
      const response = await createHttp1Transport()(new URL(`http://127.0.0.1:${port}/v4/x/1.mvt`), {
        method: 'GET',
        headers: {},
        signal: AbortSignal.timeout(5_000),
      });
      await wait(300);
      const received = await buffer(response.body).then(
        (body) => body.length,
        () => -1,
      );
      assert.deepEqual([received, response.complete()], [60_000, true]);
    } finally {
      await closeServer(upstream);
    }
  });

  it('fails at once, without trying HTTP/1.1, when Mapbox cannot be reached at all', async () => {
    const vacant = await rawHttp2(ignore);
    await vacant.close();
    const opened = { connections: 0 };
    const countConnection = () => {
      opened.connections += 1;
    };
    diagnostics.subscribe('net.client.socket', countConnection);
    const transport = createHttp2Transport({ healthCheckMs: 1_000, connectTimeoutMs: 2_000 });
    try {
      await assert.rejects(
        transport(new URL(`http://127.0.0.1:${vacant.port}/v4/x/1/1/1.mvt`), {
          method: 'GET',
          headers: {},
          signal: AbortSignal.timeout(2_000),
        }),
        { code: 'ECONNREFUSED' },
      );
      assert.equal(opened.connections, 1);
    } finally {
      diagnostics.unsubscribe('net.client.socket', countConnection);
    }
  });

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
