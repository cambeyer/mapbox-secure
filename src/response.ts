import type { Transform } from 'node:stream';
import zlib, { type Zlib } from 'node:zlib';
import { acceptsEncoding, decodableEncodings, isBinaryContentType, responseHeaders } from './headers.ts';
import type { Redactor } from './redact.ts';
import type { UpstreamResponse } from './upstream.ts';

export interface ResponsePlan {
  headers: Headers;
  hasBody: boolean;
  expectedLength: number | undefined;
  emptyEncodedBody: Buffer | undefined;
  transforms: () => Transform[];
}

const chunkSize = 64 * 1024;
const brotliQuality = 4;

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
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality },
          }),
      }
    : acceptsEncoding(acceptEncoding, 'gzip')
      ? { name: 'gzip', create: () => zlib.createGzip({ chunkSize, flush: zlib.constants.Z_SYNC_FLUSH }) }
      : undefined;

export const planResponse = (
  upstream: UpstreamResponse,
  method: string,
  acceptEncoding: string | null,
  allowRange: boolean,
  redactor: Redactor,
): ResponsePlan | string => {
  const { status, headers: upstreamHeaders } = upstream;
  const encoding = String(upstreamHeaders['content-encoding'] ?? 'identity')
    .trim()
    .toLowerCase();
  const codec = codecFor(encoding);
  if (status >= 300 && status < 400 && status !== 304) return `redirect (${status})`;
  if (encoding !== 'identity' && !codec) return `content-encoding "${encoding}"`;
  if (!allowRange && (status === 206 || upstreamHeaders['content-range'] !== undefined)) return 'partial content';

  const passthrough =
    codec !== undefined &&
    isBinaryContentType(upstreamHeaders['content-type']) &&
    acceptsEncoding(acceptEncoding, encoding);
  const decodes = codec !== undefined && !passthrough;
  const encoder = decodes ? responseEncoderFor(acceptEncoding) : undefined;
  const headers = responseHeaders(upstreamHeaders, redactor.text);
  const etag = headers.get('etag');
  const length = upstreamHeaders['content-length'];
  if (decodes && etag && !etag.startsWith('W/')) headers.set('etag', `W/${etag}`);
  const outputEncoding = passthrough ? encoding : encoder?.name;
  if (outputEncoding) headers.set('content-encoding', outputEncoding);
  if (codec) headers.set('vary', 'accept-encoding');
  if (length && (passthrough || !codec)) headers.set('content-length', length);
  return {
    headers,
    hasBody: method !== 'HEAD' && status !== 204 && status !== 304,
    emptyEncodedBody: decodes ? codec?.emptyBody : undefined,
    expectedLength: length !== undefined && /^\d+$/.test(length) ? Number(length) : undefined,
    transforms: () =>
      codec === undefined
        ? [redactor.stream()]
        : passthrough
          ? [redactor.verify(codec.createDecoder())]
          : [codec.createDecoder(), redactor.stream(), ...(encoder ? [encoder.create()] : [])],
  };
};
