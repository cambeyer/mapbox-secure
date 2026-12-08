import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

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

  [undefined, 2].forEach((goawayCode) => {
    it(`delivers complete responses that Mapbox sends together in one write${goawayCode === undefined ? '' : ', even with a GOAWAY carrying an error'}`, async () => {
      const result = await runChild(`
      import { createMapboxHandler } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
      import { startRawHttp2Server } from ${JSON.stringify(new URL('./fixtures/raw-http2-server.ts', import.meta.url).href)};
      const { port } = await startRawHttp2Server({ mode: 'burst', tls: true, streams: 20, bodyBytes: 3_000, gzip: true, goawayCode: ${goawayCode} });
      const round = async () => {
        const mapbox = createMapboxHandler({
          accessToken: 'pk.eyJ1IjoicmVhbCJ9.signature',
          upstream: 'https://127.0.0.1:' + port,
          authorize: () => true,
          allow: ['/v4/**'],
          requireSku: false,
        });
        const tile = () => new Request('https://app.example.com/mapbox/v4/x/1/1/1.mvt', { headers: { 'accept-encoding': 'gzip' } });
        return Promise.all(Array.from({ length: 20 }, async () => {
          const response = await mapbox.handleRequest(tile());
          const whole = await response.arrayBuffer().then((body) => body.byteLength > 3_000, () => false);
          return response.status + (whole ? ' whole' : ' cut short');
        }));
      };
      const outcomes = [...(await round()), ...(await round()), ...(await round()), ...(await round()), ...(await round())];
      process.stdout.write(JSON.stringify([...new Set(outcomes)]));
      process.exit(0);
    `);
      assert.deepEqual([result.code, JSON.parse(result.output)], [0, ['200 whole']]);
    });
  });

  [300_000, 2_800_000].forEach((bodyBytes) => {
    it(`delivers a complete ${bodyBytes / 1_000_000} MB response even when Mapbox closes the connection in the same write`, async () => {
      const result = await runChild(`
        import { createMapboxHandler } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
        import { startRawHttp2Server } from ${JSON.stringify(new URL('./fixtures/raw-http2-server.ts', import.meta.url).href)};
        const { port } = await startRawHttp2Server({ mode: 'close', tls: true, bodyBytes: ${bodyBytes} });
        const fetchOnce = async () => {
          const events = [];
          const mapbox = createMapboxHandler({
            accessToken: 'pk.eyJ1IjoicmVhbCJ9.signature',
            upstream: 'https://127.0.0.1:' + port,
            authorize: () => true,
            allow: ['/v4/**'],
            requireSku: false,
            onEvent: (event) => events.push(event.type),
          });
          const response = await mapbox.handleRequest(new Request('https://app.example.com/mapbox/v4/x/1/1/1.mvt'));
          await new Promise((resolve) => setTimeout(resolve, 500));
          const length = await response.arrayBuffer().then((body) => body.byteLength, () => -1);
          await new Promise((resolve) => setTimeout(resolve, 20));
          return response.status + ' ' + length + ' ' + events.join(',');
        };
        const outcomes = [await fetchOnce(), await fetchOnce(), await fetchOnce()];
        process.stdout.write(JSON.stringify([...new Set(outcomes)]));
        process.exit(0);
      `);
      assert.deepEqual([result.code, JSON.parse(result.output)], [0, [`200 ${bodyBytes} completed`]]);
    });
  });

  it('rescues a whole response that arrived in thousands of tiny frames without overflowing the stack', async () => {
    const result = await runChild(`
      import { createMapboxHandler } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
      import { startRawHttp2Server } from ${JSON.stringify(new URL('./fixtures/raw-http2-server.ts', import.meta.url).href)};
      const { port } = await startRawHttp2Server({ mode: 'close', tls: false, bodyBytes: 2_800_000, frameBytes: 16 });
      const events = [];
      const mapbox = createMapboxHandler({
        accessToken: 'pk.eyJ1IjoicmVhbCJ9.signature',
        upstream: 'http://127.0.0.1:' + port,
        http2: true,
        authorize: () => true,
        allow: ['/v4/**'],
        requireSku: false,
        onEvent: (event) => events.push(event.type),
      });
      const response = await mapbox.handleRequest(new Request('https://app.example.com/mapbox/v4/x/1/1/1.mvt'));
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const length = await response.arrayBuffer().then((body) => body.byteLength, () => -1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      process.stdout.write(JSON.stringify(response.status + ' ' + length + ' ' + events.join(',')));
      process.exit(0);
    `);
    assert.deepEqual([result.code, JSON.parse(result.output || '""')], [0, '200 2800000 completed']);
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
