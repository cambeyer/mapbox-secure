import type { Transform } from 'node:stream';
import zlib, { type Zlib } from 'node:zlib';
import { acceptsEncoding, decodableEncodings, isBinaryContentType, responseHeaders } from './headers.ts';
import { type ByteRange, narrowRange, sliceBody } from './range.ts';
import type { Redactor } from './redact.ts';
import type { UpstreamResponse } from './upstream.ts';

export interface ResponsePlan {
  status: number;
  headers: Headers;
  hasBody: boolean;
  expectedLength: number | undefined;
  emptyEncodedBody: Buffer | undefined;
  transforms: () => Transform[];
}

const chunkSize = 64 * 1024;
const brotliQuality = 4;
const brotliWindowBits = 19;
const bodilessStatuses = [204, 205, 304];
const lengthlessStatuses = [204, 205];

const unzipEncodings = [...decodableEncodings.filter((encoding) => encoding !== 'br'), 'x-gzip'];

interface Codec {
  createDecoder: () => Transform & Zlib;
  emptyBody: Buffer;
}

const brotli: Codec = {
  createDecoder: () => zlib.createBrotliDecompress({ chunkSize }),
  emptyBody: zlib.brotliCompressSync(Buffer.alloc(0)),
};
const unzip: Codec = {
  createDecoder: () => zlib.createUnzip({ chunkSize }),
  emptyBody: zlib.gzipSync(Buffer.alloc(0)),
};

const codecFor = (encoding: string): Codec | undefined =>
  encoding === 'br' ? brotli : unzipEncodings.includes(encoding) ? unzip : undefined;

const responseEncoderFor = (acceptEncoding: string | null) =>
  acceptsEncoding(acceptEncoding, 'br')
    ? {
        name: 'br',
        create: () =>
          zlib.createBrotliCompress({
            chunkSize,
            flush: zlib.constants.BROTLI_OPERATION_FLUSH,
            params: {
              [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality,
              [zlib.constants.BROTLI_PARAM_LGWIN]: brotliWindowBits,
            },
          }),
      }
    : acceptsEncoding(acceptEncoding, 'gzip')
      ? { name: 'gzip', create: () => zlib.createGzip({ chunkSize, flush: zlib.constants.Z_SYNC_FLUSH }) }
      : undefined;

export const planResponse = (
  upstream: UpstreamResponse,
  {
    method,
    acceptEncoding,
    range,
    redactor,
  }: { method: string; acceptEncoding: string | null; range: ByteRange | undefined; redactor: Redactor },
): ResponsePlan | string => {
  const { status, headers: upstreamHeaders } = upstream;
  const encoding = String(upstreamHeaders['content-encoding'] ?? 'identity')
    .trim()
    .toLowerCase();
  const codec = codecFor(encoding);
  if (!Number.isInteger(status) || status < 200 || status > 599) return `status ${status}`;
  if (status >= 300 && status < 400 && status !== 304) return `redirect (${status})`;
  if (encoding !== 'identity' && !codec) return `content-encoding "${encoding}"`;
  const window =
    status === 206 && range && codec === undefined
      ? narrowRange(range, upstreamHeaders['content-range'], redactor.overlap)
      : undefined;
  if ((status === 206 || (status !== 416 && upstreamHeaders['content-range'] !== undefined)) && !window) {
    return 'partial content';
  }
  const length = upstreamHeaders['content-length'];
  const declaredLength = length !== undefined && /^\d+$/.test(length) ? Number(length) : undefined;
  if (window && declaredLength !== undefined && declaredLength !== window.span) return 'partial content';
  const answer = window?.take === 0 ? 416 : status;

  const passthrough =
    codec !== undefined &&
    isBinaryContentType(upstreamHeaders['content-type']) &&
    acceptsEncoding(acceptEncoding, encoding);
  const decodes = codec !== undefined && !passthrough;
  const encoder = decodes ? responseEncoderFor(acceptEncoding) : undefined;
  const headers = responseHeaders(upstreamHeaders, redactor.text);
  const etag = headers.get('etag');
  if (decodes && etag && !etag.startsWith('W/')) headers.set('etag', `W/${etag}`);
  const outputEncoding = passthrough ? encoding : encoder?.name;
  if (outputEncoding) headers.set('content-encoding', outputEncoding);
  if (codec) headers.set('vary', 'accept-encoding');
  if (length && (passthrough || !codec) && !lengthlessStatuses.includes(answer)) {
    headers.set('content-length', window ? String(window.take) : length);
  }
  if (window) headers.set('content-range', window.contentRange);
  return {
    status: answer,
    headers,
    hasBody: method !== 'HEAD' && !bodilessStatuses.includes(answer),
    emptyEncodedBody: decodes ? codec?.emptyBody : undefined,
    expectedLength: window ? window.span : declaredLength,
    transforms: () =>
      codec === undefined
        ? [redactor.stream(), ...(window ? [sliceBody(window)] : [])]
        : passthrough
          ? [redactor.verify(codec.createDecoder())]
          : [codec.createDecoder(), redactor.stream(), ...(encoder ? [encoder.create()] : [])],
  };
};
