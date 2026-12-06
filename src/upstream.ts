import http, { type Agent, type IncomingHttpHeaders } from 'node:http';
import http2, { type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';
import https from 'node:https';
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
  active: number;
  resets: number;
  established: boolean;
  checking: boolean;
  answeredAt: number;
}

class ConnectionFailure extends Error {}

const sessionIdleMs = 60_000;
const http1OnlyPinMs = 300_000;
const streamWindowBytes = 1024 * 1024;
const connectionWindowBytes = 32 * 1024 * 1024;
const assumedStreamLimit = 100;
const maximumStreamsPerSession = 128;
const sessionMemoryMegabytes = (2 * streamWindowBytes * maximumStreamsPerSession) / (1024 * 1024);
const idleSocketsPerOrigin = 1024;
const resetsPerSession = 500;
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
        .end();
    });
};

const afterPendingInput = (delayMs: number, callback: () => void) =>
  setTimeout(() => setImmediate(callback), delayMs).unref();

export const createHttp2Transport = ({
  healthCheckMs,
  connectTimeoutMs,
}: {
  healthCheckMs: number;
  connectTimeoutMs: number;
}): Transport => {
  const pools = new Map<string, PooledSession[]>();
  const fallback = createHttp1Transport();
  const http1Until = new Map<string, number>();

  const pinned = (origin: string) => (http1Until.get(origin) ?? 0) > Date.now();

  const pinHttp1 = (origin: string, durationMs: number) => {
    const healthy = (pools.get(origin) ?? []).some(
      ({ session, established }) => established && !session.closed && !session.destroyed,
    );
    if (!healthy) http1Until.set(origin, Date.now() + durationMs);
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
      checking: false,
      answeredAt: Number.NEGATIVE_INFINITY,
    };
    const connectDeadline = afterPendingInput(connectTimeoutMs, () => {
      if (entry.session.connecting) {
        entry.session.destroy(new Error('Could not connect to Mapbox'));
      }
    });
    entry.session
      .once('connect', () => {
        clearTimeout(connectDeadline);
        if (entry.session.destroyed) return;
        entry.session.setLocalWindowSize(connectionWindowBytes);
        afterPendingInput(healthCheckMs, () => giveUpUnlessEstablished(origin, entry));
      })
      .on('remoteSettings', (settings) => {
        const first = !entry.established;
        entry.established = true;
        if (settings.maxConcurrentStreams !== 0) return;
        if (!first) return void entry.session.close();
        entry.session.destroy(new Error('Mapbox allows no HTTP/2 streams'));
        pinHttp1(origin, stalledHandshakePinMs);
      })
      .on('error', (error: NodeJS.ErrnoException) => {
        if (!entry.established && http1OnlyErrorCodes.includes(error.code ?? '')) pinHttp1(origin, http1OnlyPinMs);
      })
      .once('close', () => clearTimeout(connectDeadline));
    entry.session.setTimeout(sessionIdleMs, () => entry.session.close());
    entry.session.unref();
    return entry;
  };

  const acquire = (origin: string): PooledSession => {
    const pool = (pools.get(origin) ?? []).filter(({ session }) => !session.closed && !session.destroyed);
    const available = pool
      .filter(
        (entry) =>
          entry.active <
          Math.min(entry.session.remoteSettings?.maxConcurrentStreams ?? assumedStreamLimit, maximumStreamsPerSession),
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
    if (entry.resets === resetsPerSession) entry.session.close();
  };

  const untilStale = (entry: PooledSession) => entry.answeredAt + healthCheckMs - performance.now();

  const checkHealth = (entry: PooledSession) => {
    if (entry.checking || !entry.established || entry.session.closed || entry.session.destroyed) return;
    if (untilStale(entry) > 0) return;
    entry.checking = true;
    const bytesRead = () => entry.session.socket?.bytesRead ?? 0;
    const check: { answered: boolean; bytesReadWhenArmed: number; deadline?: NodeJS.Timeout } = {
      answered: false,
      bytesReadWhenArmed: bytesRead(),
    };
    const settle = () => {
      check.answered = true;
      clearTimeout(check.deadline);
      entry.checking = false;
    };
    const arm = (): void => {
      check.deadline = afterPendingInput(healthCheckMs, () => {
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

  const viaHttp2: Transport = (url, { method, headers, signal }) =>
    new Promise((resolve, reject) => {
      const entry = acquire(url.origin);
      const failure = (message: string, cause?: unknown) =>
        entry.established ? new Error(message, { cause }) : new ConnectionFailure(message, { cause });
      const state: { responded: boolean; probe?: NodeJS.Timeout } = { responded: false };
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
        resolve({
          status: Number(responseHeaders[':status'] ?? 502),
          headers: responseHeaders,
          body: stream,
          complete: () => !stream.rstCode,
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
        stream
          .on('error', () => undefined)
          .once('response', (responseHeaders) => onResponse(stream, responseHeaders))
          .once('error', (error) => reject(failure(error.message, error)))
          .once('close', () => {
            clearTimeout(state.probe);
            entry.active -= 1;
            if (stream.rstCode === http2.constants.NGHTTP2_CANCEL) countReset(entry);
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

  const attempt = (url: URL, request: UpstreamRequest, retried: boolean): Promise<UpstreamResponse> =>
    viaHttp2(url, request).catch((error: unknown) => {
      if (request.signal.aborted) throw error;
      if (error instanceof ConnectionFailure) return fallback(url, request);
      return retried || pinned(url.origin) ? fallback(url, request) : attempt(url, request, true);
    });

  return (url, request) => (pinned(url.origin) ? fallback(url, request) : attempt(url, request, false));
};
