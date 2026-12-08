import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { PassThrough, pipeline, Readable, Writable } from 'node:stream';
import { buffer, text } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';
import { createRedactor, TokenInBodyError, TrailingDataError, UnproductiveBodyError } from '../src/redact.ts';
import { ignore, REAL_TOKEN, wait } from './helpers.ts';

const redactor = createRedactor(REAL_TOKEN);
const segments = REAL_TOKEN.split('.').filter((segment) => segment.length >= 8);
const leaks = (output: Buffer | string) => segments.some((segment) => output.includes(segment));
const publicPrefix = REAL_TOKEN.indexOf(segments[0] ?? '');
const minimumVisible = 8;

const random = (seed: number) => {
  const state = { value: seed };
  return (limit: number) => {
    state.value = (state.value * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state.value % limit;
  };
};

const encoders = {
  gzip: { encode: zlib.gzipSync, decoder: () => zlib.createUnzip() },
  deflate: { encode: zlib.deflateSync, decoder: () => zlib.createUnzip() },
  br: { encode: zlib.brotliCompressSync, decoder: () => zlib.createBrotliDecompress() },
};

const splitRandomly = (data: Buffer, next: (limit: number) => number): Buffer[] =>
  data.length === 0
    ? []
    : ((size) => [data.subarray(0, size), ...splitRandomly(data.subarray(size), next)])(
        1 + next(next(4) === 0 ? 3 : 40_000),
      );

const decodePrefix = (compressed: Buffer, decoder: zlib.Gunzip | zlib.BrotliDecompress | zlib.Unzip) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    decoder.on('data', (chunk: Buffer) => chunks.push(chunk));
    decoder.on('error', () => resolve(Buffer.concat(chunks)));
    decoder.on('end', () => resolve(Buffer.concat(chunks)));
    decoder.end(compressed);
  });

const trickle = (chunks: Buffer[]) => {
  const queue = [...chunks];
  return new Readable({
    read() {
      setImmediate(() => this.push(queue.shift() ?? null));
    },
  });
};

const splitEvery = (data: Buffer, size: number) =>
  Array.from({ length: Math.ceil(data.length / size) }, (_unused, index) =>
    data.subarray(index * size, (index + 1) * size),
  );

const gzipWithComment = (body: Buffer, comment: string) => {
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(zlib.crc32(body), 0);
  trailer.writeUInt32LE(body.length, 4);
  const header = Buffer.from([0x1f, 0x8b, 8, 0x10, 0, 0, 0, 0, 0, 3]);
  return Buffer.concat([header, Buffer.from(`${comment}\0`), zlib.deflateRawSync(body), trailer]);
};

const verifyChunks = (chunks: Buffer[], decoder: () => zlib.Unzip | zlib.BrotliDecompress, slowly = false) =>
  new Promise<{ output: Buffer; error: Error | undefined }>((resolve) => {
    const collected: Buffer[] = [];
    const sink = new PassThrough();
    sink.on('data', (chunk: Buffer) => collected.push(chunk));
    pipeline(slowly ? trickle(chunks) : Readable.from(chunks), redactor.verify(decoder()), sink, (error) =>
      resolve({ output: Buffer.concat(collected), error: error ?? undefined }),
    );
  });

describe('streaming redaction', () => {
  it('removes every encoding of the token wherever chunk boundaries fall, keeping the length', async () => {
    const body = [
      `{"tiles":["https://x/{z}?access_token=${REAL_TOKEN}"]`,
      REAL_TOKEN.replaceAll('.', '%2E'),
      REAL_TOKEN.replace('.', '%2e'),
      REAL_TOKEN.replaceAll('.', '\\u002e'),
      `${REAL_TOKEN}${REAL_TOKEN}}`,
    ].join(',');
    const redactChunks = (chunks: string[]) =>
      text(Readable.from(chunks.map((chunk) => Buffer.from(chunk))).pipe(redactor.stream()));
    const expected = await redactChunks([body]);
    assert.equal(expected.length, body.length);
    assert.ok(!leaks(expected));
    const splits = await Promise.all(
      Array.from({ length: body.length + 1 }, (_unused, index) =>
        redactChunks([body.slice(0, index), body.slice(index)]),
      ),
    );
    assert.ok(splits.every((output) => output === expected));
    assert.equal(await redactChunks([...body]), expected);
  });

  it('scrubs a chunk holding the token thousands of times without running out of stack', async () => {
    const signature = REAL_TOKEN.split('.')[2] ?? '';
    const flood = Buffer.from(`${signature} `.repeat(20_000));
    const output = await text(Readable.from([flood]).pipe(redactor.stream()));
    assert.equal(output.length, flood.length);
    assert.ok(!output.includes(signature));
  });

  it('masks a token cut off at the end of a body', async () => {
    const output = await text(
      Readable.from([Buffer.from(`{"url":"x?access_token=${REAL_TOKEN.slice(0, -5)}`)]).pipe(redactor.stream()),
    );
    assert.ok(!segments.some((segment) => output.includes(segment.slice(0, minimumVisible))));
    assert.equal(output.length, `{"url":"x?access_token=${REAL_TOKEN.slice(0, -5)}`.length);
  });

  it('redacts header values in place', () => {
    const [prefix] = REAL_TOKEN.split('.');
    const masked = REAL_TOKEN.split('.')
      .map((segment) => (segment.length >= 8 ? 'x'.repeat(segment.length) : segment))
      .join('.');
    assert.equal(redactor.text(`<https://x?access_token=${REAL_TOKEN}>`), `<https://x?access_token=${masked}>`);
    assert.ok(masked.startsWith(`${prefix}.`), 'redacted tokens still look like public tokens to GL JS');
  });
});

describe('scan-only verification of compressed binary bodies', () => {
  it('passes clean bodies through byte-for-byte and aborts planted tokens before releasing them', async () => {
    const next = random(42);
    const trials = Array.from({ length: 90 }, (_unused, index) => index);
    const results = await Promise.all(
      trials.map(async (trial) => {
        const encoding = (['gzip', 'deflate', 'br'] as const)[trial % 3] ?? 'gzip';
        const size = 1 + next(150_000);
        const body = Buffer.from(Array.from({ length: size }, () => next(trial % 2 ? 256 : 8)));
        const planted = trial % 4 < 2;
        const position = next(size);
        const plaintext = planted
          ? Buffer.concat([body.subarray(0, position), Buffer.from(REAL_TOKEN), body.subarray(position)])
          : body;
        const compressed = encoders[encoding].encode(plaintext);
        const { output, error } = await verifyChunks(splitRandomly(compressed, next), encoders[encoding].decoder);
        if (!planted) return error === undefined && output.equals(compressed);
        const revealed = await decodePrefix(output, encoders[encoding].decoder());
        return error instanceof TokenInBodyError && revealed.length <= position + publicPrefix;
      }),
    );
    assert.deepEqual(
      trials.filter((trial) => !results[trial]),
      [],
    );
    const atTheEnd = await Promise.all(
      Object.values(encoders).map(({ encode, decoder }) =>
        verifyChunks([encode(Buffer.concat([Buffer.alloc(50_000, 1), Buffer.from(REAL_TOKEN)]))], decoder),
      ),
    );
    assert.ok(atTheEnd.every(({ error, output }) => error instanceof TokenInBodyError && output.length === 0));
  });

  it('fails closed on malformed bodies or anything after the compressed stream, without crashing or hanging', async () => {
    const body = Buffer.alloc(100_000, 7);
    const token = Buffer.from(REAL_TOKEN);
    const results = await Promise.all(
      [
        { chunks: [zlib.deflateRawSync(body)], decoder: encoders.gzip.decoder },
        { chunks: [zlib.gzipSync(body), token], decoder: encoders.gzip.decoder },
        { chunks: [zlib.deflateSync(body), token], decoder: encoders.deflate.decoder },
        { chunks: [Buffer.concat([zlib.deflateSync(body), token])], decoder: encoders.deflate.decoder },
        { chunks: [Buffer.concat([zlib.brotliCompressSync(body), token])], decoder: encoders.br.decoder },
        { chunks: [gzipWithComment(body, REAL_TOKEN)], decoder: encoders.gzip.decoder },
      ].map(({ chunks, decoder }) => verifyChunks(chunks, decoder)),
    );
    assert.ok(results.every(({ error, output }) => error !== undefined && !leaks(output)));
    const hiddenToken = zlib.deflateSync(token);
    const trailing = await Promise.all(
      [
        { chunks: [Buffer.concat([zlib.deflateSync(body), hiddenToken])], decoder: encoders.deflate.decoder },
        { chunks: [zlib.deflateSync(body), hiddenToken], decoder: encoders.deflate.decoder },
        { chunks: [Buffer.concat([zlib.brotliCompressSync(body), hiddenToken])], decoder: encoders.br.decoder },
      ].map(({ chunks, decoder }) => verifyChunks(chunks, decoder)),
    );
    assert.ok(
      trailing.every(({ error, output }) => error instanceof TrailingDataError && !output.includes(hiddenToken)),
      'a second compressed stream hidden after the first never reaches the browser',
    );
  });

  it('refuses bodies that end in part of the token or never decode to anything', async () => {
    const partial = Buffer.concat([randomBytes(5_000), Buffer.from(REAL_TOKEN.slice(0, 20))]);
    const endings = await Promise.all(
      Object.values(encoders).map(({ encode, decoder }) => verifyChunks([encode(partial)], decoder)),
    );
    assert.ok(endings.every(({ error, output }) => error instanceof TokenInBodyError && output.length === 0));
    const emptyBlocks = Buffer.concat([
      Buffer.from([0x78, 0x9c]),
      Buffer.alloc(3_000_000, Buffer.from([0, 0, 0, 0xff, 0xff])),
    ]);
    const { error, output } = await verifyChunks(splitEvery(emptyBlocks, 16_384), encoders.deflate.decoder);
    assert.ok(error instanceof UnproductiveBodyError && output.length === 0);
  });

  it('counts per-chunk overhead, so a trickle of tiny chunks that decode to nothing cannot pin memory', async () => {
    const emptyBlocks = Buffer.concat([
      Buffer.from([0x78, 0x9c]),
      Buffer.alloc(200_000, Buffer.from([0, 0, 0, 0xff, 0xff])),
    ]);
    const verifier = redactor.verify(encoders.deflate.decoder()).resume().on('error', ignore);
    const trickle = (index: number): Promise<{ error: unknown; written: number }> =>
      new Promise<unknown>((resolve) => verifier.write(emptyBlocks.subarray(index, index + 1), resolve)).then(
        (error) => (error || index + 1 === emptyBlocks.length ? { error, written: index + 1 } : trickle(index + 1)),
      );
    const { error, written } = await trickle(0);
    assert.ok(error instanceof UnproductiveBodyError, String(error));
    assert.ok(written < 10_000, `wrote ${written} one-byte chunks before giving up`);
  });

  it('catches the token when compressed data trickles in a few bytes at a time', async () => {
    const next = random(9);
    const results = await Promise.all(
      Array.from({ length: 24 }, async (_unused, trial) => {
        const encoding = (['gzip', 'deflate', 'br'] as const)[trial % 3] ?? 'gzip';
        const body = randomBytes(1_000 + next(2_000));
        const position = next(body.length);
        const planted = Buffer.concat([body.subarray(0, position), Buffer.from(REAL_TOKEN), body.subarray(position)]);
        const compressed = encoders[encoding].encode(trial % 4 === 0 ? body : planted);
        const { output, error } = await verifyChunks(
          splitEvery(compressed, 1 + (trial % 8)),
          encoders[encoding].decoder,
          true,
        );
        if (trial % 4 === 0) return error === undefined && output.equals(compressed);
        const revealed = await decodePrefix(output, encoders[encoding].decoder());
        return error instanceof TokenInBodyError && revealed.length <= position + publicPrefix;
      }),
    );
    assert.deepEqual(
      results.flatMap((passed, trial) => (passed ? [] : [trial])),
      [],
    );
  });

  it('stops pulling compressed data while the browser is not reading', async () => {
    const frames = splitEvery(zlib.gzipSync(randomBytes(6_000_000)), 16_384);
    const pulled = { bytes: 0 };
    const source = new Readable({
      read() {
        const frame = frames.shift();
        pulled.bytes += frame?.length ?? 0;
        setTimeout(() => this.push(frame ?? null), 1);
      },
    });
    const stalledBrowser = new Writable({ highWaterMark: 16_384, write: () => undefined });
    pipeline(source, redactor.verify(zlib.createUnzip()), stalledBrowser, ignore);
    const settled = async (previous: number): Promise<void> => {
      await wait(50);
      return pulled.bytes === previous ? undefined : settled(pulled.bytes);
    };
    await settled(pulled.bytes);
    stalledBrowser.destroy();
    assert.ok(pulled.bytes < 1_000_000, `pulled ${pulled.bytes} bytes of 6 MB`);
  });

  it('never stalls when a slow reader polls while small writes wait on backpressure', async () => {
    const next = random(11);
    const outcomes = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const compressed = zlib.gzipSync(randomBytes(100_000 + next(150_000)));
        const verify = redactor.verify(zlib.createUnzip());
        const collected: Buffer[] = [];
        const state = { offset: 0 };
        const poll = (): void => {
          const chunk: Buffer | null = verify.read();
          if (chunk !== null) {
            collected.push(chunk);
            return void poll();
          }
          if (!verify.readableEnded && !verify.destroyed) setTimeout(poll, next(3));
        };
        const write = (): void => {
          if (state.offset >= compressed.length) return void verify.end();
          const piece = compressed.subarray(state.offset, state.offset + 1 + next(next(2) ? 100 : 40_000));
          state.offset += piece.length;
          if (!verify.write(piece)) return void verify.once('drain', () => setTimeout(write, next(2)));
          if (next(5) === 0) return void setTimeout(write, next(2));
          write();
        };
        const finished = new Promise((resolve) => verify.once('end', resolve));
        poll();
        write();
        const deadline = new AbortController();
        await Promise.race([finished, delay(5_000, undefined, { signal: deadline.signal }).catch(ignore)]);
        deadline.abort();
        const completed = verify.readableEnded && Buffer.concat(collected).equals(compressed);
        verify.destroy();
        return completed;
      }),
    );
    assert.deepEqual(outcomes, Array(12).fill(true));
  });

  it('releases data while streaming rather than buffering the whole body', async () => {
    const compressed = zlib.gzipSync(randomBytes(600_000));
    const frames = splitEvery(compressed, 16_384);
    const verify = redactor.verify(zlib.createUnzip());
    const released: number[] = [];
    verify.on('data', (chunk: Buffer) => released.push(chunk.length));
    assert.ok((await buffer(Readable.from(frames).pipe(verify))).equals(compressed));
    assert.ok(released.length > 5, 'output arrived incrementally');
  });
});
