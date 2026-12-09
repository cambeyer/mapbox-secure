import net from 'node:net';
import { parentPort } from 'node:worker_threads';
import { listenOn } from '../net.ts';

const server = net.createServer((socket) => {
  socket.on('error', () => undefined);
  parentPort?.postMessage({ type: 'connection' });
});

parentPort?.postMessage({ type: 'listening', port: await listenOn(server) });
