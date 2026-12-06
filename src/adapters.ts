import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import { pipeline, Readable, type Writable } from 'node:stream';
import { type CoreHandler, type CoreResponse, jsonResponse } from './handler.ts';
import { nodeHeadersToWeb } from './headers.ts';
import { stripBasePath } from './paths.ts';
import { trimTrailingSlashes } from './shared.ts';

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
  const { originalUrl } = request;
  return typeof originalUrl === 'string' && originalUrl !== url && originalUrl.endsWith(url)
    ? originalUrl.slice(0, originalUrl.length - url.length)
    : '';
};

const nodeTarget = (request: ExpressRequest, basePath: string): string | null => {
  const url = request.url ?? '/';
  const mountedAtBasePath = basePath !== '' && trimTrailingSlashes(mountPath(request, url)).endsWith(basePath);
  return mountedAtBasePath ? url : stripBasePath(url, basePath);
};

const send = (request: NodeRequest, response: ResponseTarget, result: CoreResponse, aborted: boolean) => {
  if (aborted || response.destroyed || response.headersSent) {
    if (result.body instanceof Readable) result.body.destroy();
    if (!response.writableEnded) response.destroy();
    return;
  }
  response.writeHead(result.status, Object.fromEntries(result.headers));
  if (result.body instanceof Readable) pipeline(result.body, response, () => undefined);
  else response.end(request.method === 'HEAD' ? undefined : result.body);
};

const handleNode = async (
  core: CoreHandler,
  basePath: string,
  request: ExpressRequest,
  response: ResponseTarget,
  extras: HandlerExtras = {},
  next?: (error?: unknown) => void,
): Promise<void> => {
  try {
    const target = nodeTarget(request, basePath);
    if (target === null && next) return next();
    if (response.headersSent) return;
    const abort = new AbortController();
    response.once('close', () => {
      if (!response.writableEnded) abort.abort();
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
            context: 'context' in extras ? extras.context : request,
            signal: abort.signal,
            uncompressed: extras.uncompressed === true,
          });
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
        const { value, done } = await chunks.next();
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
  extras: HandlerExtras = {},
): Promise<Response> => {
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
          context: 'context' in extras ? extras.context : request,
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
