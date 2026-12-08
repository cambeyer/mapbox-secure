import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { buffer } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { createHttp2Transport } from '../src/upstream.ts';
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
import { ignore, sequence, tile, until, wait } from './helpers.ts';

describe('HTTP/2 health checks', () => {
  it('still delivers a response that fully arrived when it gives up on a connection that went silent', async () => {
    const bodyBytes = 2_400_000;
    const upstream = await rawHttp2((stream, index) => {
      if (index !== 1) return;
      stream.respond({
        ':status': 200,
        'content-type': 'application/octet-stream',
        'content-length': String(bodyBytes),
      });
      stream.end(Buffer.alloc(bodyBytes, 7));
    });
    const relay = await startRelay({ targetPort: upstream.port });
    const { endpoint, events, server } = await handlerFor(relay.origin, { timeoutMs: 2_000 });
    try {
      const big = await endpoint.handleRequest(new Request(`https://app.example.com${tile(1)}`));
      const reader = big.body?.getReader();
      const received = { bytes: (await reader?.read())?.value?.byteLength ?? 0 };
      await until(() => upstream.finished() === 1);
      await wait(100);
      relay.silence(1);
      const controller = new AbortController();
      const cancelled = endpoint
        .handleRequest(new Request(`https://app.example.com${tile(2)}`, { signal: controller.signal }))
        .catch(ignore);
      await wait(50);
      controller.abort();
      await cancelled;
      await wait(800);
      const drain = async (): Promise<void> => {
        const chunk = await reader?.read();
        if (!chunk || chunk.done) return;
        received.bytes += chunk.value.byteLength;
        return drain();
      };
      await drain();
      assert.equal(received.bytes, bodyBytes);
      await until(() => events.length === 2);
      assert.deepEqual(events.map((event) => event.type).sort(), ['cancelled', 'completed']);
    } finally {
      await server.close();
      await relay.close();
      await upstream.close();
    }
  });

  it('notices a connection that goes silent while a response is streaming, without waiting for timeoutMs', async () => {
    const upstream = await rawHttp2((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
      stream.write(Buffer.alloc(50_000, 7));
    });
    const relay = await startRelay({ targetPort: upstream.port });
    const { endpoint, events, server } = await handlerFor(relay.origin, { timeoutMs: 2_000 });
    try {
      const response = await endpoint.handleRequest(new Request(`https://app.example.com${tile(1)}`));
      const reader = response.body?.getReader();
      await reader?.read();
      relay.silence(1);
      const drain = async (): Promise<void> => {
        const chunk = await reader?.read();
        if (chunk && !chunk.done) return drain();
      };
      await drain().catch(ignore);
      await until(() => events.length === 1, 4_000);
      const failed = events[0];
      assert.equal(failed?.type === 'error' && String(failed.error), 'Error: Mapbox ended the response early');
    } finally {
      await server.close();
      await relay.close();
      await upstream.close();
    }
  });

  it('lets a response a slow browser is still reading finish on a connection Mapbox is closing', async () => {
    const bodyBytes = 6_000_000;
    const upstream = await rawHttp2((stream, index) => {
      if (index === 1) {
        stream.respond({
          ':status': 200,
          'content-type': 'application/octet-stream',
          'content-length': String(bodyBytes),
        });
        stream.end(Buffer.alloc(bodyBytes, 5));
        return;
      }
      stream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR, 2 ** 31 - 1);
    });
    const { endpoint, events, server } = await handlerFor(upstream.url, { timeoutMs: 2_000 });
    try {
      const slow = await endpoint.handleRequest(new Request(`https://app.example.com${tile(1)}`));
      const controller = new AbortController();
      const cancelled = endpoint
        .handleRequest(new Request(`https://app.example.com${tile(2)}`, { signal: controller.signal }))
        .catch(ignore);
      await wait(50);
      controller.abort();
      await cancelled;
      await wait(1_500);
      assert.equal((await slow.arrayBuffer()).byteLength, bodyBytes);
      await until(() => events.length === 2);
      assert.deepEqual(events.map((event) => event.type).sort(), ['cancelled', 'completed']);
    } finally {
      await server.close();
      await upstream.close();
    }
  });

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
