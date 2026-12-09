import http, { type Agent, type IncomingHttpHeaders } from 'node:http';
import http2, { type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';
import https from 'node:https';
import type { Socket } from 'node:net';
import { finished, PassThrough, type Readable } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { endedEarly } from './shared.ts';

interface UpstreamRequest {
  method: string;
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface UpstreamResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Readable;
  complete: () => boolean;
  cancel: () => void;
}

type Transport = (url: URL, request: UpstreamRequest) => Promise<UpstreamResponse>;

interface PooledSession {
  session: ClientHttp2Session;
  socket?: Socket;
  active: number;
  resets: number;
  established: boolean;
  retired: boolean;
  checking: boolean;
  socketClosed: boolean;
  answeredAt: number;
  streams: Map<ClientHttp2Stream, () => void>;
  cancelGrace?: () => void;
}

class StreamFailure extends Error {
  readonly refused: boolean;
  constructor(message: string, refused: boolean, options?: ErrorOptions) {
    super(message, options);
    this.refused = refused;
  }
}

const sessionIdleMs = 60_000;
const http1OnlyPinMs = 300_000;
const streamWindowBytes = 1024 * 1024;
const connectionWindowBytes = 32 * 1024 * 1024;
const assumedStreamLimit = 100;
const maximumStreamsPerSession = 128;
const sessionMemoryMegabytes = (2 * streamWindowBytes * maximumStreamsPerSession) / (1024 * 1024);
const idleSocketsPerOrigin = 1024;
const resetsPerSession = 200;
const refusedRetries = 3;
const stalledHandshakePinMs = 60_000;
const http1OnlyErrorCodes = ['ERR_HTTP2_ERROR', 'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL'];
const staleSocketErrorCodes = ['ECONNRESET', 'EPIPE'];
const unreachableErrorCode = /^(?:ENOTFOUND|EAI_|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)/;
const bodyBufferBytes = streamWindowBytes;

const errorChain = (error: unknown, depth = 0): NodeJS.ErrnoException[] =>
  error instanceof Error && depth <= 4
    ? [
        error,
        ...errorChain(error.cause, depth + 1),
        ...(error instanceof AggregateError ? error.errors.flatMap((inner) => errorChain(inner, depth + 1)) : []),
      ]
    : [];

const everyValue = (rawHeaders: readonly string[] | undefined, name: string) =>
  (rawHeaders ?? []).flatMap((field, index) =>
    index % 2 === 0 && field.toLowerCase() === name ? [rawHeaders?.[index + 1] ?? ''] : [],
  );

const unreachableCause = (error: unknown) =>
  errorChain(error).find(
    (candidate) =>
      !(candidate instanceof AggregateError) &&
      typeof candidate.code === 'string' &&
      unreachableErrorCode.test(candidate.code),
  );

const plainSocketMessage =
  '`agent` gave an https request a connection without TLS, so it was not sent; use an https.Agent or a tunnelling agent such as HttpsProxyAgent';

export const createHttp1Transport = (agent?: Agent): Transport => {
  const options = { keepAlive: true, maxFreeSockets: idleSocketsPerOrigin, timeout: sessionIdleMs };
  const agents = agent
    ? { http: agent, https: agent }
    : { http: new http.Agent(options), https: new https.Agent(options) };
  const send = (url: URL, { method, headers, signal }: UpstreamRequest): Promise<UpstreamResponse> =>
    new Promise((resolve, reject) => {
      const secure = url.protocol === 'https:';
      const progress: { responded: boolean; failed: boolean; response?: http.IncomingMessage } = {
        responded: false,
        failed: false,
      };
      const outgoing = (secure ? https : http).request(
        url,
        { method, headers, signal, agent: secure ? agents.https : agents.http },
        (response) => {
          progress.responded = true;
          progress.response = response;
          resolve({
            status: response.statusCode ?? 502,
            headers: response.headers,
            body: response.on('error', () => undefined),
            complete: () => response.complete && !progress.failed,
            cancel: () => response.destroy(),
          });
        },
      );
      const abandon = () => {
        outgoing.destroy();
        reject(signal.reason);
      };
      signal.addEventListener('abort', abandon, { once: true });
      outgoing
        .once('socket', (socket) => {
          if (secure && !(socket instanceof TLSSocket)) outgoing.destroy(new Error(plainSocketMessage));
        })
        .once('close', () => signal.removeEventListener('abort', abandon))
        .on('error', (error: NodeJS.ErrnoException) => {
          if (progress.response) {
            if (progress.response.complete) return;
            progress.failed = true;
            progress.response.destroy(error);
            return;
          }
          const stale =
            outgoing.reusedSocket && !progress.responded && staleSocketErrorCodes.includes(error.code ?? '');
          if (stale && !signal.aborted) return resolve(send(url, { method, headers, signal }));
          reject(error instanceof AggregateError ? (error.errors[0] ?? error) : error);
        })
        .on('close', () => reject(new Error('Mapbox closed the connection without responding')))
        .end();
    });
  return send;
};

export const afterPendingInput = (delayMs: number, callback: () => void, { keepAlive = false } = {}) => {
  const pending: { immediate?: NodeJS.Immediate } = {};
  const timer = setTimeout(() => {
    pending.immediate = setImmediate(callback);
  }, delayMs);
  if (!keepAlive) timer.unref();
  return () => {
    clearTimeout(timer);
    clearImmediate(pending.immediate);
  };
};

export const createHttp2Transport = ({
  healthCheckMs,
  connectTimeoutMs,
}: {
  healthCheckMs: number;
  connectTimeoutMs: number;
}): Transport => {
  const connectingGraceMs = Math.min(healthCheckMs, 1_000);
  const pools = new Map<string, PooledSession[]>();
  const streamLimits = new Map<string, number>();
  const fallback = createHttp1Transport();
  const http1Until = new Map<string, number>();

  const alive = ({ session, retired }: PooledSession) => !retired && !session.closed && !session.destroyed;

  const pinned = (origin: string) => (http1Until.get(origin) ?? 0) > Date.now();

  const pinHttp1 = (origin: string, durationMs: number) => {
    const healthy = (pools.get(origin) ?? []).some((entry) => entry.established && alive(entry));
    if (!healthy) http1Until.set(origin, Date.now() + durationMs);
  };

  const shutDown = (entry: PooledSession) => {
    entry.session.destroy();
    const { socket } = entry;
    if (socket === undefined || socket.destroyed) return;
    if (!entry.established || socket.writableFinished) return void socket.destroy();
    socket.unref();
    socket.once('finish', () => socket.destroy());
  };

  const closeIfIdle = (entry: PooledSession) => {
    if (entry.active > 0) return;
    if (entry.retired) return shutDown(entry);
    if (!entry.session.connecting) return;
    entry.cancelGrace?.();
    entry.cancelGrace = afterPendingInput(connectingGraceMs, () => {
      if (entry.active === 0 && entry.session.connecting) shutDown(entry);
    });
  };

  const retire = (entry: PooledSession) => {
    entry.retired = true;
    closeIfIdle(entry);
  };

  const rescue = (entry: PooledSession) => {
    entry.streams.forEach((save) => {
      save();
    });
  };

  const abandonSilent = (entry: PooledSession) => {
    const failure = new Error('Mapbox stopped answering on this HTTP/2 connection');
    entry.retired = true;
    [...entry.streams.keys()]
      .filter((stream) => !stream.closed)
      .forEach((stream) => {
        stream.destroy(failure);
      });
    closeIfIdle(entry);
  };

  const giveUpUnlessEstablished = (origin: string, entry: PooledSession) => {
    if (entry.established || entry.session.destroyed) return;
    pinHttp1(origin, stalledHandshakePinMs);
    entry.session.destroy(new Error('Mapbox did not complete the HTTP/2 handshake'));
  };

  const open = (origin: string): PooledSession => {
    const entry: PooledSession = {
      session: http2.connect(origin, {
        maxSessionMemory: sessionMemoryMegabytes,
        settings: { enablePush: false, initialWindowSize: streamWindowBytes },
      }),
      active: 0,
      resets: 0,
      established: false,
      retired: false,
      checking: false,
      answeredAt: Number.NEGATIVE_INFINITY,
      socketClosed: false,
      streams: new Map(),
    };
    const cancelConnectDeadline = afterPendingInput(connectTimeoutMs, () => {
      if (entry.session.connecting) entry.session.destroy(new Error('Could not connect to Mapbox'));
    });
    entry.session
      .once('connect', () => {
        cancelConnectDeadline();
        if (entry.session.destroyed) return;
        entry.session.setLocalWindowSize(connectionWindowBytes);
        afterPendingInput(healthCheckMs, () => giveUpUnlessEstablished(origin, entry));
      })
      .on('remoteSettings', (settings) => {
        const first = !entry.established;
        entry.established = true;
        if (settings.maxConcurrentStreams) {
          streamLimits.set(origin, settings.maxConcurrentStreams);
        }
        if (settings.maxConcurrentStreams !== 0) return;
        if (!first) return retire(entry);
        entry.session.destroy(new Error('Mapbox allows no HTTP/2 streams'));
        pinHttp1(origin, stalledHandshakePinMs);
      })
      .on('goaway', () => {
        rescue(entry);
        retire(entry);
      })
      .on('error', (error: NodeJS.ErrnoException) => {
        if (!entry.established && http1OnlyErrorCodes.includes(error.code ?? '')) pinHttp1(origin, http1OnlyPinMs);
      })
      .once('close', cancelConnectDeadline);
    entry.session.setTimeout(sessionIdleMs, () => retire(entry));
    entry.socket = entry.session.socket
      .on('connectionAttempt', () => entry.session.unref())
      .prependListener('error', () => rescue(entry))
      .prependListener('close', () => {
        entry.socketClosed = true;
        rescue(entry);
      });
    return entry;
  };

  const capacity = (origin: string, entry: PooledSession) =>
    Math.min(
      (entry.established ? entry.session.remoteSettings?.maxConcurrentStreams : undefined) ??
        streamLimits.get(origin) ??
        assumedStreamLimit,
      maximumStreamsPerSession,
    );

  const acquire = (origin: string, avoid: PooledSession | undefined): PooledSession => {
    const pool = (pools.get(origin) ?? []).filter(alive);
    const available = pool
      .filter(
        (entry) =>
          entry !== avoid && entry.resets + entry.active < resetsPerSession && entry.active < capacity(origin, entry),
      )
      .reduce<PooledSession | undefined>(
        (best, entry) => (best && best.active <= entry.active ? best : entry),
        undefined,
      );
    const entry = available ?? open(origin);
    pools.set(origin, available ? pool : [...pool, entry]);
    entry.active += 1;
    return entry;
  };

  const countReset = (entry: PooledSession) => {
    entry.resets += 1;
    if (entry.resets === resetsPerSession) retire(entry);
  };

  const untilStale = (entry: PooledSession) => entry.answeredAt + healthCheckMs - performance.now();

  const checkHealth = (entry: PooledSession) => {
    if (entry.checking || !entry.established || entry.session.closed || entry.session.destroyed) return;
    if (untilStale(entry) > 0) return;
    entry.checking = true;
    const bytesRead = () => entry.session.socket?.bytesRead ?? 0;
    const check: { answered: boolean; bytesReadWhenArmed: number; cancel?: () => void } = {
      answered: false,
      bytesReadWhenArmed: bytesRead(),
    };
    const settle = () => {
      check.answered = true;
      check.cancel?.();
      entry.checking = false;
    };
    const arm = (): void => {
      check.cancel = afterPendingInput(healthCheckMs, () => {
        if (check.answered) return;
        if (bytesRead() > check.bytesReadWhenArmed) {
          check.bytesReadWhenArmed = bytesRead();
          return arm();
        }
        abandonSilent(entry);
      });
    };
    setImmediate(() => {
      if (!check.answered) arm();
    });
    entry.session.ping((error) => {
      settle();
      if (!error) entry.answeredAt = performance.now();
    });
  };

  const viaHttp2 = (entry: PooledSession, url: URL, { method, headers, signal }: UpstreamRequest) =>
    new Promise<UpstreamResponse>((resolve, reject) => {
      const state: {
        responded: boolean;
        probe?: NodeJS.Timeout;
        stream?: ClientHttp2Stream;
        quietIsExpected: () => boolean;
      } = { responded: false, quietIsExpected: () => false };
      const failure = (message: string, cause?: unknown) =>
        entry.established
          ? new StreamFailure(message, state.stream?.rstCode === http2.constants.NGHTTP2_REFUSED_STREAM, { cause })
          : new Error(message, { cause });
      const scheduleProbe = (delayMs: number): void => {
        state.probe = setTimeout(() => {
          const wait = untilStale(entry);
          if (wait > 0) return scheduleProbe(wait);
          if (!state.quietIsExpected()) checkHealth(entry);
          scheduleProbe(healthCheckMs);
        }, delayMs).unref();
      };
      scheduleProbe(healthCheckMs);
      const leave = () => {
        clearTimeout(state.probe);
        entry.active -= 1;
      };
      const ending = { whole: false, arrived: false, save: (): void => undefined };
      const onResponse = (
        stream: ClientHttp2Stream,
        receivedHeaders: http2.IncomingHttpHeaders,
        rawHeaders: readonly string[] | undefined,
      ) => {
        state.responded = true;
        const rescued = { done: false };
        const whole = () => rescued.done || (ending.whole && !stream.rstCode);
        const encodings = everyValue(rawHeaders, 'content-encoding');
        const responseHeaders =
          encodings.length > 1 ? { ...receivedHeaders, 'content-encoding': encodings.join(', ') } : receivedHeaders;
        const body = new PassThrough({ highWaterMark: bodyBufferBytes }).on('error', () => undefined);
        const arrival = { last: performance.now() };
        stream.on('data', () => {
          arrival.last = performance.now();
        });
        state.quietIsExpected = () =>
          stream.closed || body.writableNeedDrain || performance.now() - arrival.last < healthCheckMs;
        ending.save = () => {
          if (rescued.done) return;
          if (stream.readableLength > 0) stream.read(stream.readableLength);
          rescued.done = true;
          if (!body.writableEnded) body.end();
        };
        stream.pipe(body);
        if (ending.arrived) ending.save();
        finished(stream, (error) => {
          if (rescued.done || (!error && !stream.rstCode)) return;
          const cause =
            error ??
            new Error(
              entry.socketClosed
                ? 'Mapbox closed the connection mid-response'
                : `HTTP/2 stream reset with code ${stream.rstCode}`,
            );
          body.destroy(endedEarly({ cause }));
        });
        resolve({
          status: Number(responseHeaders[':status'] ?? 502),
          headers: responseHeaders,
          body,
          complete: whole,
          cancel: () => {
            stream.close(http2.constants.NGHTTP2_CANCEL);
            stream.destroy();
          },
        });
      };
      try {
        const stream = entry.session.request(
          { ':method': method, ':path': `${url.pathname}${url.search}`, ...headers },
          { signal, endStream: true },
        );
        state.stream = stream;
        entry.streams.set(stream, () => {
          ending.arrived ||= stream.closed && !stream.destroyed && stream.rstCode === http2.constants.NGHTTP2_NO_ERROR;
          if (ending.arrived) ending.save();
        });
        stream
          .once('end', () => {
            ending.whole = !stream.destroyed;
          })
          .on('error', () => undefined)
          .once('response', (responseHeaders, _flags, rawHeaders?: string[]) =>
            onResponse(stream, responseHeaders, rawHeaders),
          )
          .once('error', (error) => reject(failure(error.message, error)))
          .once('close', () => {
            leave();
            entry.streams.delete(stream);
            if (stream.rstCode === http2.constants.NGHTTP2_CANCEL && stream.id !== undefined) countReset(entry);
            closeIfIdle(entry);
            if (state.responded) return;
            checkHealth(entry);
            reject(failure(`HTTP/2 stream closed before a response (code ${stream.rstCode})`));
          });
      } catch (error) {
        leave();
        closeIfIdle(entry);
        reject(failure(error instanceof Error ? error.message : String(error), error));
      }
    });

  const attempt = (
    url: URL,
    request: UpstreamRequest,
    retried: boolean,
    refusals: number,
    avoid?: PooledSession,
  ): Promise<UpstreamResponse> => {
    const tried: { entry?: PooledSession } = {};
    return new Promise<UpstreamResponse>((resolve) => {
      tried.entry = acquire(url.origin, avoid);
      resolve(viaHttp2(tried.entry, url, request));
    }).catch((error: unknown) => {
      if (request.signal.aborted) throw error;
      const cause = unreachableCause(error);
      if (cause) throw cause;
      if (!(error instanceof StreamFailure)) return fallback(url, request);
      if (error.refused && refusals < refusedRetries) return attempt(url, request, retried, refusals + 1, tried.entry);
      return retried || pinned(url.origin)
        ? fallback(url, request)
        : attempt(url, request, true, refusals, tried.entry);
    });
  };

  return (url, request) => (pinned(url.origin) ? fallback(url, request) : attempt(url, request, false, 0));
};
