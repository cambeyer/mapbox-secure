import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

export type RawServerOptions =
  | {
      mode: 'burst';
      tls: boolean;
      streams: number;
      bodyBytes: number;
      gzip?: boolean;
      extraHeaders?: [string, string][];
      goawayCode?: number;
    }
  | { mode: 'cut'; tls: boolean; bodyBytes: number; cut: 'cancel' | 'fin' }
  | { mode: 'close'; tls: boolean; bodyBytes: number; ending?: 'fin' | 'reset' | 'goaway-error'; frameBytes?: number };

const prefaceBytes = 24;
const maximumFrameBytes = 16_384;
const frameType = { data: 0, headers: 1, reset: 3, settings: 4, ping: 6, goaway: 7, windowUpdate: 8 };
const initialWindowSetting = 4;
const defaultWindowBytes = 65_535;
const flag = { endStream: 1, ack: 1, endHeaders: 4 };
const cancelCode = 8;
const internalErrorCode = 2;
const barrier = Buffer.from('barrier!');

const frame = (type: number, flags: number, stream: number, payload: Buffer = Buffer.alloc(0)) => {
  const head = Buffer.alloc(9);
  head.writeUIntBE(payload.length, 0, 3);
  head.writeUInt8(type, 3);
  head.writeUInt8(flags, 4);
  head.writeUInt32BE(stream, 5);
  return Buffer.concat([head, payload]);
};

const literal = (text: string) => Buffer.concat([Buffer.from([text.length]), Buffer.from(text)]);

const headerBlock = (fields: [string, string][]) =>
  Buffer.concat(fields.flatMap(([name, value]) => [Buffer.from([0]), literal(name), literal(value)]));

const goaway = (lastStream: number, code = 0) => {
  const payload = Buffer.alloc(8);
  payload.writeUInt32BE(lastStream, 0);
  payload.writeUInt32BE(code, 4);
  return frame(frameType.goaway, 0, 0, payload);
};

const reset = (stream: number) => {
  const code = Buffer.alloc(4);
  code.writeUInt32BE(cancelCode);
  return frame(frameType.reset, 0, stream, code);
};

export const startRawHttp2Server = async (options: RawServerOptions) => {
  const gzip = options.mode === 'burst' && options.gzip === true;
  const body = gzip ? zlib.gzipSync(randomBytes(options.bodyBytes)) : Buffer.alloc(options.bodyBytes, 1);
  const pieces = Math.ceil(body.length / maximumFrameBytes);
  const head = (stream: number, end: boolean) =>
    frame(
      frameType.headers,
      flag.endHeaders,
      stream,
      headerBlock([
        [':status', '200'],
        ['content-type', 'application/vnd.mapbox-vector-tile'],
        ...(gzip ? [['content-encoding', 'gzip'] as [string, string]] : []),
        ...(end ? [['content-length', String(body.length)] as [string, string]] : []),
        ...(options.mode === 'burst' ? (options.extraHeaders ?? []) : []),
      ]),
    );
  const response = (stream: number, end: boolean) =>
    Buffer.concat([
      head(stream, end),
      ...Array.from({ length: pieces }, (_unused, index) =>
        frame(
          frameType.data,
          end && index === pieces - 1 ? flag.endStream : 0,
          stream,
          body.subarray(index * maximumFrameBytes, (index + 1) * maximumFrameBytes),
        ),
      ),
    ]);
  const sockets = new Set<net.Socket>();
  const serve = (socket: net.Socket) => {
    const state = {
      buffer: Buffer.alloc(0),
      started: false,
      waiting: [] as number[],
      connectionWindow: defaultWindowBytes,
      initialStreamWindow: defaultWindowBytes,
      outgoing: new Map<number, { window: number; queue: Buffer }>(),
      ending: (): void => undefined,
    };
    const pump = (): void => {
      const ready = [...state.outgoing].find(([, pending]) => pending.window > 0 && state.connectionWindow > 0);
      if (!ready) return;
      const [stream, pending] = ready;
      const allowed = Math.min(pending.queue.length, pending.window, state.connectionWindow);
      const frameBytes = options.mode === 'close' ? (options.frameBytes ?? maximumFrameBytes) : maximumFrameBytes;
      const count = Math.ceil(allowed / frameBytes);
      const last = allowed === pending.queue.length;
      const data = Buffer.concat(
        Array.from({ length: count }, (_unused, index) =>
          frame(
            frameType.data,
            last && index === count - 1 ? flag.endStream : 0,
            stream,
            pending.queue.subarray(index * frameBytes, Math.min((index + 1) * frameBytes, allowed)),
          ),
        ),
      );
      pending.queue = pending.queue.subarray(allowed);
      pending.window -= allowed;
      state.connectionWindow -= allowed;
      if (last) {
        state.outgoing.delete(stream);
        const ending = options.mode === 'close' ? (options.ending ?? 'fin') : 'fin';
        if (ending === 'fin') {
          socket.end(Buffer.concat([data, goaway(stream)]));
          return;
        }
        state.ending = () =>
          ending === 'reset' ? socket.resetAndDestroy() : socket.write(goaway(stream, internalErrorCode));
        socket.write(Buffer.concat([data, frame(frameType.ping, 0, 0, barrier)]));
        return;
      }
      socket.write(data);
      pump();
    };
    const answer = (stream: number) => {
      if (options.mode === 'close') {
        socket.write(head(stream, true));
        state.outgoing.set(stream, { window: state.initialStreamWindow, queue: body });
        pump();
        return;
      }
      if (options.mode === 'cut') {
        socket.write(response(stream, false));
        setTimeout(() => (options.cut === 'fin' ? socket.end() : socket.write(reset(stream))), 100);
        return;
      }
      state.waiting.push(stream);
      if (state.waiting.length !== options.streams) return;
      const answered = state.waiting.splice(0);
      const closing = options.goawayCode === undefined ? [] : [goaway(Math.max(...answered), options.goawayCode)];
      socket.write(Buffer.concat([...answered.map((waiting) => response(waiting, true)), ...closing]));
    };
    const consume = (): void => {
      if (!state.started && state.buffer.length < prefaceBytes) return;
      if (!state.started) {
        state.buffer = state.buffer.subarray(prefaceBytes);
        state.started = true;
      }
      if (state.buffer.length < 9) return;
      const length = state.buffer.readUIntBE(0, 3);
      if (state.buffer.length < 9 + length) return;
      const [type, flags, stream] = [state.buffer[3], state.buffer[4] ?? 0, state.buffer.readUInt32BE(5) & 0x7fffffff];
      const payload = state.buffer.subarray(9, 9 + length);
      state.buffer = state.buffer.subarray(9 + length);
      if (type === frameType.settings && !(flags & flag.ack)) {
        Array.from({ length: Math.floor(payload.length / 6) }, (_unused, index) => index * 6)
          .filter((offset) => payload.readUInt16BE(offset) === initialWindowSetting)
          .forEach((offset) => {
            state.initialStreamWindow = payload.readUInt32BE(offset + 2);
          });
        socket.write(frame(frameType.settings, flag.ack, 0));
      }
      if (type === frameType.windowUpdate) {
        const increment = payload.readUInt32BE(0) & 0x7fffffff;
        const pending = state.outgoing.get(stream);
        if (stream === 0) state.connectionWindow += increment;
        else if (pending) pending.window += increment;
        pump();
      }
      if (type === frameType.ping && !(flags & flag.ack)) socket.write(frame(frameType.ping, flag.ack, 0, payload));
      if (type === frameType.ping && flags & flag.ack && payload.equals(barrier)) state.ending();
      if (type === frameType.headers) answer(stream);
      consume();
    };
    sockets.add(socket);
    socket
      .on('error', () => undefined)
      .on('close', () => sockets.delete(socket))
      .on('data', (data: Buffer) => {
        state.buffer = Buffer.concat([state.buffer, data]);
        consume();
      });
    socket.write(frame(frameType.settings, 0, 0));
  };
  const server = options.tls
    ? tls.createServer(
        {
          key: readFileSync(new URL('./localhost-key.pem', import.meta.url)),
          cert: readFileSync(new URL('./localhost-cert.pem', import.meta.url)),
          ALPNProtocols: ['h2'],
        },
        serve,
      )
    : net.createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      sockets.forEach((socket) => {
        socket.destroy();
      });
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
