import net from 'node:net';
import { parentPort } from 'node:worker_threads';

const server = net.createServer((socket) => {
  socket.on('error', () => undefined);
  parentPort?.postMessage({ type: 'connection' });
});

server.listen(0, '127.0.0.1', () =>
  parentPort?.postMessage({ type: 'listening', port: (server.address() as net.AddressInfo).port }),
);
