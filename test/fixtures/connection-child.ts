import { readFileSync } from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import { buffer } from 'node:stream/consumers';
import { Worker } from 'node:worker_threads';
import { createMapboxHandler, type MapboxHandlerOptions } from '../../src/index.ts';
import { sequence } from '../helpers.ts';
import { listenOn, wait } from '../net.ts';
import { startRawHttp2Server } from './raw-http2-server.ts';
import type { SlowServerMessage } from './slow-http2-server.ts';
import { probingTransport, type Transport } from './upstream-helpers.ts';

const handler = (options: Partial<MapboxHandlerOptions<unknown>>) =>
  createMapboxHandler({
    accessToken: 'pk.eyJ1IjoicmVhbCJ9.signature',
    authorize: () => true,
    allow: ['/v4/**'],
    requireSku: false,
    ...options,
  });

const report = (value: unknown) => {
  process.stdout.write(JSON.stringify(value));
  process.exit(0);
};

const tileRequest = (init?: RequestInit) => new Request('https://app.example.com/mapbox/v4/x/1/1/1.mvt', init);

const settledOutcome = async (options: Partial<MapboxHandlerOptions<unknown>>, delayMs: number) => {
  const events: string[] = [];
  const response = await handler({ ...options, onEvent: (event) => events.push(event.type) }).handleRequest(
    tileRequest(),
  );
  await wait(delayMs);
  const length = await response.arrayBuffer().then(
    (body) => body.byteLength,
    () => -1,
  );
  await wait(20);
  return `${response.status} ${length} ${events.join(',')}`;
};

const workerPort = async (path: string, workerData: unknown) => {
  const server = new Worker(new URL(path, import.meta.url), { workerData, execArgv: [] });
  const port = await new Promise<number>((resolve) =>
    server.on('message', (message: SlowServerMessage) => message.type === 'listening' && resolve(message.port)),
  );
  server.unref();
  return port;
};

const fixture = (name: string) => readFileSync(new URL(name, import.meta.url));

const delayedRelay = async (delayMs: number) => {
  const server = http2.createSecureServer({ key: fixture('localhost-key.pem'), cert: fixture('localhost-cert.pem') });
  server.on('stream', (stream: http2.ServerHttp2Stream) => {
    stream.respond({ ':status': 200 });
    stream.end('ok');
  });
  const target = await listenOn(server);
  const counted = { connections: 0 };
  const relay = net.createServer((client) => {
    counted.connections += 1;
    const upstream = net.connect(target, '127.0.0.1');
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    setTimeout(() => client.pipe(upstream).pipe(client), delayMs);
  });
  return {
    url: new URL(`https://localhost:${await listenOn(relay)}/v4/x/1/1/1.mvt`),
    connections: () => counted.connections,
  };
};

type Relay = Awaited<ReturnType<typeof delayedRelay>>;

const fetchText = async (transport: Transport, relay: Relay, signal: AbortSignal) => {
  const response = await transport(relay.url, { method: 'GET', headers: {}, signal });
  return `${response.status} ${await buffer(response.body)}`;
};

const fetched = (transport: Transport, relay: Relay) => fetchText(transport, relay, AbortSignal.timeout(5_000));

const cancelled = (transport: Transport, relay: Relay, milliseconds: number) =>
  fetchText(transport, relay, AbortSignal.timeout(milliseconds)).catch(() => 'cancelled');

const scenarios = {
  pendingRequest: async ({ tls }: { tls: boolean }) => {
    const port = await workerPort('./slow-http2-server.ts', { delayMs: 300, tls });
    const upstream = `${tls ? 'https' : 'http'}://localhost:${port}`;
    const response = await handler({ upstream, http2: true, timeoutMs: 15_000 }).handleRequest(tileRequest());
    process.stdout.write(await response.text());
  },
  burst: async (options: { goawayCode?: number }) => {
    const { port } = await startRawHttp2Server({
      mode: 'burst',
      tls: true,
      streams: 20,
      bodyBytes: 3_000,
      gzip: true,
      ...options,
    });
    const round = () => {
      const mapbox = handler({ upstream: `https://127.0.0.1:${port}` });
      return Promise.all(
        Array.from({ length: 20 }, async () => {
          const response = await mapbox.handleRequest(tileRequest({ headers: { 'accept-encoding': 'gzip' } }));
          const whole = await response.arrayBuffer().then(
            (body) => body.byteLength > 3_000,
            () => false,
          );
          return `${response.status}${whole ? ' whole' : ' cut short'}`;
        }),
      );
    };
    report([...new Set((await sequence(Array.from({ length: 5 }), round)).flat())]);
  },
  closeInOneWrite: async ({ bodyBytes }: { bodyBytes: number }) => {
    const { port } = await startRawHttp2Server({ mode: 'close', tls: true, bodyBytes });
    const outcomes = await sequence(Array.from({ length: 3 }), () =>
      settledOutcome({ upstream: `https://127.0.0.1:${port}` }, 500),
    );
    report([...new Set(outcomes)]);
  },
  tinyFrames: async () => {
    const { port } = await startRawHttp2Server({ mode: 'close', tls: false, bodyBytes: 2_800_000, frameBytes: 16 });
    report(await settledOutcome({ upstream: `http://127.0.0.1:${port}`, http2: true }, 1_000));
  },
  reuseOpening: async () => {
    const relay = await delayedRelay(600);
    const transport = probingTransport(200);
    await cancelled(transport, relay, 50);
    await wait(20);
    report([await fetched(transport, relay), relay.connections()]);
  },
  keepOpened: async () => {
    const relay = await delayedRelay(100);
    const transport = probingTransport(400);
    await cancelled(transport, relay, 50);
    await wait(10);
    const first = await fetched(transport, relay);
    await wait(600);
    report([first, await fetched(transport, relay), relay.connections()]);
  },
  restartGrace: async () => {
    const relay = await delayedRelay(1_200);
    const transport = probingTransport(400);
    const first = cancelled(transport, relay, 50);
    await wait(60);
    await cancelled(transport, relay, 340);
    await first;
    await wait(100);
    report([await fetched(transport, relay), relay.connections()]);
  },
  countReached: async () => {
    const relay = await delayedRelay(800);
    const transport = probingTransport(3_750);
    await sequence(Array.from({ length: 5 }), () =>
      Promise.all(Array.from({ length: 100 }, () => cancelled(transport, relay, 50))),
    );
    report([await fetched(transport, relay), relay.connections()]);
  },
  unanswered: async ({ timeoutMs, signalMs }: { timeoutMs: number; signalMs?: number | undefined }) => {
    await workerPort('./silent-server.ts', {});
    const response = await handler({ upstream: 'https://192.0.2.1', http2: true, timeoutMs }).handleRequest(
      tileRequest(signalMs === undefined ? undefined : { signal: AbortSignal.timeout(signalMs) }),
    );
    process.stdout.write(String(response.status));
  },
  hangingHandshake: async ({ host }: { host: string }) => {
    const port = await workerPort('./silent-server.ts', {});
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const response = await handler({
      upstream: `https://${host}:${port}`,
      http2: true,
      timeoutMs: 15_000,
    }).handleRequest(tileRequest({ signal: controller.signal }));
    process.stdout.write(String(response.status));
  },
};

export type Scenarios = typeof scenarios;

const [name, parameters = '{}'] = process.argv.slice(2);
await scenarios[name as keyof Scenarios](JSON.parse(parameters));
