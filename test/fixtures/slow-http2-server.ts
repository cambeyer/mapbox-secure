import { readFileSync } from 'node:fs';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { parentPort, workerData } from 'node:worker_threads';

export type SlowServerMessage = { type: 'listening'; port: number } | { type: 'stream' };

const { delayMs, tls = false } = workerData as { delayMs: number; tls?: boolean };
const report = (message: SlowServerMessage) => parentPort?.postMessage(message);
const credentials = () => ({
  key: readFileSync(new URL('./localhost-key.pem', import.meta.url)),
  cert: readFileSync(new URL('./localhost-cert.pem', import.meta.url)),
});

const server = (tls ? http2.createSecureServer(credentials()) : http2.createServer()).on(
  'stream',
  (stream: http2.ServerHttp2Stream) => {
    report({ type: 'stream' });
    stream.on('error', () => undefined);
    setTimeout(() => {
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
      stream.end('ok');
    }, delayMs);
  },
);

server.listen(0, '127.0.0.1', () => report({ type: 'listening', port: (server.address() as AddressInfo).port }));
