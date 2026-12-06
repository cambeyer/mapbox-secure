import net from 'node:net';
import { parentPort } from 'node:worker_threads';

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

server.listen(0, '127.0.0.1', () => report({ type: 'listening', port: (server.address() as net.AddressInfo).port }));
