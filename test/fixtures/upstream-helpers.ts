import http2 from 'node:http2';
import net from 'node:net';
import { buffer } from 'node:stream/consumers';
import type { TestContext } from 'node:test';
import { createHttp2Transport, type UpstreamResponse } from '../../src/upstream.ts';
import { closeServer, ignore, listenOn, serveEndpoint, tile } from '../helpers.ts';

export type Transport = ReturnType<typeof createHttp2Transport>;
export type Route = 'pipe' | 'hold' | 'reset';

export const stallEventLoop = (milliseconds: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

export const rawHttp2 = async (
  context: TestContext,
  onStream: (stream: http2.ServerHttp2Stream, index: number) => void,
  settings: http2.Settings = {},
) => {
  const counters = { streams: 0, sessions: 0, finished: 0, pings: 0 };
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
      .on('ping', () => {
        counters.pings += 1;
        listeners.ping?.();
      })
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
  const close = () => {
    sessions.forEach((session) => {
      session.destroy();
    });
    return closeServer(server);
  };
  context.after(close);
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    streams: () => counters.streams,
    sessions: () => counters.sessions,
    openSessions: () => sessions.size,
    finished: () => counters.finished,
    pings: () => counters.pings,
    onPing: (listener: () => void) => {
      listeners.ping = listener;
    },
    drop: (session: http2.Http2Session | undefined) => sockets.get(session?.socket.remotePort)?.end(),
    close,
  };
};

export const respondOk = (stream: http2.ServerHttp2Stream) => {
  stream.respond({ ':status': 200, 'content-type': 'application/x-protobuf' });
  stream.end('ok');
};

export const respondBytes = (stream: http2.ServerHttp2Stream, bodyBytes: number, fill: number) => {
  stream.respond({ ':status': 200, 'content-type': 'application/octet-stream', 'content-length': String(bodyBytes) });
  stream.end(Buffer.alloc(bodyBytes, fill));
};

export const probingTransport = (healthCheckMs: number) =>
  createHttp2Transport({ healthCheckMs, connectTimeoutMs: 5_000 });

export const respondLater = (stream: http2.ServerHttp2Stream, delayMs: number, body: string | Buffer = 'ok') =>
  setTimeout(() => {
    if (stream.destroyed) return;
    stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
    stream.end(body);
  }, delayMs);

export const startRelay = async (
  context: TestContext,
  {
    targetPort = 0,
    route = () => 'pipe',
    bytesPerSecond,
  }: {
    targetPort?: number;
    route?: (index: number, http2: boolean) => Route;
    bytesPerSecond?: number;
  },
) => {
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
  context.after(() => {
    sockets.forEach((socket) => {
      socket.destroy();
    });
    return closeServer(server);
  });
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    connections: () => state.connections,
    http2Attempts: () => state.http2Attempts,
    closed: () => state.closed,
    silence: (index: number) => {
      silenced.add(index);
    },
  };
};

export const requestTile = (
  transport: Transport,
  origin: string,
  index: number,
  signal: AbortSignal = AbortSignal.timeout(3_000),
) => transport(new URL(`${origin}${tile(index)}`), { method: 'GET', headers: {}, signal });

export const statusOf = (pending: Promise<UpstreamResponse>) =>
  pending.then(
    (response) => response.status,
    () => 0,
  );

export const lengthOf = (pending: Promise<UpstreamResponse>) =>
  pending.then(
    async (response) => (await buffer(response.body)).length,
    () => 0,
  );

export const handlerFor = (context: TestContext, upstream: string, { timeoutMs = 2_000 } = {}) =>
  serveEndpoint(context, { upstream, http2: true, timeoutMs, authorize: () => ({ id: 'alice' }) });
