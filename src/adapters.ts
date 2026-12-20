import type { IncomingMessage, ServerResponse } from 'node:http';
import { constants, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2';
import { finished, Readable, type Writable } from 'node:stream';
import { headerList, nodeHeadersToWeb } from './headers.ts';
import { isMapSessionPath, pathOf, stripBasePath } from './paths.ts';
import { type CoreHandler, type CoreRequest, type CoreResponse, internalError, jsonResponse } from './respond.ts';
import { suggestRule } from './rules.ts';
import { endedEarly, ignore, onAbort, optional, optionsOf, trimTrailingSlashes, warnOnce } from './shared.ts';

export interface HandlerExtras {
  /** Exposed to hooks as `request.context`. Defaults to the Node request or web `Request`. */
  context?: unknown;
  /** Exposed as `request.ip`. Defaults to Express `req.ip`, then the socket address (none for `handleRequest`). */
  ip?: string | undefined;
  /** Send bodies uncompressed, for hosts that drop `Content-Encoding`. Default `true` in Next.js `handleRequest`, else `false`. */
  uncompressed?: boolean | undefined;
}

type NodeRequest = IncomingMessage | Http2ServerRequest;
type NodeResponse = ServerResponse | Http2ServerResponse;
type ResponseTarget = Writable & {
  readonly headersSent: boolean;
  readonly stream?: { close(code: number): void };
  getHeader(name: string): unknown;
  writeHead(status: number, headers: Record<string, string>): unknown;
};

export type NodeMiddleware = (request: NodeRequest, response: NodeResponse, next?: (error?: unknown) => void) => void;

export interface MapboxHandler {
  /** Express/Connect middleware and plain `node:http` listener. */
  middleware: NodeMiddleware;
  /** For frameworks exposing raw Node objects (Fastify, Koa, Nest, …). */
  handleNode: (request: NodeRequest, response: NodeResponse, extras?: HandlerExtras) => Promise<void>;
  /** Web-standard handler (Next.js route handlers, Hono, …). */
  handleRequest: (request: Request, extras?: HandlerExtras) => Promise<Response>;
}

type ExpressRequest = NodeRequest & { baseUrl?: unknown; originalUrl?: unknown; ip?: unknown };

interface WorkersResponseInit extends ResponseInit {
  encodeBody: 'manual';
}

const quoted = (path: string) => `"${path || '/'}"`;

const deepestMount = 8;

const isMapboxPath = (path: string) => isMapSessionPath(path) || suggestRule(path) !== undefined;

const mountMismatch = (received: string, basePath: string) => {
  const path = trimTrailingSlashes(received);
  const start = [...path.matchAll(/\//g)]
    .slice(0, deepestMount)
    .map(({ index }) => index)
    .find((index) => isMapboxPath(path.slice(index)));
  if (start === undefined) return null;
  const prefix = path.slice(0, start);
  const segments = path.slice(start + 1).split('/');
  const root = `/${segments.slice(0, segments.findIndex((segment) => /^v\d+$/.test(segment)) + 1).join('/')}`;
  return {
    received: `received "${prefix}${root}/…", but basePath is ${quoted(basePath)}`,
    fix:
      prefix.toLowerCase() === basePath.toLowerCase()
        ? 'match the letter case of basePath'
        : `set basePath: ${quoted(prefix)}`,
  };
};

interface Mount {
  basePath: string;
  mismatch: (path: string) => ReturnType<typeof mountMismatch>;
}

const notMounted = (path: string, { basePath, mismatch }: Mount) => {
  const found = mismatch(path);
  if (found) warnOnce('MAPBOX_SECURE_MOUNT', `answered 404: ${found.received}; ${found.fix}`, 'mount 404');
  return jsonResponse(
    404,
    found
      ? `Not found: ${found.received}; ${found.fix}`
      : `Not found: this mapbox-secure handler serves paths under ${quoted(basePath)}`,
  );
};

const underNextJs = () => Boolean(globalThis.process?.env.NEXT_RUNTIME);

const webResponse = (body: BodyInit | null, status: number, headers: Headers) => {
  const init: WorkersResponseInit = { status, headers, encodeBody: 'manual' };
  return new Response(body, init);
};

const mountPath = (request: ExpressRequest, url: string): string => {
  if (typeof request.baseUrl === 'string') return request.baseUrl;
  const originalUrl = typeof request.originalUrl === 'string' ? originForm(request.originalUrl) : undefined;
  return originalUrl !== undefined && originalUrl !== url && originalUrl.endsWith(url)
    ? originalUrl.slice(0, originalUrl.length - url.length)
    : '';
};

const originForm = (target: string) => {
  const authority = /^https?:\/\/[^/?#]*/i.exec(target)?.[0];
  return authority === undefined ? target : target.slice(authority.length) || '/';
};

const receivedPath = (request: ExpressRequest) =>
  pathOf(originForm(typeof request.originalUrl === 'string' ? request.originalUrl : (request.url ?? '/')));

const nodeTarget = (request: ExpressRequest, basePath: string): string | null => {
  const url = originForm(request.url ?? '/');
  const mountTookWholePath = basePath !== '' && /^\/(?:\?|$)/.test(url) && typeof request.originalUrl === 'string';
  const whole = mountTookWholePath ? stripBasePath(originForm(String(request.originalUrl)), basePath) : null;
  if (whole !== null) return whole;
  const mount = trimTrailingSlashes(mountPath(request, url));
  if (mount.toLowerCase().endsWith(basePath.toLowerCase())) return url;
  const partOfBasePath = mount !== '' && basePath.toLowerCase().startsWith(`${mount.toLowerCase()}/`);
  return stripBasePath(url, partOfBasePath ? basePath.slice(mount.length) : basePath);
};

const mergedVary = (existing: unknown, added: string | undefined) => {
  const names = [existing, added].flatMap(headerList).filter(Boolean);
  return [...new Map(names.map((name) => [name.toLowerCase(), name])).values()].join(', ');
};

const outward = (error: Error) =>
  error.name === 'AbortError'
    ? Object.assign(new Error(error.message), { name: 'AbortError', code: 'ERR_STREAM_PREMATURE_CLOSE' })
    : endedEarly();

const cutOff = (response: ResponseTarget, error: Error) => {
  const cancelled = error.name === 'AbortError';
  if (cancelled && response.stream) response.stream.close(constants.NGHTTP2_CANCEL);
  else response.destroy(cancelled ? undefined : outward(error));
};

const deliver = (body: Readable, response: ResponseTarget) => {
  finished(body, (error) => {
    if (error) cutOff(response, error);
  });
  response.once('close', () => body.destroy());
  body.pipe(response);
};

const send = (request: NodeRequest, response: ResponseTarget, result: CoreResponse, aborted: boolean) => {
  if (aborted || response.destroyed || response.headersSent) {
    if (result.body instanceof Readable) result.body.destroy();
    if (aborted && !response.headersSent) response.destroy();
    return;
  }
  const headers = Object.fromEntries(result.headers);
  const vary = mergedVary(response.getHeader('vary'), headers.vary);
  response.writeHead(result.status, vary ? { ...headers, vary } : headers);
  if (result.body instanceof Readable) deliver(result.body, response);
  else response.end(request.method === 'HEAD' ? undefined : result.body);
};

const extrasOf = (given: HandlerExtras | null | undefined, caller: string, onInvalid: () => void) => {
  try {
    const extras = optionsOf(given, { context: true, ip: true, uncompressed: true }, caller);
    optional(extras.uncompressed, 'boolean', `${caller} \`uncompressed\``);
    optional(extras.ip, 'string', `${caller} \`ip\``);
    return extras;
  } catch (error) {
    onInvalid();
    throw error;
  }
};

const answer = (
  core: CoreHandler,
  mount: Mount,
  target: string | null,
  extras: HandlerExtras,
  request: NodeRequest | Request,
  details: Omit<CoreRequest, 'target' | 'context' | 'uncompressed'>,
  path: () => string,
) =>
  target === null
    ? notMounted(path(), mount)
    : core({
        ...details,
        target,
        context: extras.context === undefined ? request : extras.context,
        uncompressed: extras.uncompressed === true,
      });

const handleNode = async (
  core: CoreHandler,
  mount: Mount,
  request: ExpressRequest,
  response: ResponseTarget,
  given: HandlerExtras | null | undefined,
  next?: (error?: unknown) => void,
): Promise<void> => {
  const extras = extrasOf(given, 'handleNode()', () => send(request, response, internalError(), false));
  try {
    const target = nodeTarget(request, mount.basePath);
    if (target === null && next) return next();
    if (response.headersSent) return;
    const abort = new AbortController();
    const answered = { byUs: false };
    response.once('close', () => {
      if (!answered.byUs || !response.writableEnded) abort.abort();
    });
    if (response.destroyed || request.socket?.destroyed) abort.abort();
    const result = await answer(
      core,
      mount,
      target,
      extras,
      request,
      {
        method: request.method ?? 'GET',
        headers: nodeHeadersToWeb(request.headers),
        ip: extras.ip ?? (typeof request.ip === 'string' ? request.ip : request.socket?.remoteAddress),
        signal: abort.signal,
        queuedForBrowser: () => response.writableLength,
        answeredElsewhere: () => response.headersSent,
      },
      () => receivedPath(request),
    );
    answered.byUs = !abort.signal.aborted && !response.headersSent;
    send(request, response, result, abort.signal.aborted);
  } catch {
    send(request, response, internalError(), false);
  }
};

const toWebStream = (body: Readable, abort: AbortController): ReadableStream<Uint8Array> => {
  const chunks: AsyncIterator<Buffer, undefined> = body[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        const next = await chunks
          .next()
          .catch((error: Error) => Promise.reject(abort.signal.aborted ? abort.signal.reason : outward(error)));
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: async (reason) => {
        abort.abort(reason);
        await chunks.return?.();
      },
    },
    { highWaterMark: 0 },
  );
};

const handleRequest = async (
  core: CoreHandler,
  mount: Mount,
  request: Request,
  given: HandlerExtras | null | undefined,
): Promise<Response> => {
  const extras = extrasOf(given, 'handleRequest()', ignore);
  const { uncompressed = underNextJs() } = extras;
  const url = new URL(request.url);
  const target = stripBasePath(`${url.pathname}${url.search}`, mount.basePath);
  const abort = new AbortController();
  const release = onAbort(request.signal, () => abort.abort(request.signal.reason));
  const { status, headers, body } = await answer(
    core,
    mount,
    target,
    { ...extras, uncompressed },
    request,
    { method: request.method, headers: request.headers, ip: extras.ip, signal: abort.signal },
    () => url.pathname,
  );
  if (body instanceof Readable) {
    finished(body, release);
    return webResponse(toWebStream(body, abort), status, headers);
  }
  release();
  return webResponse(body === null || request.method === 'HEAD' ? null : new Uint8Array(body), status, headers);
};

export const createHandlers = (core: CoreHandler, basePath: string, diagnoses = true): MapboxHandler => {
  const mount: Mount = { basePath, mismatch: (path) => (diagnoses ? mountMismatch(path, basePath) : null) };
  const passOn = (request: NodeRequest, next: (error?: unknown) => void) => {
    const mismatch = mount.mismatch(receivedPath(request));
    if (mismatch) {
      warnOnce(
        'MAPBOX_SECURE_MOUNT',
        `passed a request on to next(): ${mismatch.received}; if it was meant for Mapbox, ${mismatch.fix}`,
      );
    }
    next();
  };
  return {
    middleware: (request, response, next) => {
      handleNode(core, mount, request, response, {}, next && (() => passOn(request, next))).catch(() =>
        response.destroy(),
      );
    },
    handleNode: (request, response, extras) => handleNode(core, mount, request, response, extras),
    handleRequest: (request, extras) => handleRequest(core, mount, request, extras),
  };
};
