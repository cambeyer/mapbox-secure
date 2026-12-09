import assert from 'node:assert/strict';
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import http2 from 'node:http2';
import type { Socket } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import zlib from 'node:zlib';
import { createMapboxHandler, type MapboxEvent, type MapboxHandler } from '../src/index.ts';
import { createRedactor } from '../src/redact.ts';
import { maximumTimerMs } from '../src/shared.ts';
import {
  appRequest,
  closeServer,
  decodeBody,
  ignore,
  leaks,
  listenOn,
  MASKED_TOKEN,
  type MockResponse,
  onHeaderRead,
  type Random,
  REAL_TOKEN,
  randomFor,
  sequence,
  TOKEN_SEGMENTS,
  through,
  until,
  wait,
} from './helpers.ts';

const seed = Number(process.env.PROPERTY_SEED ?? 1);
const cases = Number(process.env.PROPERTY_CASES ?? 200);
const timeoutMs = 300;
const lanes = 24;

const indices = Array.from({ length: cases }, (_unused, index) => index);

const holds = (failures: unknown[]) =>
  assert.deepEqual(failures, [], `PROPERTY_SEED=${seed} PROPERTY_CASES=${cases}\n${inspect(failures, { depth: 4 })}`);

const violated = (invariants: Record<string, boolean>) =>
  Object.entries(invariants).flatMap(([name, held]) => (held ? [] : [name]));

const tokenPrefixes = TOKEN_SEGMENTS.flatMap((segment) =>
  Array.from({ length: segment.length - 8 }, (_unused, index) => segment.slice(0, index + 8)),
);
const endsInTokenPrefix = (data: Buffer) => tokenPrefixes.some((prefix) => data.toString('latin1').endsWith(prefix));

const cutPoints = (random: Random, counts: readonly number[]) =>
  Array.from({ length: random.pick(counts) }, () => random.below(1_000_000) / 1_000_000);

const split = (data: Buffer, fractions: readonly number[]) => {
  const cuts = [...new Set(fractions.map((fraction) => Math.floor(fraction * data.length)))].sort(
    (left, right) => left - right,
  );
  return [0, ...cuts]
    .map((start, index) => data.subarray(start, cuts[index] ?? data.length))
    .filter((chunk) => chunk.length > 0);
};

const inParallel = async <Item, Result>(items: readonly Item[], check: (item: Item) => Promise<Result>) => {
  const queue = items.values();
  const work = async (results: Result[]): Promise<Result[]> => {
    const next = queue.next();
    return next.done ? results : work([...results, await check(next.value)]);
  };
  return (await Promise.all(Array.from({ length: lanes }, () => work([])))).flat();
};

describe('redaction properties', () => {
  const redactor = createRedactor(REAL_TOKEN);
  const alphabets = ['abcdefghijklmnopqrstuvwxyz', 'eyJ1IjoicmVhbC1h', 'REALsecret', '\x00\xff\x10 ', 'x'];
  const insertions = [REAL_TOKEN, ...TOKEN_SEGMENTS, `access_token=${REAL_TOKEN}&x`, REAL_TOKEN + REAL_TOKEN];
  const flushedGzip = async (pieces: Buffer[]) => {
    const gzip = zlib.createGzip();
    const output = buffer(gzip);
    await sequence(
      pieces,
      (piece) => new Promise((resolve) => gzip.write(piece, () => gzip.flush(() => resolve(undefined)))),
    );
    gzip.end();
    return output;
  };
  const compressors: ((plain: Buffer, random: Random) => Buffer | Promise<Buffer>)[] = [
    (plain) => zlib.gzipSync(plain, { level: 0 }),
    (plain) => zlib.gzipSync(plain),
    (plain) => zlib.gzipSync(plain, { level: 9 }),
    (plain, random) => Buffer.concat(split(plain, cutPoints(random, [1, 3, 30])).map((piece) => zlib.gzipSync(piece))),
    (plain, random) => flushedGzip(split(plain, cutPoints(random, [1, 3, 30]))),
  ];
  const trailers = [Buffer.from('junk'), Buffer.from([0x1f, 0x8b]), zlib.gzipSync(REAL_TOKEN)];

  const document = (random: Random) => {
    const filler = (alphabet: string) =>
      Array.from({ length: random.below(3_000) }, () => alphabet[random.below(alphabet.length)]).join('');
    const body = Array.from(
      { length: random.between(1, 6) },
      () => filler(random.pick(alphabets)) + (random.chance(0.5) ? random.pick(insertions) : ''),
    ).join('');
    const tail = random.chance(0.3) ? random.pick(TOKEN_SEGMENTS).slice(0, random.between(1, 26)) : '';
    return Buffer.from(body + tail, 'latin1');
  };

  const check = async (index: number) => {
    const random = randomFor(index, seed);
    const plain = document(random);
    const streamed = await through(redactor.stream(), split(plain, cutPoints(random, [0, 1, 3, 30, 300, 3_000])));
    const whole = await through(redactor.stream(), [plain]);
    const clean = !leaks(plain) && !endsInTokenPrefix(plain);
    const trailer = random.chance(0.1) ? random.pick(trailers) : Buffer.alloc(0);
    const compressed = Buffer.concat([await random.pick(compressors)(plain, random), trailer]);
    const verified = await through(
      redactor.verify(zlib.createUnzip()),
      split(compressed, cutPoints(random, [0, 1, 3, 30, 300])),
    );
    const released = await through(zlib.createGunzip(), [verified.output]);
    const refusable = !clean || trailer.length > 0;
    const failures = violated({
      'stream keeps the length': streamed.output.length === plain.length,
      'stream releases no token segment': !leaks(streamed.output),
      'stream masks a token prefix at the end': !endsInTokenPrefix(streamed.output),
      'stream only masks': streamed.output.every((byte, position) => byte === plain[position] || byte === 0x78),
      'stream output does not depend on chunking': streamed.output.equals(whole.output),
      'stream passes clean bodies byte for byte': !clean || streamed.output.equals(plain),
      'verify releases nothing that decodes to a token segment': !leaks(released.output),
      'verify refuses exactly tokens, token prefixes at the end and trailing data':
        refusable === (verified.error !== undefined),
      'verify passes clean bodies byte for byte': refusable || verified.output.equals(compressed),
    });
    return failures.length === 0 ? [] : [{ case: index, failures, plain: plain.length, compressed: compressed.length }];
  };

  it('never releases a token segment and passes clean bodies byte for byte, however the body is cut', async () => {
    holds((await inParallel(indices, check)).flat());
  });
});

type Kind = 'style' | 'tilejson' | 'tile' | 'rasterArray';
type Encoding = 'identity' | 'gzip' | 'members' | 'junk';

const paths: Record<Kind, string> = {
  style: '/styles/v1/acme/streets',
  tilejson: '/v4/acme.tiles.json',
  tile: '/v4/acme.tiles/1/0/0.vector.pbf',
  rasterArray: '/rasterarrays/v1/acme.precip/1/0/0.mrt',
};

const encoders: Record<Encoding, (data: Buffer) => Buffer> = {
  identity: (data) => data,
  gzip: (data) => zlib.gzipSync(data),
  members: (data) => Buffer.concat(split(data, [0.5]).map((half) => zlib.gzipSync(half))),
  junk: (data) => Buffer.concat([zlib.gzipSync(data), Buffer.from('junk after the end')]),
};

const rangeOf = (header: string | null | undefined, length: number) => {
  const [, first = '', last = ''] = /^bytes=(\d*)-(\d*)$/.exec(header ?? '') ?? [];
  if (first === '' && last === '') return undefined;
  const window =
    first === ''
      ? [Math.max(0, length - Number(last)), length - 1]
      : [Number(first), Math.min(last === '' ? length - 1 : Number(last), length - 1)];
  return (window[0] ?? 0) <= (window[1] ?? -1) ? window : null;
};

const user = { id: 'u1' };
const authorizers = {
  sync: () => user,
  async: () => wait(5).then(() => user),
  late: () => wait(150).then(() => user),
  throw: (): never => {
    throw new Error(`authorize failed for ${REAL_TOKEN}`);
  },
  refuse: () => false as const,
  lateThrow: () =>
    wait(150).then((): never => {
      throw new Error('authorize failed late');
    }),
};

const within = (data: Buffer, window: number[] | null | undefined) =>
  window ? data.subarray(window[0], (window[1] ?? data.length) + 1) : data;

const scenarioFor = (index: number) => {
  const random = randomFor(index, seed);
  const kind = random.pick<Kind>(['style', 'style', 'tilejson', 'tile', 'tile', 'rasterArray']);
  const binary = kind === 'tile' || kind === 'rasterArray';
  const tokens = random.pick([0, 0, 1, 2]);
  const fillers = Array.from({ length: random.between(1, 5) }, () => 'abcdefghij'.repeat(random.between(1, 400)));
  const prefix = random.chance(0.15) ? random.pick(TOKEN_SEGMENTS).slice(0, random.between(8, 20)) : '';
  const body = (token: string, ending: string) =>
    Buffer.from(fillers.map((filler, position) => (position < tokens ? filler + token : filler)).join('') + ending);
  const adapter = random.pick(['node', 'web'] as const);
  return {
    index,
    kind,
    binary,
    plain: body(REAL_TOKEN, prefix),
    expected: body(MASKED_TOKEN, 'x'.repeat(prefix.length)),
    status: random.pick([200, 200, 200, 200, 200, 200, 304, 204, 404, 500, 302]),
    encoding:
      kind === 'rasterArray' ? 'identity' : random.pick<Encoding>(['identity', 'gzip', 'gzip', 'members', 'junk']),
    tokenHeader: random.chance(0.15)
      ? random.pick(['etag', 'content-type', 'last-modified', 'cache-control', 'link'])
      : undefined,
    fault: random.pick([
      ...['none', 'none', 'none', 'none', 'none', 'slow', 'lengthless'],
      ...['reset', 'hang', 'silent', 'refuse', 'stall', 'short', 'long'],
    ]),
    faultAt: random.below(1_000) / 1_000,
    cuts: cutPoints(random, [0, 3, 30]),
    pauses: Array.from({ length: 8 }, () => (random.chance(0.2) ? random.below(30) : 0)),
    headerDelayMs: random.chance(0.2) ? random.below(150) : 0,
    authorize: random.pick<keyof typeof authorizers>(
      random.chance(0.7) ? ['sync', 'sync', 'async', 'late'] : ['throw', 'refuse', 'lateThrow'],
    ),
    onEventThrows: random.chance(0.1),
    http2: random.chance(0.5),
    adapter,
    method: random.chance(0.1) ? 'HEAD' : 'GET',
    acceptEncoding: random.pick(['gzip, deflate, br', 'gzip', 'br', '', 'identity']),
    abortAfterMs: random.chance(0.3) ? random.below(500) : undefined,
    abortOnHeaderRead: adapter === 'web' && random.chance(0.6) ? random.between(random.pick([1, 9]), 13) : undefined,
    readerPauseMs: random.chance(0.15) ? random.pick([50, 200, 6 * timeoutMs]) : 0,
    range:
      kind === 'rasterArray' && random.chance(0.7)
        ? random.pick(['bytes=0-99', 'bytes=100-', 'bytes=-50', 'bytes=5000-6000'])
        : undefined,
  };
};

type Scenario = ReturnType<typeof scenarioFor>;

interface UpstreamExchange {
  endedAt?: number;
  closedAt?: number;
}

interface Observed {
  arrived: boolean;
  events: { event: MapboxEvent; at: number }[];
  upstream: UpstreamExchange[];
}

interface Run {
  scenario: Scenario;
  observed: Observed;
}

interface Browser {
  status?: number;
  headers: string[];
  encoding?: string;
  chunks: Buffer[];
  ended: boolean;
  abortedAt?: number;
}

const upstreamReply = (scenario: Scenario, method: string, headers: IncomingHttpHeaders) => {
  const gzipped = scenario.encoding !== 'identity' && /gzip/.test(String(headers['accept-encoding']));
  const encoded = encoders[gzipped ? scenario.encoding : 'identity'](scenario.plain);
  const window = scenario.status === 200 ? rangeOf(headers.range, encoded.length) : undefined;
  const status = window === null ? 416 : window ? 206 : scenario.status;
  const body = [204, 304, 416].includes(status) ? Buffer.alloc(0) : within(encoded, window);
  const length = body.length + (scenario.fault === 'short' ? 10 : 0);
  const base: Record<string, string> = {
    'content-type': scenario.binary ? 'application/x-protobuf' : 'application/json',
    etag: '"abc"',
    'cache-control': 'max-age=60',
    ...(gzipped ? { 'content-encoding': 'gzip' } : {}),
    ...([204, 304].includes(status) || scenario.fault === 'lengthless' ? {} : { 'content-length': String(length) }),
    ...(window ? { 'content-range': `bytes ${window[0]}-${window[1]}/${encoded.length}` } : {}),
    ...(status === 416 ? { 'content-range': `bytes */${encoded.length}` } : {}),
    ...(status === 302 ? { location: `https://elsewhere.example/?access_token=${REAL_TOKEN}` } : {}),
    ...(scenario.fault === 'long' && !scenario.http2 ? { connection: 'close' } : {}),
  };
  const name = scenario.tokenHeader;
  return {
    status,
    headers: name ? { ...base, [name]: `${base[name] ?? 'x'}; token=${REAL_TOKEN}` } : base,
    steps: (method === 'HEAD' ? [] : split(body, scenario.cuts))
      .concat(scenario.fault === 'long' && !scenario.http2 && method !== 'HEAD' ? [Buffer.from('past the length')] : [])
      .map((chunk, position) => ({ chunk, pauseMs: scenario.pauses[position % scenario.pauses.length] ?? 0 })),
  };
};

const answerUpstream = async (
  scenario: Scenario,
  request: IncomingMessage | http2.Http2ServerRequest,
  response: MockResponse,
  record: UpstreamExchange,
) => {
  const reset = (): void => {
    response.destroy(new Error('reset by the mock'));
  };
  if (scenario.fault === 'silent') return;
  if (scenario.fault === 'refuse') return reset();
  await wait(scenario.headerDelayMs);
  const { status, headers, steps } = upstreamReply(scenario, request.method ?? 'GET', request.headers);
  if (record.closedAt !== undefined) return;
  response.writeHead(status, headers);
  if (scenario.fault === 'hang') return;
  const send = async ({ chunk, pauseMs }: { chunk: Buffer; pauseMs: number }) => {
    await wait(pauseMs);
    if (record.closedAt === undefined) response.write(chunk);
  };
  const faultAt = Math.floor(scenario.faultAt * steps.length);
  await sequence(steps.slice(0, faultAt), send);
  if (scenario.fault === 'reset') return reset();
  if (scenario.fault === 'stall') await wait(2 * timeoutMs);
  await sequence(steps.slice(faultAt), send);
  if (scenario.fault === 'short') return reset();
  if (record.closedAt !== undefined) return;
  record.endedAt = performance.now();
  response.end();
};

const browserRequest = (scenario: Scenario) => ({
  target: `/mapbox${paths[scenario.kind]}?case=${scenario.index}`,
  headers: { 'accept-encoding': scenario.acceptEncoding, ...(scenario.range ? { range: scenario.range } : {}) },
});

const viaNode = (origin: string, scenario: Scenario) =>
  new Promise<Browser>((resolve) => {
    const browser: Browser = { headers: [], chunks: [], ended: false };
    const { target, headers } = browserRequest(scenario);
    const finish = () => {
      clearTimeout(timer);
      resolve(browser);
    };
    const outgoing = http.request(
      `${origin}${target}`,
      { agent: false, method: scenario.method, headers },
      (response) => {
        Object.assign(browser, {
          status: response.statusCode,
          headers: response.rawHeaders,
          encoding: response.headers['content-encoding'],
        });
        response
          .on('data', (chunk: Buffer) => browser.chunks.push(chunk))
          .on('end', () => {
            browser.ended = true;
          })
          .on('error', ignore)
          .on('close', finish);
        response.pause();
        setTimeout(() => response.resume(), scenario.readerPauseMs);
      },
    );
    const timer = setTimeout(() => {
      browser.abortedAt = performance.now();
      outgoing.destroy();
      finish();
    }, scenario.abortAfterMs ?? maximumTimerMs);
    outgoing.on('error', finish).end();
  });

const viaWeb = async (handler: MapboxHandler, scenario: Scenario) => {
  const browser: Browser = { headers: [], chunks: [], ended: false };
  const { target, headers } = browserRequest(scenario);
  const controller = new AbortController();
  const abort = () => {
    browser.abortedAt ??= performance.now();
    controller.abort();
  };
  const reads = { count: 0 };
  const incoming = onHeaderRead(
    appRequest(target, { method: scenario.method, headers, signal: controller.signal }),
    () => {
      reads.count += 1;
      if (reads.count === scenario.abortOnHeaderRead) abort();
    },
  );
  const timer = scenario.abortAfterMs === undefined ? undefined : setTimeout(abort, scenario.abortAfterMs);
  const response = await handler.handleRequest(incoming);
  if (controller.signal.aborted) return browser;
  Object.assign(browser, {
    status: response.status,
    headers: [...response.headers].flat(),
    encoding: response.headers.get('content-encoding') ?? undefined,
  });
  const reader = response.body?.getReader();
  controller.signal.addEventListener('abort', () => reader?.cancel().catch(ignore));
  await wait(scenario.readerPauseMs);
  const drain = async (): Promise<boolean> => {
    const chunk = await reader?.read();
    if (!chunk || chunk.done) return !controller.signal.aborted;
    browser.chunks.push(Buffer.from(chunk.value));
    return drain();
  };
  browser.ended = await drain().catch(() => false);
  clearTimeout(timer);
  return browser;
};

const failsOnPurpose = (scenario: Scenario) =>
  !['none', 'slow', 'lengthless'].includes(scenario.fault) ||
  ['throw', 'refuse', 'lateThrow'].includes(scenario.authorize) ||
  scenario.status === 302 ||
  scenario.encoding === 'junk' ||
  leaks(scenario.plain) ||
  endsInTokenPrefix(scenario.plain);

const leftEarly = (scenario: Scenario) =>
  scenario.abortAfterMs !== undefined ||
  scenario.abortOnHeaderRead !== undefined ||
  scenario.readerPauseMs > 4 * timeoutMs;

const verdict = async (scenario: Scenario, browser: Browser, observed: Observed) => {
  const raw = Buffer.concat(browser.chunks);
  const body = await decodeBody(raw, browser.encoding);
  const [first] = observed.events;
  const event = first?.event;
  const aborted = browser.abortedAt !== undefined;
  const complete = browser.ended && !aborted;
  const window = browser.status === 206 ? rangeOf(scenario.range, scenario.expected.length) : undefined;
  const expected =
    scenario.method === 'GET' && [200, 206, 404, 500].includes(browser.status ?? 0)
      ? within(scenario.expected, window)
      : Buffer.alloc(0);
  const abortedAt = browser.abortedAt ?? Number.POSITIVE_INFINITY;
  const failures = violated({
    'one event per request': observed.events.length === (observed.arrived ? 1 : 0),
    'no token in the response headers': !leaks(browser.headers.join('\n')),
    'no token in the response body': !leaks(raw) && !leaks(body),
    'no token in the event': !leaks(inspect({ ...event, request: undefined }, { depth: 8, showHidden: true })),
    'the event has the status the browser got':
      event === undefined || !('status' in event) || browser.status === undefined || event.status === browser.status,
    'completed only for complete bodies, with exact bytes':
      event?.type !== 'completed' || aborted || (complete && event.bytes === raw.length && body.equals(expected)),
    'cancelled only when the browser left': event?.type !== 'cancelled' || leftEarly(scenario),
    'clean exchanges complete': failsOnPurpose(scenario) || leftEarly(scenario) || event?.type === 'completed',
    'the event follows an abort promptly': first === undefined || first.at <= abortedAt + timeoutMs,
    'an abort cancels Mapbox promptly': observed.upstream.every(
      ({ endedAt = Number.POSITIVE_INFINITY, closedAt = Number.POSITIVE_INFINITY }) =>
        endedAt <= abortedAt || closedAt <= abortedAt + timeoutMs,
    ),
  });
  return failures.length === 0
    ? []
    : [
        {
          case: scenario.index,
          failures,
          scenario: { ...scenario, plain: `${scenario.plain.length} bytes`, expected: undefined },
          browser: { ...browser, chunks: `${raw.length} bytes` },
          upstream: observed.upstream,
          events: observed.events.map(({ event: { request: _request, ...rest } }) => rest),
        },
      ];
};

describe('handler properties', () => {
  it('answers every request once, never leaks the token and cancels Mapbox when the browser leaves', async (context) => {
    const resources = () => process.getActiveResourcesInfo().sort().join();
    const baseline = resources();
    const runs = indices.map(
      (index): Run => ({
        scenario: scenarioFor(index),
        observed: { arrived: false, events: [], upstream: [] },
      }),
    );
    const runOf = (url: string | undefined) =>
      runs[Number(new URL(url ?? '/', 'http://mock').searchParams.get('case'))] ?? assert.fail(`no case in ${url}`);
    const sockets = new Set<Socket>();
    const onUpstream = (request: IncomingMessage | http2.Http2ServerRequest, response: MockResponse) => {
      const { scenario, observed } = runOf(request.url);
      const record: UpstreamExchange = {};
      observed.upstream.push(record);
      ('stream' in request ? request.stream : response).on('close', () => {
        record.closedAt = performance.now();
      });
      void answerUpstream(scenario, request, response, record);
    };
    const endpointFor = async (multiplexed: boolean) => {
      const upstream = multiplexed ? http2.createServer(onUpstream) : http.createServer(onUpstream);
      upstream.on('connection', (socket: Socket) => sockets.add(socket.on('error', ignore)));
      const handler = createMapboxHandler({
        accessToken: REAL_TOKEN,
        upstream: `http://127.0.0.1:${await listenOn(upstream)}`,
        http2: multiplexed,
        timeoutMs,
        requireSku: false,
        allow: [() => true],
        authorize: (request) => authorizers[runOf(`/?${request.query}`).scenario.authorize](),
        onEvent: (event) => {
          const { scenario, observed } = runOf(`/?${event.request?.query}`);
          observed.events.push({ event, at: performance.now() });
          if (scenario.onEventThrows) throw new Error('onEvent failed');
        },
      });
      const browser = http.createServer((request, response) => {
        runOf(request.url).observed.arrived = true;
        handler.middleware(request, response);
      });
      return { handler, upstream, browser, origin: `http://127.0.0.1:${await listenOn(browser)}` };
    };
    const endpoints = await Promise.all([endpointFor(false), endpointFor(true)]);
    const release = () => {
      sockets.forEach((socket) => {
        socket.destroy();
      });
      endpoints.forEach(({ browser }) => {
        browser.closeAllConnections();
      });
      return Promise.all(endpoints.flatMap(({ upstream, browser }) => [closeServer(upstream), closeServer(browser)]));
    };
    context.after(release);
    const [plain, multiplexed] = endpoints;
    const run = async ({ scenario, observed }: Run) => {
      const { handler, origin } = scenario.http2 ? multiplexed : plain;
      if (scenario.adapter === 'web') observed.arrived = true;
      const browser = scenario.adapter === 'web' ? await viaWeb(handler, scenario) : await viaNode(origin, scenario);
      await until(() => observed.events.length > 0, 10 * timeoutMs).catch(ignore);
      return { scenario, browser, observed };
    };
    const outcomes = await inParallel(runs, run);
    await wait(timeoutMs);
    const failures = await Promise.all(
      outcomes.map(({ scenario, browser, observed }) => verdict(scenario, browser, observed)),
    );
    await release();
    await until(() => resources() === baseline, 10 * timeoutMs).catch(ignore);
    holds([...failures.flat(), ...(resources() === baseline ? [] : [{ leaked: process.getActiveResourcesInfo() }])]);
  });
});
