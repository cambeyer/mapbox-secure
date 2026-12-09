import { Transform } from 'node:stream';
import type { Zlib } from 'node:zlib';

const streamBufferBytes = 16 * 1024;
const decodeBatchBytes = 64 * 1024;
const minimumPartialSecret = 8;
const maximumUnreleasedBytes = 1024 * 1024;
const heldChunkOverheadBytes = 256;
const expansionFloorBytes = 16 * 1024 * 1024;
const expansionCeilingBytes = 64 * 1024 * 1024;
const maximumExpansionRatio = 100;

const tooExpanded = (decodedBytes: number, compressedBytes: number) =>
  decodedBytes >
  Math.min(expansionCeilingBytes, Math.max(expansionFloorBytes, compressedBytes * maximumExpansionRatio));

const compact = (chunk: Buffer) =>
  chunk.byteLength * 2 < chunk.buffer.byteLength
    ? Buffer.from(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength))
    : chunk;

export const tap = (onChunk: (chunk: Buffer) => unknown, onFlush?: (push: (chunk: Buffer) => void) => unknown) =>
  new Transform({
    highWaterMark: streamBufferBytes,
    transform(chunk: Buffer, _encoding, callback) {
      const outcome = onChunk(chunk);
      callback(outcome instanceof Error ? outcome : null, chunk);
    },
    flush(callback) {
      const outcome = onFlush?.((chunk) => this.push(chunk));
      callback(outcome instanceof Error ? outcome : null);
    },
  });

export class BodyError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

export class TrailingDataError extends BodyError {
  constructor() {
    super('TrailingDataError', 'Data after the end of the compressed body; the response was aborted');
  }
}

export class UnproductiveBodyError extends BodyError {
  constructor() {
    super('UnproductiveBodyError', 'Compressed data stopped producing output; the response was aborted');
  }
}

export class OversizedBodyError extends BodyError {
  constructor() {
    super('OversizedBodyError', 'Compressed data expanded far beyond any map content; the response was aborted');
  }
}

export class TokenInBodyError extends BodyError {
  constructor() {
    super('TokenInBodyError', 'The Mapbox access token appeared in a binary response; the response was aborted');
  }
}

export const bodyErrors = [TrailingDataError, UnproductiveBodyError, OversizedBodyError, TokenInBodyError];

export const guardedDecoding = (decoder: Transform & Zlib): Transform[] => {
  const tally = { decoded: 0, consumedAtOutput: 0 };
  return [
    tap(() =>
      decoder.bytesWritten - tally.consumedAtOutput > maximumUnreleasedBytes ? new UnproductiveBodyError() : null,
    ),
    decoder,
    tap((chunk) => {
      tally.decoded += chunk.length;
      tally.consumedAtOutput = decoder.bytesWritten;
      return tooExpanded(tally.decoded, decoder.bytesWritten) ? new OversizedBodyError() : null;
    }),
  ];
};

export interface Redactor {
  overlap: number;
  text: (value: string) => string;
  stream: () => Transform;
  verify: (decoder: Transform & Zlib) => Transform;
}

interface VerifyState {
  scanned: number;
  found: boolean;
  ended: boolean;
  written: number;
  unreleased: number;
  pending: { chunk: Buffer; end: number }[];
  finish?: () => void;
}

interface Segment {
  secret: Buffer;
  secretText: string;
  redactedText: string;
}

export const createRedactor = (token: string): Redactor => {
  const segments = [...new Set(token.split(/[^\w-]+/).filter((part) => part.length >= 8))].map(
    (part): Segment => ({
      secret: Buffer.from(part),
      secretText: part,
      redactedText: 'x'.repeat(part.length),
    }),
  );
  const overlap = Math.max(0, ...segments.map(({ secret }) => secret.length - 1));
  const text = (value: string) =>
    segments.reduce((result, { secretText, redactedText }) => result.replaceAll(secretText, redactedText), value);
  const contains = (buffer: Buffer) => segments.some(({ secret }) => buffer.includes(secret));
  const redactBuffer = (buffer: Buffer) =>
    contains(buffer) ? Buffer.from(text(buffer.toString('latin1')), 'latin1') : buffer;
  const scanner = () => {
    const rolling: { carry: Buffer } = { carry: Buffer.alloc(0) };
    return {
      scan: (chunk: Buffer) => {
        const edge = Buffer.concat([rolling.carry, chunk.subarray(0, overlap)]);
        rolling.carry =
          chunk.length >= overlap
            ? chunk.subarray(chunk.length - overlap)
            : edge.subarray(Math.max(0, edge.length - overlap));
        return contains(edge) || contains(chunk);
      },
      tail: () => rolling.carry,
    };
  };
  const prefixAtEnd = (buffer: Buffer, secret: Buffer, from: number): number => {
    const start = buffer.indexOf(secret[0] ?? 0, from);
    if (start === -1 || buffer.length - start < minimumPartialSecret) return 0;
    return buffer.compare(secret, 0, buffer.length - start, start) === 0
      ? buffer.length - start
      : prefixAtEnd(buffer, secret, start + 1);
  };
  const partialTailLength = (buffer: Buffer) =>
    Math.max(
      0,
      ...segments.map(({ secret }) => prefixAtEnd(buffer, secret, Math.max(0, buffer.length - secret.length + 1))),
    );
  const maskPartialTail = (buffer: Buffer) => {
    const size = partialTailLength(buffer);
    return size === 0 ? buffer : Buffer.concat([buffer.subarray(0, buffer.length - size), Buffer.alloc(size, 'x')]);
  };

  return {
    overlap,
    text,

    stream: () => {
      const state: { carry: Buffer } = { carry: Buffer.alloc(0) };
      return new Transform({
        highWaterMark: streamBufferBytes,
        transform(chunk: Buffer, _encoding, callback) {
          const combined = redactBuffer(state.carry.length === 0 ? chunk : Buffer.concat([state.carry, chunk]));
          const boundary = Math.max(0, combined.length - overlap);
          state.carry = combined.subarray(boundary);
          callback(null, combined.subarray(0, boundary));
        },
        flush(callback) {
          callback(null, maskPartialTail(state.carry));
        },
      });
    },

    verify: (decoder) => {
      const scanRaw = scanner();
      const scanDecoded = scanner();
      const state: VerifyState = { scanned: 0, found: false, ended: false, written: 0, unreleased: 0, pending: [] };
      const releasable = () => {
        const firstBlocked = state.pending.findIndex(({ end }) => end + overlap > state.scanned);
        return state.pending.splice(0, firstBlocked === -1 ? state.pending.length : firstBlocked);
      };
      const verifier = new Transform({
        readableHighWaterMark: streamBufferBytes,
        writableHighWaterMark: decodeBatchBytes,
        writev(chunks: { chunk: Buffer }[], callback) {
          this._write(Buffer.concat(chunks.map(({ chunk }) => chunk)), 'binary', callback);
        },
        transform(chunk: Buffer, _encoding, callback) {
          state.found ||= scanRaw.scan(chunk);
          if (state.found) return callback(new TokenInBodyError());
          if (state.ended) return callback(new TrailingDataError());
          state.written += chunk.length;
          decoder.write(chunk, (error) => {
            if (error || state.found) return callback(error ?? new TokenInBodyError());
            state.pending.push({ chunk, end: state.scanned });
            state.unreleased += chunk.length + heldChunkOverheadBytes;
            releasable().forEach(({ chunk: ready }) => {
              state.unreleased -= ready.length + heldChunkOverheadBytes;
              this.push(ready);
            });
            const lingering = state.pending.at(-2);
            if (lingering) lingering.chunk = compact(lingering.chunk);
            callback(state.unreleased > maximumUnreleasedBytes ? new UnproductiveBodyError() : null);
          });
        },
        flush(callback) {
          const release = () => {
            if (state.found || partialTailLength(scanDecoded.tail()) > 0) return callback(new TokenInBodyError());
            if (decoder.bytesWritten !== state.written) {
              return callback(new TrailingDataError());
            }
            state.pending.splice(0).forEach(({ chunk }) => {
              this.push(chunk);
            });
            callback();
          };
          if (state.written === 0 || state.ended) return release();
          state.finish = release;
          decoder.end();
        },
        destroy(error, callback) {
          decoder.destroy();
          callback(error);
        },
      });
      decoder
        .on('data', (decoded: Buffer) => {
          state.found ||= scanDecoded.scan(decoded);
          state.scanned += decoded.length;
          if (tooExpanded(state.scanned, decoder.bytesWritten)) verifier.destroy(new OversizedBodyError());
        })
        .on('error', (error) => verifier.destroy(error))
        .on('end', () => {
          state.ended = true;
          state.finish?.();
        });
      return verifier;
    },
  };
};
