import net from 'node:net';
import { parentPort } from 'node:worker_threads';
import { listenOn } from '../net.ts';

export type LateSettingsMessage = { type: 'listening'; port: number } | { type: 'connection' } | { type: 'http1' };

const emptySettings = Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0]);
const report = (message: LateSettingsMessage) => parentPort?.postMessage(message);

const server = net.createServer((socket) => {
  report({ type: 'connection' });
  socket
    .on('error', () => undefined)
    .on('data', (data: Buffer) => {
      if (data.toString('latin1').startsWith('GET ')) report({ type: 'http1' });
    });
  setTimeout(() => socket.write(emptySettings), 150);
});

report({ type: 'listening', port: await listenOn(server) });
