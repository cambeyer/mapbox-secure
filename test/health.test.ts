import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { buffer } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import type { MapboxHandler } from '../src/index.ts';
import {
  handlerFor,
  lengthOf,
  probingTransport,
  rawHttp2,
  requestTile,
  respondBytes,
  respondLater,
  respondOk,
  stallEventLoop,
  startRelay,
  statusOf,
} from './fixtures/upstream-helpers.ts';
import { appRequest, ignore, sequence, tile, until, wait } from './helpers.ts';

const readAll = async (reader: ReadableStreamDefaultReader<Uint8Array> | undefined, bytes = 0): Promise<number> => {
  const chunk = await reader?.read();
  return !chunk || chunk.done ? bytes : readAll(reader, bytes + chunk.value.byteLength);
};

const cancelSecondTile = async (endpoint: MapboxHandler) => {
  const controller = new AbortController();
  const cancelled = endpoint.handleRequest(appRequest(tile(2), { signal: controller.signal })).catch(ignore);
  await wait(50);
  controller.abort();
  await cancelled;
};

const assertSecondTileOnFreshConnection = async (
  url: (path: string) => string,
  relay: { connections: () => number },
) => {
  const response = await fetch(url(tile(2)));
  assert.deepEqual([response.status, await response.text()], [200, 'ok']);
  assert.equal(relay.connections(), 2);
};

describe('HTTP/2 health checks', () => {
  it('still delivers a response that fully arrived when it gives up on a connection that went silent', async (context) => {
    const bodyBytes = 2_400_000;
    const upstream = await rawHttp2(context, (stream, index) => {
      if (index !== 1) return;
      respondBytes(stream, bodyBytes, 7);
    });
    const relay = await startRelay(context, { targetPort: upstream.port });
    const { endpoint, events } = await handlerFor(context, relay.origin, { timeoutMs: 2_000 });
    const big = await endpoint.handleRequest(appRequest(tile(1)));
    const reader = big.body?.getReader();
    const first = (await reader?.read())?.value?.byteLength ?? 0;
    await until(() => upstream.finished() === 1);
    await wait(100);
    relay.silence(1);
    await cancelSecondTile(endpoint);
    await wait(800);
    assert.equal(first + (await readAll(reader)), bodyBytes);
    await until(() => events.length === 2);
    assert.deepEqual(events.map((event) => event.type).sort(), ['cancelled', 'completed']);
  });

  it('notices a connection that goes silent while a response is streaming, without waiting for timeoutMs', async (context) => {
    const upstream = await rawHttp2(context, (stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
      stream.write(Buffer.alloc(50_000, 7));
    });
    const relay = await startRelay(context, { targetPort: upstream.port });
    const { endpoint, events } = await handlerFor(context, relay.origin, { timeoutMs: 2_000 });
    const response = await endpoint.handleRequest(appRequest(tile(1)));
    const reader = response.body?.getReader();
    await reader?.read();
    relay.silence(1);
    await readAll(reader).catch(ignore);
    await until(() => events.length === 1, 4_000);
    const failed = events[0];
    assert.equal(failed?.type === 'error' && String(failed.error), 'Error: Mapbox ended the response early');
  });

  it('lets a response a slow browser is still reading finish on a connection Mapbox is closing', async (context) => {
    const bodyBytes = 6_000_000;
    const upstream = await rawHttp2(context, (stream, index) => {
      if (index === 1) {
        respondBytes(stream, bodyBytes, 5);
        return;
      }
      stream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR, 2 ** 31 - 1);
    });
    const { endpoint, events } = await handlerFor(context, upstream.url, { timeoutMs: 2_000 });
    const slow = await endpoint.handleRequest(appRequest(tile(1)));
    await cancelSecondTile(endpoint);
    await wait(1_500);
    assert.equal((await slow.arrayBuffer()).byteLength, bodyBytes);
    await until(() => events.length === 2);
    assert.deepEqual(events.map((event) => event.type).sort(), ['cancelled', 'completed']);
  });

  it('drops a connection that goes silent mid-session and retries on a fresh one, well within timeoutMs', async (context) => {
    const upstream = await rawHttp2(context, respondOk);
    const relay = await startRelay(context, { targetPort: upstream.port });
    const { url } = await handlerFor(context, relay.origin, { timeoutMs: 1_200 });
    assert.equal((await fetch(url(tile(1)))).status, 200);
    relay.silence(1);
    await assertSecondTileOnFreshConnection(url, relay);
  });

  it("keeps probing a waiting request's connection after its ping was answered, until Mapbox answers", async (context) => {
    const upstream = await rawHttp2(context, (stream, index) => {
      if (index !== 2) respondOk(stream);
    });
    const relay = await startRelay(context, { targetPort: upstream.port });
    const { url } = await handlerFor(context, relay.origin, { timeoutMs: 1_600 });
    assert.equal((await fetch(url(tile(1)))).status, 200);
    upstream.onPing(() => setTimeout(() => relay.silence(1), 30));
    await assertSecondTileOnFreshConnection(url, relay);
  });

  it('postpones, rather than skips, a probe that finds the connection has just answered a ping', async (context) => {
    const upstream = await rawHttp2(context, (stream, index) => respondLater(stream, index === 1 ? 150 : 300));
    const relay = await startRelay(context, { targetPort: upstream.port });
    const transport = probingTransport(100);
    const first = statusOf(requestTile(transport, relay.origin, 1));
    await wait(50);
    const second = statusOf(requestTile(transport, relay.origin, 2, AbortSignal.timeout(1_500)));
    assert.equal(await first, 200);
    relay.silence(1);
    assert.equal(await second, 200);
    assert.equal(relay.connections(), 2);
  });

  it('checks a connection when a request on it is cancelled before Mapbox answers', async (context) => {
    const upstream = await rawHttp2(context, respondOk);
    const relay = await startRelay(context, { targetPort: upstream.port });
    const transport = probingTransport(100);
    assert.equal(await statusOf(requestTile(transport, relay.origin, 1)), 200);
    relay.silence(1);
    const controller = new AbortController();
    const cancelled = statusOf(requestTile(transport, relay.origin, 2, controller.signal));
    await wait(20);
    controller.abort();
    await cancelled;
    await until(() => relay.closed() === 1, 1_000);
  });

  it('stops probing a connection once the request waiting on it is cancelled', async (context) => {
    const upstream = await rawHttp2(context, (stream, index) => {
      if (index === 1) respondOk(stream);
    });
    const transport = probingTransport(100);
    assert.equal(await statusOf(requestTile(transport, upstream.url, 1)), 200);
    const controller = new AbortController();
    const cancelled = statusOf(requestTile(transport, upstream.url, 2, controller.signal));
    await until(() => upstream.streams() === 2);
    controller.abort();
    await cancelled;
    await wait(50);
    const afterCancel = upstream.pings();
    await wait(400);
    assert.equal(upstream.pings(), afterCancel, 'no pings once nothing waits on the connection');
  });

  it('stops probing a connection when a request cannot even be sent on it', async (context) => {
    const upstream = await rawHttp2(context, respondOk);
    const transport = probingTransport(100);
    assert.equal(await statusOf(requestTile(transport, upstream.url, 1)), 200);
    const before = upstream.pings();
    const refused = transport(new URL(`${upstream.url}${tile(2)}`), {
      method: 'GET',
      headers: { connection: 'close' },
      signal: AbortSignal.timeout(1_000),
    });
    await statusOf(refused);
    await wait(400);
    assert.equal(upstream.pings(), before, 'no probe outlived the refused request');
  });

  it('keeps a busy connection whose ping reply is queued behind data on a slow link', async (context) => {
    const upstream = await rawHttp2(context, (stream, index) => {
      if (index === 2) return void respondLater(stream, 200, Buffer.alloc(1_000, 2));
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
      stream.end(Buffer.alloc(60_000, 1));
    });
    const relay = await startRelay(context, { targetPort: upstream.port, bytesPerSecond: 100_000 });
    const transport = probingTransport(100);
    const streamed = lengthOf(requestTile(transport, relay.origin, 1));
    await until(() => upstream.streams() === 1);
    const waited = lengthOf(requestTile(transport, relay.origin, 2));
    assert.deepEqual(await Promise.all([streamed, waited]), [60_000, 1_000]);
    assert.equal(upstream.sessions(), 1, 'the busy connection was kept');
  });

  it('does not count an event-loop stall against a health-check ping that has not been sent yet', async (context) => {
    const upstream = await rawHttp2(context, (stream, index) => {
      if (index === 2) return void respondLater(stream, 600, Buffer.alloc(20_000, 2));
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream', 'content-length': '20000' });
      stream.write(Buffer.alloc(10_000, 1));
      setTimeout(() => stream.end(Buffer.alloc(10_000, 1)), 800);
    });
    const transport = probingTransport(200);
    const streaming = lengthOf(requestTile(transport, upstream.url, 1));
    await until(() => upstream.streams() === 1);
    const waiting = lengthOf(requestTile(transport, upstream.url, 2));
    setTimeout(() => stallEventLoop(300), 200);
    assert.deepEqual(await Promise.all([streaming, waiting]), [20_000, 20_000]);
    assert.equal(upstream.sessions(), 1, 'the healthy connection was kept');
  });

  it('pings a connection at most once per health-check interval, however many requests wait on it', async (context) => {
    const pingTimes: number[] = [];
    const upstream = await rawHttp2(context, (stream) => respondLater(stream, 300));
    const transport = probingTransport(100);
    const fetchText = (index: number) =>
      requestTile(transport, upstream.url, index).then((response) => buffer(response.body).then(String));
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
  });

  it('pings a connection at most once per health-check interval as requests are cancelled before Mapbox answers', async (context) => {
    const upstream = await rawHttp2(context, (stream, index) =>
      index === 1 ? respondOk(stream) : respondLater(stream, 1_000),
    );
    const transport = probingTransport(500);
    assert.equal(await statusOf(requestTile(transport, upstream.url, 0)), 200);
    const before = upstream.pings();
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
    const pings = upstream.pings() - before;
    assert.ok(pings >= 1, 'the cancellations prompted a check');
    assert.ok(pings <= 2, `${pings} pings for 20 cancellations`);
  });
});
