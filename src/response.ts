import type { Transform } from 'node:stream';
import zlib, { type Zlib } from 'node:zlib';
import { acceptsEncoding, isBinaryContentType, isJavaScriptContentType, responseHeaders } from './headers.ts';
import { type ByteRange, narrowRange, sliceBody } from './range.ts';
import { expansionGuard, type Redactor } from './redact.ts';
import { rewriteThreeDTileUrls } from './tilejson.ts';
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
const gzipLevel = 1;
const bodilessStatuses = [204, 205, 304];
const lengthlessStatuses = [204, 205];

const unzipEncodings = ['gzip', 'x-gzip'];

interface Codec {
  createDecoder: () => Transform & Zlib;
  emptyBody: Buffer;
}

const unzip: Codec = {
  createDecoder: () => zlib.createUnzip({ chunkSize }),
  emptyBody: zlib.gzipSync(Buffer.alloc(0)),
};

const weakValidators = (ifNoneMatch: string | null) =>
  (ifNoneMatch ?? '')
    .split(',')
    .map((validator) => validator.trim())
    .flatMap((validator) => (validator.startsWith('W/') ? [validator.slice(2)] : []));

const decoding = (codec: Codec) => {
  const decoder = codec.createDecoder();
  return [decoder, expansionGuard(decoder)];
};

const codecFor = (encoding: string): Codec | undefined => (unzipEncodings.includes(encoding) ? unzip : undefined);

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
      ? {
          name: 'gzip',
          create: () => zlib.createGzip({ chunkSize, level: gzipLevel, flush: zlib.constants.Z_SYNC_FLUSH }),
        }
      : undefined;

export const planResponse = (
  upstream: UpstreamResponse,
  {
    method,
    acceptEncoding,
    ifNoneMatch,
    range,
    redactor,
    tileJson,
  }: {
    method: string;
    acceptEncoding: string | null;
    ifNoneMatch: string | null;
    tileJson: boolean;
    range: ByteRange | undefined;
    redactor: Redactor;
  },
): ResponsePlan | string => {
  const { status, headers: upstreamHeaders } = upstream;
  const encoding = String(upstreamHeaders['content-encoding'] ?? 'identity')
    .trim()
    .toLowerCase();
  const codec = codecFor(encoding);
  const transferCoding = upstreamHeaders['transfer-encoding'];
  if (!Number.isInteger(status) || status < 200 || status > 599) return `status ${status}`;
  if (status === 401) return 'status 401: Mapbox refused the access token';
  const bodyless = status === 304;
  if (!bodyless && transferCoding !== undefined && transferCoding.trim().toLowerCase() !== 'chunked') {
    return `transfer-encoding "${redactor.text(transferCoding)}"`;
  }
  if (status >= 300 && status < 400 && status !== 304) return `redirect (${status})`;
  if (isJavaScriptContentType(upstreamHeaders['content-type'])) {
    return `script content-type "${redactor.text(String(upstreamHeaders['content-type']))}"`;
  }
  if (!bodyless && encoding !== 'identity' && !codec) {
    return `content-encoding "${redactor.text(String(upstreamHeaders['content-encoding']))}"`;
  }
  const window =
    status === 206 && range && codec === undefined
      ? narrowRange(range, upstreamHeaders['content-range'], redactor.overlap)
      : undefined;
  if (!bodyless && (status === 206 || (status !== 416 && upstreamHeaders['content-range'] !== undefined)) && !window) {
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
  const rewrites = tileJson && !passthrough && !isBinaryContentType(upstreamHeaders['content-type']);
  const encoder =
    decodes && !isBinaryContentType(upstreamHeaders['content-type']) ? responseEncoderFor(acceptEncoding) : undefined;
  const headers = responseHeaders(upstreamHeaders, status, redactor.text);
  const etag = headers.get('etag');
  const notModified = answer === 304;
  const weaken =
    etag !== null &&
    !etag.startsWith('W/') &&
    (notModified ? weakValidators(ifNoneMatch).includes(etag) : decodes || rewrites);
  if (weaken) headers.set('etag', `W/${etag}`);
  const outputEncoding = notModified ? undefined : passthrough ? encoding : encoder?.name;
  if (outputEncoding) headers.set('content-encoding', outputEncoding);
  if (codec || answer === 304) headers.set('vary', 'accept-encoding');
  if (length && (passthrough || !codec) && !rewrites && !lengthlessStatuses.includes(answer)) {
    headers.set('content-length', window ? String(window.take) : length);
  }
  if (window) headers.set('content-range', window.contentRange);
  if (answer === 416 && status !== 416) {
    ['etag', 'last-modified', 'age'].forEach((name) => {
      headers.delete(name);
    });
    headers.set('cache-control', 'no-store');
  }
  return {
    status: answer,
    headers,
    hasBody: method !== 'HEAD' && !bodilessStatuses.includes(answer),
    emptyEncodedBody: decodes ? codec?.emptyBody : undefined,
    expectedLength: window ? window.span : declaredLength,
    transforms: () =>
      codec === undefined
        ? [redactor.stream(), ...(rewrites ? [rewriteThreeDTileUrls()] : []), ...(window ? [sliceBody(window)] : [])]
        : passthrough
          ? [redactor.verify(codec.createDecoder())]
          : [
              ...decoding(codec),
              redactor.stream(),
              ...(rewrites ? [rewriteThreeDTileUrls()] : []),
              ...(encoder ? [encoder.create()] : []),
            ],
  };
};
