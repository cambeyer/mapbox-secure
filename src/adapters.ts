import type { IncomingMessage, ServerResponse } from 'node:http';
import { constants, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2';
import { finished, Readable, type Writable } from 'node:stream';
import { type CoreHandler, type CoreResponse, jsonResponse } from './handler.ts';
import { nodeHeadersToWeb } from './headers.ts';
import { stripBasePath } from './paths.ts';
import { invalid, optionsOf, trimTrailingSlashes } from './shared.ts';

export interface HandlerExtras {
  /** Exposed to hooks as `request.context`. Defaults to the Node request or web `Request`. */
  context?: unknown;
  /** Exposed as `request.ip`. Defaults to Express `req.ip`, then the socket address (none for `handleRequest`). */
  ip?: string | undefined;
  /** Send bodies uncompressed, for hosts that drop `Content-Encoding` (Next.js route handlers). Default `false`. */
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

const notMounted = (basePath: string) =>
  jsonResponse(404, `Not found: this mapbox-secure handler serves paths under "${basePath || '/'}"`);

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

const nodeTarget = (request: ExpressRequest, basePath: string): string | null => {
  const url = originForm(request.url ?? '/');
  const mountTookWholePath = basePath !== '' && /^\/(?:\?|$)/.test(url) && typeof request.originalUrl === 'string';
  const whole = mountTookWholePath ? stripBasePath(originForm(String(request.originalUrl)), basePath) : null;
  if (whole !== null) return whole;
  const mount = trimTrailingSlashes(mountPath(request, url));
  if (mount.toLowerCase().endsWith(basePath.toLowerCase())) return url;
  const partOfBasePath = mount !== '' && basePath.toLowerCase().startsWith(`${mount.toLowerCase()}/`);
  return partOfBasePath ? stripBasePath(`${mount}${url}`, basePath) : stripBasePath(url, basePath);
};

const mergedVary = (existing: unknown, added: string | undefined) => {
  const names = [String(existing ?? ''), added ?? '']
    .flatMap((value) => value.split(','))
    .map((name) => name.trim())
    .filter(Boolean);
  return [...new Map(names.map((name) => [name.toLowerCase(), name])).values()].join(', ');
};

const outward = (error: Error) =>
  error.name === 'AbortError'
    ? Object.assign(new Error(error.message), { name: 'AbortError', code: 'ERR_STREAM_PREMATURE_CLOSE' })
    : new Error('Mapbox ended the response early');

const cutOff = (response: ResponseTarget, error: Error) => {
  const cancelled = error.name === 'AbortError';
  if (response.stream) {
    if (cancelled) response.stream.close(constants.NGHTTP2_CANCEL);
    else response.destroy(outward(error));
    return;
  }
  response.destroy(cancelled ? undefined : outward(error));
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
    const extras = optionsOf(given, ['context', 'ip', 'uncompressed'], caller);
    if (extras.uncompressed !== undefined && typeof extras.uncompressed !== 'boolean') {
      invalid(`${caller} \`uncompressed\` must be true or false`);
    }
    if (extras.ip !== undefined && typeof extras.ip !== 'string') invalid(`${caller} \`ip\` must be a string`);
    return extras;
  } catch (error) {
    onInvalid();
    throw error;
  }
};

const handleNode = async (
  core: CoreHandler,
  basePath: string,
  request: ExpressRequest,
  response: ResponseTarget,
  given: HandlerExtras | null | undefined,
  next?: (error?: unknown) => void,
): Promise<void> => {
  const extras = extrasOf(given, 'handleNode()', () =>
    send(request, response, jsonResponse(500, 'Internal error'), false),
  );
  try {
    const target = nodeTarget(request, basePath);
    if (target === null && next) return next();
    if (response.headersSent) return;
    const abort = new AbortController();
    const answered = { byUs: false };
    response.once('close', () => {
      if (!answered.byUs || !response.writableEnded) abort.abort();
    });
    if (response.destroyed || request.socket?.destroyed) abort.abort();
    const result =
      target === null
        ? notMounted(basePath)
        : await core({
            method: request.method ?? 'GET',
            target,
            headers: nodeHeadersToWeb(request.headers),
            ip: extras.ip ?? (typeof request.ip === 'string' ? request.ip : request.socket?.remoteAddress),
            context: extras.context === undefined ? request : extras.context,
            signal: abort.signal,
            uncompressed: extras.uncompressed === true,
            queuedForBrowser: () => response.writableLength,
            answeredElsewhere: () => response.headersSent,
          });
    answered.byUs = !abort.signal.aborted && !response.headersSent;
    send(request, response, result, abort.signal.aborted);
  } catch {
    send(request, response, jsonResponse(500, 'Internal error'), false);
  }
};

const toWebStream = (body: Readable, abort: AbortController): ReadableStream<Uint8Array> => {
  const chunks = body[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        const { value, done } = await chunks
          .next()
          .catch((error: Error) => Promise.reject(abort.signal.aborted ? abort.signal.reason : outward(error)));
        if (done) controller.close();
        else controller.enqueue(value as Buffer);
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
  basePath: string,
  request: Request,
  given: HandlerExtras | null | undefined,
): Promise<Response> => {
  const extras = extrasOf(given, 'handleRequest()', () => undefined);
  const url = new URL(request.url);
  const target = stripBasePath(`${url.pathname}${url.search}`, basePath);
  const abort = new AbortController();
  const onAbort = () => abort.abort(request.signal.reason);
  if (request.signal.aborted) onAbort();
  else request.signal.addEventListener('abort', onAbort, { once: true });
  const result =
    target === null
      ? notMounted(basePath)
      : await core({
          method: request.method,
          target,
          headers: request.headers,
          ip: extras.ip,
          context: extras.context === undefined ? request : extras.context,
          signal: abort.signal,
          uncompressed: extras.uncompressed === true,
        });
  const { status, headers, body } = result;
  if (body instanceof Readable) return new Response(toWebStream(body, abort), { status, headers });
  request.signal.removeEventListener('abort', onAbort);
  return new Response(body === null || request.method === 'HEAD' ? null : new Uint8Array(body), { status, headers });
};

export const createHandlers = (core: CoreHandler, basePath: string): MapboxHandler => ({
  middleware: (request, response, next) => {
    handleNode(core, basePath, request, response, {}, next).catch(() => response.destroy());
  },
  handleNode: (request, response, extras) => handleNode(core, basePath, request, response, extras),
  handleRequest: (request, extras) => handleRequest(core, basePath, request, extras),
});
