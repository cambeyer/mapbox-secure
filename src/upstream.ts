import http, { type Agent, type IncomingHttpHeaders } from 'node:http';
import http2, { type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';
import https from 'node:https';
import type { Socket } from 'node:net';
import type { Readable } from 'node:stream';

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
  answeredAt: number;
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
const resetsPerSession = 500;
const refusedRetries = 3;
const stalledHandshakePinMs = 60_000;
const http1OnlyErrorCodes = ['ERR_HTTP2_ERROR', 'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL'];

export const createHttp1Transport = (agent?: Agent): Transport => {
  const options = { keepAlive: true, maxFreeSockets: idleSocketsPerOrigin, timeout: sessionIdleMs };
  const agents = agent
    ? { http: agent, https: agent }
    : { http: new http.Agent(options), https: new https.Agent(options) };
  return (url, { method, headers, signal }) =>
    new Promise((resolve, reject) => {
      const secure = url.protocol === 'https:';
      (secure ? https : http)
        .request(url, { method, headers, signal, agent: secure ? agents.https : agents.http }, (response) =>
          resolve({
            status: response.statusCode ?? 502,
            headers: response.headers,
            body: response.on('error', () => undefined),
            complete: () => response.complete,
            cancel: () => response.destroy(),
          }),
        )
        .on('error', (error) => reject(error instanceof AggregateError ? (error.errors[0] ?? error) : error))
        .on('close', () => reject(new Error('Mapbox closed the connection without responding')))
        .end();
    });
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

  const usable = ({ session, retired }: PooledSession) => !retired && !session.closed && !session.destroyed;

  const pinned = (origin: string) => (http1Until.get(origin) ?? 0) > Date.now();

  const pinHttp1 = (origin: string, durationMs: number) => {
    const healthy = (pools.get(origin) ?? []).some((entry) => entry.established && usable(entry));
    if (!healthy) http1Until.set(origin, Date.now() + durationMs);
  };

  const shutDown = (entry: PooledSession) => {
    const lingering = entry.session.closed || entry.session.connecting;
    entry.session.destroy();
    if (lingering) entry.socket?.destroy();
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
      .on('goaway', () => retire(entry))
      .on('error', (error: NodeJS.ErrnoException) => {
        if (!entry.established && http1OnlyErrorCodes.includes(error.code ?? '')) pinHttp1(origin, http1OnlyPinMs);
      })
      .once('close', cancelConnectDeadline);
    entry.session.setTimeout(sessionIdleMs, () => retire(entry));
    entry.socket = entry.session.socket.on('connectionAttempt', () => entry.session.unref());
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
    const pool = (pools.get(origin) ?? []).filter(usable);
    const available = pool
      .filter((entry) => entry !== avoid && entry.active < capacity(origin, entry))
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
        entry.session.destroy(new Error('Mapbox stopped answering on this HTTP/2 connection'));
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
      const state: { responded: boolean; probe?: NodeJS.Timeout; stream?: ClientHttp2Stream } = { responded: false };
      const failure = (message: string, cause?: unknown) =>
        entry.established
          ? new StreamFailure(message, state.stream?.rstCode === http2.constants.NGHTTP2_REFUSED_STREAM, { cause })
          : new Error(message, { cause });
      const scheduleProbe = (delayMs: number): void => {
        state.probe = setTimeout(() => {
          const wait = untilStale(entry);
          if (wait > 0) return scheduleProbe(wait);
          checkHealth(entry);
          scheduleProbe(healthCheckMs);
        }, delayMs).unref();
      };
      scheduleProbe(healthCheckMs);
      const onResponse = (stream: ClientHttp2Stream, responseHeaders: http2.IncomingHttpHeaders) => {
        state.responded = true;
        clearTimeout(state.probe);
        const ending = { whole: false };
        stream.once('end', () => {
          ending.whole = !stream.destroyed;
        });
        resolve({
          status: Number(responseHeaders[':status'] ?? 502),
          headers: responseHeaders,
          body: stream,
          complete: () => ending.whole && !stream.rstCode,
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
        stream
          .on('error', () => undefined)
          .once('response', (responseHeaders) => onResponse(stream, responseHeaders))
          .once('error', (error) => reject(failure(error.message, error)))
          .once('close', () => {
            clearTimeout(state.probe);
            entry.active -= 1;
            if (stream.rstCode === http2.constants.NGHTTP2_CANCEL && stream.id !== undefined) countReset(entry);
            closeIfIdle(entry);
            if (state.responded) return;
            checkHealth(entry);
            reject(failure(`HTTP/2 stream closed before a response (code ${stream.rstCode})`));
          });
      } catch (error) {
        clearTimeout(state.probe);
        entry.active -= 1;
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
      if (!(error instanceof StreamFailure)) return fallback(url, request);
      if (error.refused && refusals < refusedRetries) return attempt(url, request, retried, refusals + 1, tried.entry);
      return retried || pinned(url.origin)
        ? fallback(url, request)
        : attempt(url, request, true, refusals, tried.entry);
    });
  };

  return (url, request) => (pinned(url.origin) ? fallback(url, request) : attempt(url, request, false, 0));
};
