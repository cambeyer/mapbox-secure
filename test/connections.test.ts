import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Scenarios } from './fixtures/connection-child.ts';

describe('HTTP/2 connections and process exit', () => {
  const runChild = async <Name extends keyof Scenarios>(name: Name, ...parameters: Parameters<Scenarios[Name]>) => {
    const child = spawn(
      process.execPath,
      [
        '--dns-result-order=ipv6first',
        fileURLToPath(new URL('./fixtures/connection-child.ts', import.meta.url)),
        name,
        JSON.stringify(parameters[0] ?? {}),
      ],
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

  [false, true].forEach((tls) => {
    it(`keeps the process alive for a pending request, and lets it exit while the connection idles (${tls ? 'TLS' : 'h2c'} to a dual-stack name)`, async () => {
      const result = await runChild('pendingRequest', { tls });
      assert.deepEqual([result.code, result.output], [0, 'ok'], 'the pending request kept the process alive');
      assert.ok(result.seconds < 2, `the idle connection kept the process alive for ${result.seconds.toFixed(1)} s`);
    });
  });

  [undefined, 2].forEach((goawayCode) => {
    it(`delivers complete responses that Mapbox sends together in one write${goawayCode === undefined ? '' : ', even with a GOAWAY carrying an error'}`, async () => {
      const result = await runChild('burst', goawayCode === undefined ? {} : { goawayCode });
      assert.deepEqual([result.code, JSON.parse(result.output)], [0, ['200 whole']]);
    });
  });

  [300_000, 2_800_000].forEach((bodyBytes) => {
    it(`delivers a complete ${bodyBytes / 1_000_000} MB response even when Mapbox closes the connection in the same write`, async () => {
      const result = await runChild('closeInOneWrite', { bodyBytes });
      assert.deepEqual([result.code, JSON.parse(result.output)], [0, [`200 ${bodyBytes} completed`]]);
    });
  });

  it('rescues a whole response that arrived in thousands of tiny frames without overflowing the stack', async () => {
    const result = await runChild('tinyFrames');
    assert.deepEqual([result.code, JSON.parse(result.output || '""')], [0, '200 2800000 completed']);
  });

  const handshakeOutcome = async (name: 'reuseOpening' | 'keepOpened' | 'restartGrace' | 'countReached') => {
    const result = await runChild(name);
    assert.equal(result.code, 0);
    return JSON.parse(result.output) as unknown;
  };

  it('reuses a connection still opening when a new request arrives within its grace period', async () => {
    assert.deepEqual(await handshakeOutcome('reuseOpening'), ['200 ok', 1]);
  });

  it('keeps a connection that finished opening during its grace period', async () => {
    assert.deepEqual(await handshakeOutcome('keepOpened'), ['200 ok', '200 ok', 1]);
  });

  it('restarts the grace period each time a connection still opening goes idle', async () => {
    assert.deepEqual(await handshakeOutcome('restartGrace'), ['200 ok', 1]);
  });

  it('counts only requests that reached Mapbox toward the cancellation limit', async () => {
    assert.deepEqual(
      await handshakeOutcome('countReached'),
      ['200 ok', 1],
      '500 requests cancelled before the connection opened',
    );
  });

  [
    { outcome: 'times out', timeoutMs: 500, signalMs: undefined, status: '504' },
    { outcome: 'is cancelled', timeoutMs: 15_000, signalMs: 200, status: '499' },
  ].forEach(({ outcome, timeoutMs, signalMs, status }) => {
    it(`lets the process exit when a request ${outcome} while a TCP connection to Mapbox is still unanswered`, async (context) => {
      const unanswered = await new Promise<boolean>((resolve) => {
        const probe = net.connect(443, '192.0.2.1').once('error', () => resolve(false));
        setTimeout(() => {
          resolve(probe.connecting);
          probe.destroy();
        }, 300);
      });
      if (!unanswered) return context.skip('this network refuses 192.0.2.1 at once instead of leaving it unanswered');
      const result = await runChild('unanswered', { timeoutMs, signalMs });
      assert.deepEqual([result.code, result.output], [0, status]);
      assert.ok(
        result.seconds < 2,
        `the unanswered connection kept the process alive for ${result.seconds.toFixed(1)} s`,
      );
    });
  });

  ['127.0.0.1', 'localhost'].forEach((host) => {
    it(`lets the process exit when a cancelled request leaves a TLS handshake to ${host} hanging`, async () => {
      const result = await runChild('hangingHandshake', { host });
      assert.deepEqual([result.code, result.output], [0, '499']);
      assert.ok(result.seconds < 2, `the hanging handshake kept the process alive for ${result.seconds.toFixed(1)} s`);
    });
  });
});
