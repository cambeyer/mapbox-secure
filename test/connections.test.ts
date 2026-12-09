import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

describe('HTTP/2 connections and process exit', () => {
  const runChild = async (script: string) => {
    const child = spawn(
      process.execPath,
      ['--dns-result-order=ipv6first', '--input-type=module', '--eval', prelude + script],
      {
        stdio: ['ignore', 'pipe', 'inherit'],
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: fileURLToPath(new URL('./fixtures/localhost-cert.pem', import.meta.url)),
        },
      },
    );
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
  const moduleHref = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const prelude = `
    import { createMapboxHandler } from ${moduleHref('../src/index.ts')};
    import { startRawHttp2Server } from ${moduleHref('./fixtures/raw-http2-server.ts')};
    import { listenOn, wait } from ${moduleHref('./net.ts')};
    const handler = (options) => createMapboxHandler({
      accessToken: 'pk.eyJ1IjoicmVhbCJ9.signature',
      authorize: () => true,
      allow: ['/v4/**'],
      requireSku: false,
      ...options,
    });
    const report = (value) => {
      process.stdout.write(JSON.stringify(value));
      process.exit(0);
    };
    const tileRequest = (init) => new Request('https://app.example.com/mapbox/v4/x/1/1/1.mvt', init);
    const settledOutcome = async (options, delayMs) => {
      const events = [];
      const response = await handler({ ...options, onEvent: (event) => events.push(event.type) }).handleRequest(tileRequest());
      await wait(delayMs);
      const length = await response.arrayBuffer().then((body) => body.byteLength, () => -1);
      await wait(20);
      return response.status + ' ' + length + ' ' + events.join(',');
    };
  `;
  const workerServer = (fixture: string, workerData: unknown) => `
    import { Worker } from 'node:worker_threads';
    const server = new Worker(new URL(${moduleHref(`./fixtures/${fixture}`)}), {
      workerData: ${JSON.stringify(workerData)},
      execArgv: [],
    });
    const port = await new Promise((resolve) => server.on('message', (message) => message.type === 'listening' && resolve(message.port)));
    server.unref();
  `;

  [false, true].forEach((tls) => {
    it(`keeps the process alive for a pending request, and lets it exit while the connection idles (${tls ? 'TLS' : 'h2c'} to a dual-stack name)`, async () => {
      const result = await runChild(`${workerServer('slow-http2-server.ts', { delayMs: 300, tls })}
        const response = await handler({ upstream: '${tls ? 'https' : 'http'}://localhost:' + port, http2: true, timeoutMs: 15_000 }).handleRequest(tileRequest());
        process.stdout.write(await response.text());
      `);
      assert.deepEqual([result.code, result.output], [0, 'ok'], 'the pending request kept the process alive');
      assert.ok(result.seconds < 2, `the idle connection kept the process alive for ${result.seconds.toFixed(1)} s`);
    });
  });

  [undefined, 2].forEach((goawayCode) => {
    it(`delivers complete responses that Mapbox sends together in one write${goawayCode === undefined ? '' : ', even with a GOAWAY carrying an error'}`, async () => {
      const result = await runChild(`
      const { port } = await startRawHttp2Server({ mode: 'burst', tls: true, streams: 20, bodyBytes: 3_000, gzip: true, goawayCode: ${goawayCode} });
      const round = async () => {
        const mapbox = handler({ upstream: 'https://127.0.0.1:' + port });
        return Promise.all(Array.from({ length: 20 }, async () => {
          const response = await mapbox.handleRequest(tileRequest({ headers: { 'accept-encoding': 'gzip' } }));
          const whole = await response.arrayBuffer().then((body) => body.byteLength > 3_000, () => false);
          return response.status + (whole ? ' whole' : ' cut short');
        }));
      };
      const outcomes = [...(await round()), ...(await round()), ...(await round()), ...(await round()), ...(await round())];
      report([...new Set(outcomes)]);
    `);
      assert.deepEqual([result.code, JSON.parse(result.output)], [0, ['200 whole']]);
    });
  });

  [300_000, 2_800_000].forEach((bodyBytes) => {
    it(`delivers a complete ${bodyBytes / 1_000_000} MB response even when Mapbox closes the connection in the same write`, async () => {
      const result = await runChild(`
        const { port } = await startRawHttp2Server({ mode: 'close', tls: true, bodyBytes: ${bodyBytes} });
        const fetchOnce = () => settledOutcome({ upstream: 'https://127.0.0.1:' + port }, 500);
        const outcomes = [await fetchOnce(), await fetchOnce(), await fetchOnce()];
        report([...new Set(outcomes)]);
      `);
      assert.deepEqual([result.code, JSON.parse(result.output)], [0, [`200 ${bodyBytes} completed`]]);
    });
  });

  it('rescues a whole response that arrived in thousands of tiny frames without overflowing the stack', async () => {
    const result = await runChild(`
      const { port } = await startRawHttp2Server({ mode: 'close', tls: false, bodyBytes: 2_800_000, frameBytes: 16 });
      report(await settledOutcome({ upstream: 'http://127.0.0.1:' + port, http2: true }, 1_000));
    `);
    assert.deepEqual([result.code, JSON.parse(result.output || '""')], [0, '200 2800000 completed']);
  });

  const slowHandshake = (scenario: string) => `
    import { readFileSync } from 'node:fs';
    import http2 from 'node:http2';
    import net from 'node:net';
    import { probingTransport } from ${moduleHref('./fixtures/upstream-helpers.ts')};
    const fixture = (name) => readFileSync(new URL(name, ${moduleHref('./fixtures/')}));
    const delayedRelay = async (delayMs) => {
      const server = http2.createSecureServer({ key: fixture('localhost-key.pem'), cert: fixture('localhost-cert.pem') });
      server.on('stream', (stream) => stream.respond({ ':status': 200 }) || stream.end('ok'));
      const target = await listenOn(server);
      const counted = { connections: 0 };
      const relay = net.createServer((client) => {
        counted.connections += 1;
        const upstream = net.connect(target, '127.0.0.1');
        client.on('error', () => upstream.destroy());
        upstream.on('error', () => client.destroy());
        setTimeout(() => client.pipe(upstream).pipe(client), delayMs);
      });
      return { url: new URL('https://localhost:' + (await listenOn(relay)) + '/v4/x/1/1/1.mvt'), connections: () => counted.connections };
    };
    const fetchText = async (transport, url, signal) => {
      const response = await transport(url, { method: 'GET', headers: {}, signal });
      const chunks = [];
      for await (const chunk of response.body) chunks.push(chunk);
      return response.status + ' ' + Buffer.concat(chunks).toString();
    };
    const fetched = (transport, relay) => fetchText(transport, relay.url, AbortSignal.timeout(5_000));
    const cancelled = (transport, relay, milliseconds) =>
      fetchText(transport, relay.url, AbortSignal.timeout(milliseconds)).catch(() => 'cancelled');
    report(await (async () => { ${scenario} })());
  `;
  const handshakeOutcome = async (scenario: string) => {
    const result = await runChild(slowHandshake(scenario));
    assert.equal(result.code, 0);
    return JSON.parse(result.output) as unknown;
  };

  it('reuses a connection still opening when a new request arrives within its grace period', async () => {
    const outcome = await handshakeOutcome(`
      const relay = await delayedRelay(600);
      const transport = probingTransport(200);
      await cancelled(transport, relay, 50);
      await wait(20);
      return [await fetched(transport, relay), relay.connections()];
    `);
    assert.deepEqual(outcome, ['200 ok', 1]);
  });

  it('keeps a connection that finished opening during its grace period', async () => {
    const outcome = await handshakeOutcome(`
      const relay = await delayedRelay(100);
      const transport = probingTransport(400);
      await cancelled(transport, relay, 50);
      await wait(10);
      const first = await fetched(transport, relay);
      await wait(600);
      return [first, await fetched(transport, relay), relay.connections()];
    `);
    assert.deepEqual(outcome, ['200 ok', '200 ok', 1]);
  });

  it('restarts the grace period each time a connection still opening goes idle', async () => {
    const outcome = await handshakeOutcome(`
      const relay = await delayedRelay(1_200);
      const transport = probingTransport(400);
      const first = cancelled(transport, relay, 50);
      await wait(60);
      await cancelled(transport, relay, 340);
      await first;
      await wait(100);
      return [await fetched(transport, relay), relay.connections()];
    `);
    assert.deepEqual(outcome, ['200 ok', 1]);
  });

  it('counts only requests that reached Mapbox toward the cancellation limit', async () => {
    const outcome = await handshakeOutcome(`
      const relay = await delayedRelay(800);
      const transport = probingTransport(3_750);
      await [1, 2, 3, 4, 5].reduce(
        (previous) => previous.then(() => Promise.all(Array.from({ length: 100 }, () => cancelled(transport, relay, 50)))),
        Promise.resolve(),
      );
      return [await fetched(transport, relay), relay.connections()];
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
      const result = await runChild(`${workerServer('silent-server.ts', {})}
        const response = await handler({ upstream: 'https://192.0.2.1', http2: true, timeoutMs: ${timeoutMs} }).handleRequest(tileRequest({ signal: ${signal} }));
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
      const result = await runChild(`${workerServer('silent-server.ts', {})}
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 200);
        const response = await handler({ upstream: 'https://${host}:' + port, http2: true, timeoutMs: 15_000 }).handleRequest(tileRequest({ signal: controller.signal }));
        process.stdout.write(String(response.status));
      `);
      assert.deepEqual([result.code, result.output], [0, '499']);
      assert.ok(result.seconds < 2, `the hanging handshake kept the process alive for ${result.seconds.toFixed(1)} s`);
    });
  });
});
