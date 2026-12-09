import type { AddressInfo, Server } from 'node:net';

export const ignore = () => undefined;

export const listenOn = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

export const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

export const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
