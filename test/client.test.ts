import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, it, mock, type TestContext } from 'node:test';
import {
  type ClientTokenResponse,
  secureMapbox as createSecureMapbox,
  type MapboxGlNamespace,
  PLACEHOLDER_TOKEN,
  type RequestParameters,
  type SecureMapbox,
  type SecureMapboxOptions,
  SKU_HEADER,
  TOKEN_HEADER,
} from '../src/client/index.ts';
import { createClientTokens } from '../src/index.ts';
import { rejectOnAbort } from '../src/shared.ts';
import { ignore, sequence, wait } from './helpers.ts';

const created: SecureMapbox[] = [];
const secureMapbox = (...options: Parameters<typeof createSecureMapbox>) => {
  const secure = createSecureMapbox(...options);
  created.push(secure);
  return secure;
};

beforeEach(() => {
  isolation.tests += 1;
  isolation.base = `https://app.example.com/mapbox-${isolation.tests}`;
  mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  mock.method(console, 'warn', ignore);
});
afterEach(() => {
  created.splice(0).forEach((secure) => {
    secure.stop();
  });
  mock.restoreAll();
});

const fakeMapboxgl = () => {
  const config = {
    apiUrl: 'https://api.mapbox.com',
    accessToken: null as string | null,
    draco: '/mapbox-gl-js/draco_decoder_gltf_v1.5.6.wasm',
    meshopt: '/mapbox-gl-js/meshopt_base_v1.2.wasm',
    buildingGen: '/mapbox-gl-js/building-gen/building_gen_v1.2.6.wasm',
  };
  const namespace = {
    version: '3.36.0',
    get accessToken() {
      return config.accessToken;
    },
    set accessToken(value) {
      config.accessToken = value ?? null;
    },
    get baseApiUrl() {
      return config.apiUrl;
    },
    set baseApiUrl(value) {
      config.apiUrl = value ?? '';
    },
    get dracoUrl() {
      return new URL(config.draco, config.apiUrl).href;
    },
    set dracoUrl(value: string) {
      config.draco = value;
    },
    get meshoptUrl() {
      return new URL(config.meshopt, config.apiUrl).href;
    },
    set meshoptUrl(value: string) {
      config.meshopt = value;
    },
    get buildingGenUrl() {
      return new URL(config.buildingGen, config.apiUrl).href;
    },
    set buildingGenUrl(value: string) {
      config.buildingGen = value;
    },
  } satisfies MapboxGlNamespace;
  return { mapboxgl: namespace, config };
};

const tokenExpiringAt = (expiresAtMs: number, suffix = '1', issuedAtMs = Date.now()) =>
  `pk.${Buffer.from(JSON.stringify({ sub: 'user', typ: 'mbs1', iat: Math.floor(issuedAtMs / 1000), exp: Math.floor(expiresAtMs / 1000) })).toString('base64url')}.signature${suffix}`;

const isolation = { tests: 0, base: '' };
const flush = () => new Promise(setImmediate);

const secureWith = (
  options: SecureMapboxOptions = {},
  mapboxgl: MapboxGlNamespace = fakeMapboxgl().mapboxgl,
): SecureMapbox => secureMapbox(mapboxgl, { baseUrl: isolation.base, ...options });

const countedGetToken = (answer: (call: number, request: { signal: AbortSignal }) => Promise<ClientTokenResponse>) => {
  const counter = { calls: 0 };
  const getToken = (request: { signal: AbortSignal }) => {
    counter.calls += 1;
    return counter.calls > 1_000
      ? Promise.reject(new Error('getToken() was called more than 1,000 times'))
      : answer(counter.calls, request);
  };
  return { counter, getToken };
};

const answerAfter = <Value>(value: Value, milliseconds: number) => wait(milliseconds).then(() => value);

const forever = () => new Promise<never>(ignore);

const answeredByHand = () => {
  const answers: PromiseWithResolvers<ClientTokenResponse>[] = [];
  const signals: AbortSignal[] = [];
  const getToken = ({ signal }: { signal: AbortSignal }) => {
    signals.push(signal);
    const answer = Promise.withResolvers<ClientTokenResponse>();
    answers.push(answer);
    return answer.promise;
  };
  return { answers, signals, getToken };
};

const tokenOf = (parameters?: RequestParameters) => parameters?.headers?.[TOKEN_HEADER];

const tileUrl = (sku = '101abcdefghij', column = 2, base = isolation.base) =>
  `${base}/v4/mapbox.mapbox-streets-v8/1/${column}/3.vector.pbf?sku=${sku}`;

const untokenedTile = (): RequestParameters => ({
  url: tileUrl().replace(/\?.*/, ''),
  headers: { [SKU_HEADER]: '101abcdefghij' },
});

const glTileUrl = (...tile: Parameters<typeof tileUrl>) => `${tileUrl(...tile)}&access_token=${PLACEHOLDER_TOKEN}`;

const useFakeClock = (context: TestContext, now = 1_700_000_000_000) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  context.mock.method(performance, 'now', () => Date.now());
};

const useDeviceClock = (context: TestContext) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
  context.mock.method(Date, 'now', () => clock.wall);
  context.mock.method(performance, 'now', () => clock.monotonic);
  return clock;
};

const advanceSeconds = (context: TestContext, seconds: number, stepMs = 1_000) =>
  sequence(Array.from({ length: Math.ceil((seconds * 1_000) / stepMs) }), async () => {
    context.mock.timers.tick(stepMs);
    await flush();
  });

const assertRefreshesAtThreeQuarters = async (
  context: TestContext,
  counter: { calls: number },
  lifetimeMs = 600_000,
) => {
  context.mock.timers.tick(lifetimeMs * 0.75 - 1_000);
  await flush();
  assert.equal(counter.calls, 1, 'not refreshed before 75% of the lifetime');
  context.mock.timers.tick(2_000);
  await flush();
  assert.equal(counter.calls, 2, 'refreshed at 75% of the lifetime');
};

const stubGlobal = <Value>(context: TestContext, name: string, value: Value) => {
  Object.defineProperty(globalThis, name, { value, configurable: true });
  context.after(() => Reflect.deleteProperty(globalThis, name));
  return value;
};

const settled = <Value>(pending: Value | Promise<Value>) => {
  const outcome: { value?: Value } = {};
  void Promise.resolve(pending).then((value) => {
    outcome.value = value;
  });
  return outcome;
};

const promptly = <Value>(pending: Value | Promise<Value>) =>
  Promise.race([
    pending,
    flush().then(() => assert.fail('still waiting, and the mocked clock will not move on its own')),
  ]);

const recordReports = (
  context: TestContext,
  respond = (_reports: string[]): Promise<Response> | Response => new Response(null, { status: 200 }),
) => {
  const reports: string[] = [];
  context.mock.method(globalThis, 'fetch', async (url: string) => {
    reports.push(url);
    return respond(reports);
  });
  return reports;
};

describe('secureMapbox in cookie mode', () => {
  it('points GL JS at the endpoint with the placeholder token and keeps decoders on the CDN', async () => {
    const { mapboxgl, config } = fakeMapboxgl();
    mapboxgl.accessToken = 'pk.left-over-real-token';
    const secure = secureMapbox(mapboxgl, { baseUrl: `${isolation.base}/` });
    await secure.ready;
    assert.deepEqual(
      [secure.baseUrl, config.apiUrl, config.accessToken],
      [isolation.base, isolation.base, PLACEHOLDER_TOKEN],
    );
    assert.equal(mapboxgl.dracoUrl, 'https://api.mapbox.com/mapbox-gl-js/draco_decoder_gltf_v1.5.6.wasm');
    assert.equal(mapboxgl.buildingGenUrl, 'https://api.mapbox.com/mapbox-gl-js/building-gen/building_gen_v1.2.6.wasm');
  });

  it('leaves self-hosted decoders alone and can keep them on your origin', () => {
    const custom = fakeMapboxgl();
    custom.mapboxgl.dracoUrl = 'https://cdn.example.com/draco.wasm';
    secureWith({}, custom.mapboxgl);
    assert.equal(custom.mapboxgl.dracoUrl, 'https://cdn.example.com/draco.wasm');
    const sameOrigin = fakeMapboxgl();
    secureWith({ staticAssetsOrigin: false }, sameOrigin.mapboxgl);
    assert.equal(sameOrigin.mapboxgl.dracoUrl, 'https://app.example.com/mapbox-gl-js/draco_decoder_gltf_v1.5.6.wasm');
  });

  it('moves sku and token out of endpoint URLs only, so tile URLs stay cacheable', () => {
    const secure = secureWith();
    assert.deepEqual(
      [
        `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?language=en&sku=101abcdefghij&access_token=${PLACEHOLDER_TOKEN}`,
        `${isolation.base}/styles/v1/mapbox/streets-v12?access_token=${PLACEHOLDER_TOKEN}`,
        'https://tiles.example.com/1/2/3.png?access_token=keep&sku=keep',
        'https://app.example.com/mapboxlookalike/x?sku=1',
      ].map((url) => secure.transformRequest(url)),
      [
        {
          url: `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?language=en`,
          headers: { [SKU_HEADER]: '101abcdefghij' },
        },
        { url: `${isolation.base}/styles/v1/mapbox/streets-v12`, headers: {} },
        { url: 'https://tiles.example.com/1/2/3.png?access_token=keep&sku=keep' },
        { url: 'https://app.example.com/mapboxlookalike/x?sku=1' },
      ],
    );
  });
});

describe('secureMapbox with other GL JS builds and older browsers', () => {
  it('works in browsers without URL.parse (Safari 17, Chrome and Firefox before 126)', (context) => {
    const parse = Object.getOwnPropertyDescriptor(URL, 'parse');
    Reflect.deleteProperty(URL, 'parse');
    context.after(() => {
      if (parse) Object.defineProperty(URL, 'parse', parse);
    });
    const secure = secureWith();
    assert.deepEqual(secure.transformRequest(`${isolation.base}/styles/v1/mapbox/streets-v12`), {
      url: `${isolation.base}/styles/v1/mapbox/streets-v12`,
      headers: {},
    });
  });

  it('configures the mapbox-gl/esm module through its setters', () => {
    const calls: string[] = [];
    const draco = { url: 'https://app.example.com/mapbox-gl-js/draco.wasm' };
    secureWith(
      {},
      {
        version: '3.36.0',
        setAccessToken: (token: string) => calls.push(token === PLACEHOLDER_TOKEN ? 'placeholder token' : token),
        setBaseApiUrl: (url: string) => calls.push(url),
        getDracoUrl: () => draco.url,
        setDracoUrl: (url: string) => {
          draco.url = url;
        },
      },
    );
    assert.deepEqual(calls, [isolation.base, 'placeholder token']);
    assert.equal(draco.url, 'https://api.mapbox.com/mapbox-gl-js/draco.wasm');
  });

  it("unwraps a module's default export, and refuses an object it cannot configure", () => {
    const { mapboxgl, config } = fakeMapboxgl();
    secureWith({}, { default: mapboxgl });
    assert.deepEqual([config.apiUrl, config.accessToken], [isolation.base, PLACEHOLDER_TOKEN]);
    const inert = {
      version: '3.36.0',
      get accessToken() {
        return null;
      },
      set accessToken(_value) {},
      get baseApiUrl() {
        return 'https://api.mapbox.com';
      },
      set baseApiUrl(_value) {},
    };
    assert.throws(() => secureWith({}, inert), /could not configure Mapbox GL JS/);
  });
});

describe('secureMapbox edge cases', () => {
  it('leaves raster-array URLs intact, because GL JS replaces their headers with a Range header', () => {
    const secure = secureWith();
    const url = `${isolation.base}/rasterarrays/v1/mapbox.gfs-winds/1/2/3.mrt?sku=101abcdefghij&access_token=${PLACEHOLDER_TOKEN}`;
    assert.deepEqual(secure.transformRequest(url), { url });
  });

  it('explains itself when run outside the browser', () => {
    assert.throws(
      () => secureMapbox(fakeMapboxgl().mapboxgl),
      /ran outside the browser \(during server rendering\?\); call it in the browser, for example in useEffect/,
    );
  });

  it('holds tile requests during a token outage and releases them all with the next token', async (context) => {
    useFakeClock(context);
    const state = { failing: true };
    const { counter, getToken } = countedGetToken(async () => {
      if (state.failing) throw new Error('offline');
      return 'pk.recovered.signature';
    });
    const secure = secureWith({ getToken });
    await assert.rejects(secure.ready);
    const pending = Promise.all(Array.from({ length: 20 }, () => secure.transformRequest(tileUrl())));
    await flush();
    assert.equal(counter.calls, 1, 'tile requests wait for the scheduled retry instead of each retrying');
    context.mock.timers.tick(2_000);
    await flush();
    assert.equal(counter.calls, 2, 'one retry after the backoff');
    state.failing = false;
    context.mock.timers.tick(4_000);
    const released = await promptly(pending);
    assert.equal(counter.calls, 3);
    assert.deepEqual(new Set(released.map(tokenOf)), new Set(['pk.recovered.signature']));
    secure.stop();
  });

  it('stops retrying in the background once the token has expired and no map is waiting', async (context) => {
    useFakeClock(context);
    const state = { failing: false };
    const { counter, getToken } = countedGetToken(async () => {
      if (state.failing) throw new Error('signed out');
      return tokenExpiringAt(Date.now() + 60_000);
    });
    secureWith({ getToken });
    await flush();
    state.failing = true;
    await advanceSeconds(context, 300, 5_000);
    const settled = counter.calls;
    await advanceSeconds(context, 300, 5_000);
    assert.ok(settled <= 8, `retried ${settled - 1} times before expiry`);
    assert.equal(counter.calls, settled, 'no polling after expiry while nothing needs a token');
  });
});

describe('map-session reporting', () => {
  it('reports each GL JS map session until Mapbox accepts it, retrying at most every two seconds', async (context) => {
    const statuses = [503, 401, 200, 200];
    const reports = recordReports(context, () => new Response(null, { status: statuses.shift() ?? 200 }));
    useFakeClock(context, Date.now());
    const secure = secureWith();
    const load = async (sessionSku: string, columns: number[], afterMs = 0) => {
      context.mock.timers.tick(afterMs);
      await Promise.all(columns.map((column) => secure.transformRequest(glTileUrl(sessionSku, column))));
      await flush();
    };
    await load('101retryfirst', [1]);
    await load('101retryfirst', [2, 3, 4], 1_999);
    await load('101retryfirst', [5], 1);
    await load('101retryfirst', [6], 2_000);
    await load('101retryfirst', [7, 8], 60_000);
    await load('101retrysecnd', [1, 2]);
    await load('101retrysecnd', [3], 60_000);
    const report = (sessionSku: string) => `${isolation.base}/map-sessions/v1?sku=${sessionSku}`;
    assert.deepEqual(reports, [
      report('101retryfirst'),
      report('101retryfirst'),
      report('101retryfirst'),
      report('101retrysecnd'),
    ]);
  });

  it('keeps working where fetch is missing, as in jsdom, counting the report as failed', async () => {
    const original = globalThis.fetch;
    Reflect.deleteProperty(globalThis, 'fetch');
    try {
      const secure = secureWith();
      const sent = secure.transformRequest(glTileUrl('101nofetch'));
      assert.equal(typeof sent, 'object');
      await flush();
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('map-session reports in flight', () => {
  it('never reports a session again while its report is still on the way', async (context) => {
    const first = Promise.withResolvers<Response>();
    const reports = recordReports(context, (sent) =>
      sent.length === 1 ? first.promise : new Response(null, { status: 200 }),
    );
    useFakeClock(context, Date.now());
    const secure = secureWith();
    const tile = (column: number) => glTileUrl('101inflight01', column);
    await secure.transformRequest(tile(1));
    context.mock.timers.tick(6_000);
    await secure.transformRequest(tile(2));
    assert.equal(reports.length, 1, 'no second report while the first is pending');
    first.resolve(new Response(null, { status: 503 }));
    await flush();
    await secure.transformRequest(tile(3));
    context.mock.timers.tick(2_000);
    await secure.transformRequest(tile(4));
    await flush();
    assert.equal(reports.length, 2, 'a failed report is retried two seconds later');
  });
});

describe('map-session reports across instances', () => {
  it('reports a map session once even when the map moves to a new instance after logout and login', async (context) => {
    const reports = recordReports(context);
    const tile = (sessionBase: string) => glTileUrl('101sharedsku1', 2, sessionBase);
    const first = secureWith();
    await first.transformRequest(tile(isolation.base));
    await flush();
    first.stop();
    const second = secureWith();
    await second.transformRequest(tile(isolation.base));
    const elsewhere = 'https://app.example.com/other-mapbox';
    const third = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: elsewhere });
    await third.transformRequest(tile(elsewhere));
    await flush();
    assert.deepEqual(reports, [
      `${isolation.base}/map-sessions/v1?sku=101sharedsku1`,
      `${elsewhere}/map-sessions/v1?sku=101sharedsku1`,
    ]);
  });
});

describe('map-session reports and the device clock', () => {
  it('retries a failed report on time even if the device clock was set back', async (context) => {
    const clock = useDeviceClock(context);
    const reports = recordReports(context, (sent) => new Response(null, { status: sent.length === 1 ? 503 : 200 }));
    const secure = secureWith();
    const tile = (column: number) => glTileUrl('101clockback1', column);
    await secure.transformRequest(tile(1));
    await flush();
    clock.wall -= 3_600_000;
    clock.monotonic += 2_000;
    await secure.transformRequest(tile(2));
    await flush();
    assert.equal(reports.length, 2);
  });
});

describe('secureMapbox in token mode', () => {
  it('fetches a token before maps are created and sends it as a header', async () => {
    const { mapboxgl, config } = fakeMapboxgl();
    const token = tokenExpiringAt(Date.now() + 900_000);
    const secure = secureWith({ getToken: async () => ({ token, expiresAt: Date.now() + 900_000 }) }, mapboxgl);
    await secure.ready;
    assert.equal(
      config.accessToken,
      PLACEHOLDER_TOKEN,
      'GL JS never sees the per-user token, so its links cannot leak it',
    );
    assert.deepEqual(
      [
        secure.transformRequest(`${isolation.base}/styles/v1/mapbox/streets-v12?access_token=${PLACEHOLDER_TOKEN}`),
        secure.transformRequest(
          `${isolation.base}/rasterarrays/v1/mapbox.gfs-winds/1/2/3.mrt?sku=101abcdefghij&access_token=${PLACEHOLDER_TOKEN}`,
        ),
      ],
      [
        { url: `${isolation.base}/styles/v1/mapbox/streets-v12`, headers: { [TOKEN_HEADER]: token } },
        { url: `${isolation.base}/rasterarrays/v1/mapbox.gfs-winds/1/2/3.mrt?sku=101abcdefghij&access_token=${token}` },
      ],
    );
    secure.stop();
    assert.deepEqual(secure.transformRequest(`${isolation.base}/styles/v1/mapbox/streets-v12`), {
      url: `${isolation.base}/styles/v1/mapbox/streets-v12`,
      headers: {},
    });
  });

  it('sends the token only to the endpoint itself, however a URL is spelled', async () => {
    const token = 'pk.user.signature';
    const secure = secureWith({ getToken: async () => token });
    await secure.ready;
    const elsewhere = [
      `${isolation.base}/../redirect?to=https://evil.example.com`,
      `${isolation.base}/%2e%2e/redirect`,
      `${isolation.base}/.%2E/redirect`,
      'https://app.example.com/mapboxlookalike/styles',
      'https://app.example.com.evil.example.com/mapbox/styles/v1/mapbox/streets-v12',
      'http://app.example.com/mapbox/styles/v1/mapbox/streets-v12',
    ];
    assert.deepEqual(
      elsewhere.map((url) => secure.transformRequest(url)),
      elsewhere.map((url) => ({ url })),
    );
    assert.deepEqual(secure.transformRequest(`${isolation.base}/styles/v1/mapbox/../mapbox/streets-v12`), {
      url: `${isolation.base}/styles/v1/mapbox/streets-v12`,
      headers: { [TOKEN_HEADER]: token },
    });
  });

  it('refreshes short-lived tokens at most once every half lifetime', async (context) => {
    useFakeClock(context);
    const { counter, getToken } = countedGetToken(async (call) => tokenExpiringAt(Date.now() + 20_000, String(call)));
    const secure = secureWith({ getToken });
    await secure.ready;
    await advanceSeconds(context, 60);
    assert.equal(counter.calls, 7, 'every 10 seconds for a 20-second token, not every second');
    secure.stop();
    await secure.refreshToken();
    assert.equal(counter.calls, 7, 'nothing is fetched after stop()');
  });

  it('waits patiently with long-lived tokens instead of overflowing the timer', async () => {
    const { counter, getToken } = countedGetToken(async () => tokenExpiringAt(Date.now() + 45 * 86_400_000));
    const secure = secureWith({ getToken });
    await secure.ready;
    await wait(100);
    assert.equal(counter.calls, 1);
    secure.stop();
  });

  it('refreshes before expiry, backs off on failure and stops cleanly', async (context) => {
    useFakeClock(context);
    const state = { failing: false, errors: 0 };
    const { counter, getToken } = countedGetToken(async (call) => {
      if (state.failing) throw new Error('offline');
      return tokenExpiringAt(Date.now() + 600_000, String(call));
    });
    const secure = secureWith({
      onTokenError: () => {
        state.errors += 1;
      },
      getToken,
    });
    await secure.ready;
    await assertRefreshesAtThreeQuarters(context, counter);
    const style = await secure.transformRequest(`${isolation.base}/styles/v1/mapbox/streets-v12`);
    assert.deepEqual([counter.calls, tokenOf(style)?.endsWith('signature2')], [2, true]);
    state.failing = true;
    context.mock.timers.tick(451_000);
    await flush();
    context.mock.timers.tick(2_000);
    await flush();
    assert.deepEqual([counter.calls, state.errors], [4, 2]);
    secure.stop();
    context.mock.timers.tick(600_000);
    await flush();
    assert.equal(counter.calls, 4);
  });

  it('waits for a fresh token when the tab slept past expiry', async (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const { getToken } = countedGetToken(async (call) => ({
      token: `pk.token${call}.signature`,
      expiresAt: Date.now() + 60_000,
    }));
    const secure = secureWith({ getToken });
    await secure.ready;
    context.mock.timers.tick(120_000);
    const pending = secure.transformRequest(tileUrl());
    assert.ok(pending instanceof Promise);
    assert.equal(tokenOf(await pending), 'pk.token2.signature');
    secure.stop();
  });

  it('accepts expiresAt as an ISO date for tokens it cannot read', async (context) => {
    useFakeClock(context);
    const { counter, getToken } = countedGetToken(async (call) => ({
      token: `pk.opaque${call}.signature`,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }));
    const secure = secureWith({ getToken });
    await secure.ready;
    await assertRefreshesAtThreeQuarters(context, counter);
    secure.stop();
  });

  it('times refreshes by the token lifetime, whatever the browser clock says', async (context) => {
    useFakeClock(context);
    const serverAhead = 3_600_000;
    const { counter, getToken } = countedGetToken(async (call) => {
      const serverNow = Date.now() + serverAhead;
      return tokenExpiringAt(serverNow + 600_000, String(call), serverNow);
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    await assertRefreshesAtThreeQuarters(context, counter);
    secure.stop();
  });

  it('reports a map session only once a token exists to authorize it', async (context) => {
    const reports: (string | undefined)[] = [];
    context.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
      reports.push(new Headers(init?.headers).get(TOKEN_HEADER) ?? undefined);
      return new Response(null, { status: 200 });
    });
    const state: { failing: boolean; issued?: string } = { failing: true };
    const secure = secureWith({
      getToken: async () => {
        if (state.failing) throw new Error('offline');
        state.issued = tokenExpiringAt(Date.now() + 600_000);
        return state.issued;
      },
    });
    await assert.rejects(secure.ready);
    const tile = tileUrl('101tokenfirst');
    const waiting = secure.transformRequest(tile);
    await flush();
    assert.deepEqual(reports, []);
    state.failing = false;
    await secure.refreshToken();
    await promptly(waiting);
    await secure.transformRequest(tile);
    await flush();
    assert.deepEqual(reports, [state.issued]);
    secure.stop();
  });

  it('refreshes as soon as a tab that slept near expiry becomes visible again', async (context) => {
    useFakeClock(context);
    const page = stubGlobal(context, 'document', Object.assign(new EventTarget(), { visibilityState: 'hidden' }));
    const { counter, getToken } = countedGetToken(async (call) => tokenExpiringAt(Date.now() + 600_000, String(call)));
    const secure = secureWith({ getToken });
    await secure.ready;
    context.mock.timers.setTime(Date.now() + 570_000);
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    await flush();
    assert.equal(counter.calls, 2);
    secure.stop();
  });

  it('never reports a map session with an expired token', async (context) => {
    useFakeClock(context);
    const reports = recordReports(context);
    const state = { failing: false };
    const secure = secureWith({
      getToken: async () => {
        if (state.failing) throw new Error('offline');
        return tokenExpiringAt(Date.now() + 60_000);
      },
    });
    await secure.ready;
    state.failing = true;
    await advanceSeconds(context, 120, 5_000);
    const tile = tileUrl('101expiredtk1');
    const waiting = secure.transformRequest(tile);
    await flush();
    assert.deepEqual(reports, []);
    state.failing = false;
    await secure.refreshToken();
    await promptly(waiting);
    await secure.transformRequest(tile);
    await flush();
    assert.equal(reports.length, 1);
    secure.stop();
  });

  it('surfaces failures through ready and refuses secret-looking tokens', async () => {
    const failing = secureWith({
      getToken: async () => {
        throw new Error('not signed in');
      },
    });
    const secret = secureWith({ getToken: async () => 'sk.nope' });
    await assert.rejects(failing.ready, /not signed in/);
    await assert.rejects(secret.ready, /secret or temporary token/);
    failing.stop();
    secret.stop();
  });
});

describe('secureMapbox recovery and validation', () => {
  it('keeps a late answer once a refresh is due, instead of asking again and again', async (context) => {
    useFakeClock(context);
    const { getToken } = countedGetToken((call) => {
      const token = tokenExpiringAt(Date.now() + 60_000, String(call));
      if (call === 1) return Promise.resolve(token);
      return answerAfter(token, 16_000);
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    await advanceSeconds(context, 47);
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(tokenOf(sent)), /\.signature2$/);
    secure.stop();
  });

  it('fetches a fresh token when refreshToken() is called during a refresh already under way', async (context) => {
    useFakeClock(context);
    const plan = { current: 'free' };
    const { counter, getToken } = countedGetToken((call) => {
      const token = tokenExpiringAt(Date.now() + 900_000, `${call}${plan.current}`);
      return answerAfter(token, 1_000);
    });
    const secure = secureWith({ getToken });
    await advanceSeconds(context, 1, 500);
    await secure.ready;
    const scheduled = secure.refreshToken();
    await advanceSeconds(context, 0.5, 500);
    plan.current = 'pro';
    const requested = secure.refreshToken();
    await advanceSeconds(context, 3, 500);
    await Promise.all([scheduled, requested]);
    assert.equal(counter.calls, 3);
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(tokenOf(sent)), /\.signature3pro$/);
    secure.stop();
  });

  it('uses a late answer after its own refreshToken() call failed, instead of asking again and again', async (context) => {
    useFakeClock(context);
    const { counter, getToken } = countedGetToken((call) => {
      const token = tokenExpiringAt(Date.now() + 900_000, String(call));
      if (call === 1) return Promise.resolve(token);
      return answerAfter(token, 16_000);
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    void secure.refreshToken().catch(ignore);
    await advanceSeconds(context, 60);
    assert.equal(counter.calls, 2);
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(tokenOf(sent)), /\.signature2$/);
    secure.stop();
  });

  it('reports an unusable token from a retry at once, even while an older call still hangs', async (context) => {
    useFakeClock(context);
    const errors: unknown[] = [];
    const { counter, getToken } = countedGetToken((call) =>
      call === 1 ? forever() : Promise.resolve('sk.secret.token'),
    );
    const secure = secureWith({
      onTokenError: (error) => errors.push(error),
      getToken,
    });
    secure.ready.catch(ignore);
    void Promise.resolve(secure.transformRequest(tileUrl())).catch(ignore);
    await advanceSeconds(context, 18);
    assert.equal(counter.calls, 2);
    assert.match(String(errors.at(-1)), /secret or temporary token/);
    secure.stop();
  });

  it('keeps serving the current token while the token endpoint hangs, once an attempt has failed', async (context) => {
    const clock = useDeviceClock(context);
    const { counter, getToken } = countedGetToken((call, { signal }) => {
      if (call === 1) return Promise.resolve(tokenExpiringAt(clock.wall + 900_000, 'good', clock.wall));
      return rejectOnAbort(signal);
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    const seconds = (count: number) =>
      sequence(
        Array.from({ length: count }, (_, second) => second),
        async () => {
          Object.assign(clock, { wall: clock.wall + 1_000, monotonic: clock.monotonic + 1_000 });
          context.mock.timers.tick(1_000);
          await flush();
        },
      );
    clock.wall += 5_000;
    const first = settled(secure.transformRequest(tileUrl()));
    await seconds(16);
    assert.ok(first.value, 'served once the first attempt failed');
    await seconds(3);
    assert.equal(counter.calls, 3, 'a retry is running and hanging');
    const second = settled(secure.transformRequest(tileUrl()));
    await flush();
    assert.match(String(tokenOf(second.value)), /\.signaturegood$/);
    secure.stop();
  });

  it('ignores an onTokenError that rejects, as it ignores one that throws', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const reports = { count: 0 };
    try {
      const secure = secureWith({
        onTokenError: async () => {
          reports.count += 1;
          throw new Error('error tracker down');
        },
        getToken: async () => {
          throw new Error('token endpoint down');
        },
      });
      secure.ready.catch(ignore);
      void secure.transformRequest(tileUrl());
      await flush();
      context.mock.timers.tick(2_000);
      await flush();
      await flush();
      secure.stop();
      await flush();
      assert.ok(reports.count > 0, 'a background refresh failed and was reported');
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('retries within seconds when the device wakes past expiry and the first refresh fails', async (context) => {
    const clock = useDeviceClock(context);
    const { counter, getToken } = countedGetToken(async (call) => {
      if (call === 2) throw new Error('network still waking up');
      return { token: `pk.token${call}.signature`, expiresAt: Date.now() + 900_000 };
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    clock.wall += 7_200_000;
    const waiting = settled(secure.transformRequest(tileUrl()));
    await flush();
    assert.equal(counter.calls, 2);
    context.mock.timers.tick(2_000);
    await flush();
    await flush();
    assert.equal(tokenOf(waiting.value), 'pk.token3.signature');
  });

  it('abandons a getToken call that never finishes, and tries again', async (context) => {
    useFakeClock(context);
    const signals: AbortSignal[] = [];
    const secure = secureWith({
      tokenTimeoutMs: 5_000,
      getToken: ({ signal }) => {
        signals.push(signal);
        return signals.length === 1
          ? forever()
          : Promise.resolve({ token: 'pk.token2.signature', expiresAt: Date.now() + 900_000 });
      },
    });
    const ready = assert.rejects(secure.ready, /getToken\(\) did not finish within 5000 ms/);
    const waiting = settled(secure.transformRequest(tileUrl()));
    await flush();
    context.mock.timers.tick(5_000);
    await promptly(ready);
    assert.equal(signals[0]?.aborted, true);
    context.mock.timers.tick(2_000);
    await flush();
    await flush();
    assert.equal(tokenOf(waiting.value), 'pk.token2.signature');
  });

  it('keeps at most two getToken calls open when they ignore the signal, and uses a late answer', async (context) => {
    useFakeClock(context);
    const { answers, getToken } = answeredByHand();
    const secure = secureWith({ tokenTimeoutMs: 5_000, getToken });
    const ready = assert.rejects(secure.ready, /did not finish within 5000 ms/);
    const waiting = settled(secure.transformRequest(tileUrl()));
    await advanceSeconds(context, 19);
    await promptly(ready);
    assert.equal(answers.length, 2, 'no pile-up of hung calls');
    answers[0]?.resolve({ token: 'pk.late.signature', expiresAt: Date.now() + 900_000 });
    await advanceSeconds(context, 12);
    assert.equal(tokenOf(waiting.value), 'pk.late.signature');
  });

  it('tries a fresh getToken call once hung ones have been stuck for four timeouts', async (context) => {
    useFakeClock(context);
    const { counter, getToken } = countedGetToken((call) =>
      call <= 2 ? forever() : Promise.resolve({ token: 'pk.recovered.signature', expiresAt: Date.now() + 900_000 }),
    );
    const secure = secureWith({
      tokenTimeoutMs: 5_000,
      getToken,
    });
    secure.ready.catch(ignore);
    const waiting = settled(secure.transformRequest(tileUrl()));
    await advanceSeconds(context, 60);
    assert.equal(tokenOf(waiting.value), 'pk.recovered.signature');
    assert.equal(counter.calls, 3);
  });

  it('takes a token from a newer call when an older abandoned one fails meanwhile', async (context) => {
    useFakeClock(context);
    const { answers, getToken } = answeredByHand();
    const errors: unknown[] = [];
    const secure = secureWith({ tokenTimeoutMs: 5_000, onTokenError: (error) => errors.push(error), getToken });
    secure.ready.catch(ignore);
    const waiting = settled(secure.transformRequest(tileUrl()));
    await advanceSeconds(context, 17);
    answers[0]?.reject(new Error('the old request finally failed'));
    await flush();
    answers[1]?.resolve({ token: 'pk.newer.signature', expiresAt: Date.now() + 900_000 });
    await advanceSeconds(context, 1);
    assert.equal(tokenOf(waiting.value), 'pk.newer.signature');
    assert.equal(errors.length, 1, 'only the abandoned second attempt counts as a failure');
  });

  it('cancels a pending getToken call when stopped', async () => {
    const signals: AbortSignal[] = [];
    const secure = secureWith({
      getToken: ({ signal }) => {
        signals.push(signal);
        return forever();
      },
    });
    await flush();
    secure.stop();
    assert.equal(signals[0]?.aborted, true);
    await assert.rejects(secure.ready, /stopped before the first token arrived/);
  });

  it('treats a token clock that was set back as expired once its lifetime has passed', async (context) => {
    const clock = useDeviceClock(context);
    const { getToken } = countedGetToken(async (call) => ({
      token: `pk.token${call}.signature`,
      expiresAt: Date.now() + 900_000,
    }));
    const secure = secureWith({ getToken });
    await secure.ready;
    clock.wall -= 3_600_000;
    clock.monotonic += 960_000;
    const request = await secure.transformRequest(tileUrl());
    assert.equal(tokenOf(request), 'pk.token2.signature');
  });

  it('keeps maps working, without refetching in a loop, when the device clock runs ahead of token expiry', async (context) => {
    useFakeClock(context);
    const { counter, getToken } = countedGetToken(async (call) => ({
      token: `pk.opaque${call}.signature`,
      expiresAt: Date.now() - 300_000,
    }));
    const secure = secureWith({ getToken });
    await secure.ready;
    assert.equal(tokenOf(await secure.transformRequest(tileUrl())), 'pk.opaque1.signature');
    await advanceSeconds(context, 60);
    assert.ok(counter.calls >= 3 && counter.calls <= 5, `fetched ${counter.calls} tokens in a minute`);
  });

  it('refuses tokens whose own lifetime is under 10 seconds, instead of refetching them in a loop', async (context) => {
    useFakeClock(context);
    const errors: unknown[] = [];
    const { counter, getToken } = countedGetToken(async () => tokenExpiringAt(Date.now() + 8_000));
    const secure = secureWith({
      onTokenError: (error) => errors.push(error),
      getToken,
    });
    await assert.rejects(secure.ready, /lives less than 10 seconds/);
    await sequence(
      Array.from({ length: 10 }, (_, second) => second),
      async () => {
        void secure.transformRequest(tileUrl());
        await flush();
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(counter.calls <= 3, `fetched ${counter.calls} tokens in 10 seconds`);
    assert.ok(errors.length > 0 && errors.every((error) => /lives less than 10 seconds/.test(String(error))));
  });

  it('accepts opaque tokens that merely start with "s", but still refuses secret Mapbox tokens', async () => {
    const opaque = secureWith({ getToken: async () => 'session_abc123' });
    const secrets = ['sk.eyJ1IjoieCJ9.x', 'SK.eyJ1IjoieCJ9.x', ' sk.eyJ1IjoieCJ9.x', 'tk.eyJ1IjoieCJ9.x'].map(
      (secret) => secureWith({ getToken: async () => secret }),
    );
    await opaque.ready;
    assert.equal(tokenOf(await opaque.transformRequest(tileUrl())), 'session_abc123');
    await Promise.all(secrets.map((secret) => assert.rejects(secret.ready, /secret or temporary token/)));
  });

  it('puts the token in model URLs only for GL JS versions that drop model request headers', async () => {
    const model = `${isolation.base}/models/v1/mapbox/tree.glb`;
    const transform = async (version: string) => {
      const secure = secureWith(
        { getToken: async () => 'pk.peruser.signature' },
        { ...fakeMapboxgl().mapboxgl, version },
      );
      await secure.ready;
      return [await secure.transformRequest(model, 'Model'), await secure.transformRequest(model, 'Tile')];
    };
    const [oldModel, oldOther] = await transform('3.31.0');
    const [newModel] = await transform('3.32.0');
    assert.deepEqual(oldModel, { url: `${model}?access_token=pk.peruser.signature` });
    assert.deepEqual(oldOther, { url: model, headers: { [TOKEN_HEADER]: 'pk.peruser.signature' } });
    assert.deepEqual(newModel, { url: model, headers: { [TOKEN_HEADER]: 'pk.peruser.signature' } });
  });

  it('recognizes endpoint URLs given relative to the page', async (context) => {
    stubGlobal(context, 'location', { href: 'https://app.example.com/maps/view' });
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { getToken: async () => 'pk.peruser.signature' });
    await secure.ready;
    assert.deepEqual(await secure.transformRequest('/mapbox/styles/v1/mapbox/streets-v12?sku=101abcdefghij'), {
      url: 'https://app.example.com/mapbox/styles/v1/mapbox/streets-v12',
      headers: { [SKU_HEADER]: '101abcdefghij', [TOKEN_HEADER]: 'pk.peruser.signature' },
    });
    assert.deepEqual(await secure.transformRequest('/elsewhere/data.json'), { url: '/elsewhere/data.json' });
  });

  it('keeps its retry timing when the device clock is set back during an outage', async (context) => {
    const clock = useDeviceClock(context);
    const { getToken } = countedGetToken(async (call) => {
      if (call === 1) throw new Error('offline');
      return { token: 'pk.back.signature', expiresAt: Date.now() + 900_000 };
    });
    const secure = secureWith({ getToken });
    await assert.rejects(secure.ready, /offline/);
    clock.wall -= 3_600_000;
    const waiting = settled(secure.transformRequest(tileUrl()));
    await flush();
    clock.monotonic += 2_000;
    context.mock.timers.tick(2_000);
    await flush();
    await flush();
    assert.equal(tokenOf(waiting.value), 'pk.back.signature');
  });

  it('keeps working when reading a decoder URL throws, as it does without WebAssembly', () => {
    const { mapboxgl, config } = fakeMapboxgl();
    Object.defineProperty(mapboxgl, 'meshoptUrl', {
      get: () => {
        throw new Error('WebAssembly not supported, cannot instantiate meshoptimizer');
      },
    });
    assert.doesNotThrow(() => secureWith({}, mapboxgl));
    assert.equal(config.apiUrl, isolation.base);
  });

  it('uses a token without iat for a short while when the device clock says it is nearly or already expired', async () => {
    const answers = await sequence([5_000, -60_000], async (left) => {
      const secure = secureWith({
        getToken: async () => ({ token: `pk.left${left}.signature`, expiresAt: Date.now() + left }),
      });
      await secure.ready;
      return secure.transformRequest(tileUrl());
    });
    assert.deepEqual(
      answers.map((answer) => tokenOf(answer as RequestParameters)),
      ['pk.left5000.signature', 'pk.left-60000.signature'],
    );
  });

  it('keeps serving the map when onTokenError throws', async (context) => {
    useFakeClock(context);
    const reports = { count: 0 };
    const { getToken } = countedGetToken(async (call) => {
      if (call <= 2) throw new Error('token endpoint down');
      return 'pk.fine.signature';
    });
    const secure = secureWith({
      onTokenError: () => {
        reports.count += 1;
        throw new Error('the app error handler broke');
      },
      getToken,
    });
    await assert.rejects(secure.ready, /token endpoint down/);
    context.mock.timers.tick(2_500);
    const waiting = settled(
      Promise.resolve(secure.transformRequest(tileUrl())).catch((): RequestParameters => ({ url: 'rejected' })),
    );
    await flush();
    context.mock.timers.tick(4_000);
    await flush();
    await flush();
    assert.ok(reports.count >= 1);
    assert.equal(tokenOf(waiting.value), 'pk.fine.signature');
  });

  it('reports a failed background refresh once, even if the tab becomes visible meanwhile', async (context) => {
    useFakeClock(context);
    const page = stubGlobal(context, 'document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    const answer = Promise.withResolvers<string>();
    const reports = { count: 0 };
    const { getToken } = countedGetToken((call) =>
      call === 1 ? Promise.resolve({ token: 'pk.first.signature', expiresAt: Date.now() + 60_000 }) : answer.promise,
    );
    const secure = secureWith({
      onTokenError: () => {
        reports.count += 1;
      },
      getToken,
    });
    await secure.ready;
    context.mock.timers.tick(30_000);
    await flush();
    page.dispatchEvent(new Event('visibilitychange'));
    answer.reject(new Error('token endpoint down'));
    await flush();
    await flush();
    assert.equal(reports.count, 1);
  });

  it('lets GL JS abandon a request that is waiting for a token', async () => {
    const secure = secureWith({ getToken: () => forever() });
    const controller = new AbortController();
    const waiting = settled(secure.transformRequest(tileUrl(), 'Tile', { signal: controller.signal }));
    await flush();
    assert.equal(waiting.value, undefined);
    controller.abort();
    await flush();
    assert.deepEqual(waiting.value, untokenedTile());
  });

  it('refreshes short-lived tokens early enough that map requests never wait for one', async (context) => {
    useFakeClock(context);
    const secure = secureWith({ getToken: () => answerAfter(tokenExpiringAt(Date.now() + 10_000), 2_000) });
    await flush();
    context.mock.timers.tick(2_000);
    await secure.ready;
    const waited = await sequence(
      Array.from({ length: 60 }, (_, step) => step),
      async () => {
        context.mock.timers.tick(500);
        await flush();
        return secure.transformRequest(tileUrl()) instanceof Promise;
      },
    );
    assert.equal(waited.filter(Boolean).length, 0);
  });

  it('explains an expiresAt given in seconds', async () => {
    const secure = secureWith({
      getToken: async () => ({
        token: tokenExpiringAt(Date.now() + 900_000),
        expiresAt: Math.floor(Date.now() / 1000),
      }),
    });
    await assert.rejects(secure.ready, /expiresAt in seconds; use epoch milliseconds/);
  });

  it('roots a relative baseUrl at the origin, as the server roots basePath', (context) => {
    stubGlobal(context, 'location', { href: 'https://app.example.com/maps/view' });
    assert.equal(
      secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: 'api/mapbox' }).baseUrl,
      'https://app.example.com/api/mapbox',
    );
    assert.throws(() => secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: '//' }), /`baseUrl` must be a path/);
  });

  it('never keeps more than four getToken calls open or starts two within four timeouts, and reports a fast failure as itself', async (context) => {
    useFakeClock(context);
    const hung: number[] = [];
    const errors: unknown[] = [];
    const { getToken } = countedGetToken((call) => {
      if (call === 2) return Promise.reject(new Error('HTTP 401'));
      hung.push(Date.now());
      return forever();
    });
    const secure = secureWith({ tokenTimeoutMs: 5_000, onTokenError: (error) => errors.push(error), getToken });
    secure.ready.catch(ignore);
    void secure.transformRequest(tileUrl(), 'Tile', { signal: new AbortController().signal });
    await advanceSeconds(context, 600);
    assert.equal(hung.length, 4, `calls started at ${hung.map((started) => (started - (hung[0] ?? 0)) / 1000)} s`);
    assert.ok(hung.every((started, index) => (hung[index + 2] ?? Number.POSITIVE_INFINITY) - started >= 20_000));
    assert.match(String(errors[0]), /HTTP 401/);
  });

  it('refreshes a token that carries no expiry as if it lived ten minutes', async (context) => {
    useFakeClock(context);
    const { counter, getToken } = countedGetToken(async (call) => `opaque-session-${call}`);
    const secure = secureWith({ getToken });
    await secure.ready;
    await assertRefreshesAtThreeQuarters(context, counter);
  });

  it('does not report a failure twice when its refresh timer fires during a refresh already running', async (context) => {
    useFakeClock(context);
    const answer = Promise.withResolvers<string>();
    const reports = { count: 0 };
    const { getToken } = countedGetToken((call) =>
      call === 1 ? Promise.resolve({ token: 'pk.first.signature', expiresAt: Date.now() + 60_000 }) : answer.promise,
    );
    const secure = secureWith({
      onTokenError: () => {
        reports.count += 1;
      },
      getToken,
    });
    await secure.ready;
    context.mock.timers.tick(29_000);
    const refreshing = secure.refreshToken().catch(ignore);
    context.mock.timers.tick(2_000);
    await flush();
    answer.reject(new Error('token endpoint down'));
    await refreshing;
    await flush();
    assert.equal(reports.count, 0, 'the failure belongs to the refreshToken() call that started it');
  });

  it('cancels a getToken call that is no longer needed, and never calls getToken after stop()', async (context) => {
    useFakeClock(context);
    const byHand = answeredByHand();
    const secure = secureWith({ tokenTimeoutMs: 5_000, getToken: byHand.getToken });
    secure.ready.catch(ignore);
    void secure.transformRequest(tileUrl());
    await flush();
    context.mock.timers.tick(5_000);
    await flush();
    context.mock.timers.tick(2_000);
    await flush();
    assert.equal(byHand.signals.length, 2);
    byHand.answers[0]?.resolve('pk.late.signature');
    await flush();
    await flush();
    assert.equal(byHand.signals[1]?.aborted, true);
    const { counter, getToken } = countedGetToken(async () => 'pk.never.signature');
    const stopped = secureWith({ getToken });
    stopped.stop();
    await flush();
    assert.equal(counter.calls, 0);
  });

  it('refreshes when the tab becomes visible after the device slept past expiry', async (context) => {
    const clock = useDeviceClock(context);
    const page = stubGlobal(context, 'document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    const { counter, getToken } = countedGetToken(async (call) => ({
      token: `pk.token${call}.signature`,
      expiresAt: Date.now() + 900_000,
    }));
    const secure = secureWith({ getToken });
    await secure.ready;
    clock.wall += 7_200_000;
    page.dispatchEvent(new Event('visibilitychange'));
    await flush();
    assert.equal(counter.calls, 2);
  });

  it('keeps using a token handed back again when its expiry is unknown or moves forward', async (context) => {
    useFakeClock(context);
    const answers: (() => ClientTokenResponse)[] = [
      () => 'pk.opaque.signature',
      () => ({ token: 'pk.sliding.signature', expiresAt: Date.now() + 120_000 }),
    ];
    const waited = await sequence(answers, async (answer) => {
      const secure = secureWith({ getToken: async () => answer() });
      await secure.ready;
      await advanceSeconds(context, 1_800);
      return secure.transformRequest(tileUrl()) instanceof Promise;
    });
    assert.deepEqual(waited, [false, false]);
  });

  it('keeps the real expiry of a cached token that a new instance gets after a remount', async (context) => {
    useFakeClock(context);
    const cached = tokenExpiringAt(Date.now() + 900_000);
    const options = { getToken: async () => cached };
    const first = secureWith(options);
    await first.ready;
    context.mock.timers.tick(600_000);
    first.stop();
    const second = secureWith(options);
    await second.ready;
    await advanceSeconds(context, 296);
    assert.ok(second.transformRequest(tileUrl()) instanceof Promise, 'a request near the real expiry waits');
  });

  it('refuses the placeholder token from getToken', async () => {
    const secure = secureWith({ getToken: async () => PLACEHOLDER_TOKEN });
    await assert.rejects(secure.ready, /returned the placeholder token/);
  });

  it('says why getToken is not called again while recent hung calls fill every slot', async (context) => {
    useFakeClock(context);
    const errors: unknown[] = [];
    const { counter, getToken } = countedGetToken(() => forever());
    const secure = secureWith({
      tokenTimeoutMs: 5_000,
      onTokenError: (error) => errors.push(error),
      getToken,
    });
    secure.ready.catch(ignore);
    void secure.transformRequest(tileUrl());
    await advanceSeconds(context, 79);
    assert.equal(counter.calls, 4);
    assert.match(String(errors.at(-1)), /earlier getToken\(\) calls are still running/);
  });

  it('gives up on a request without an abort signal after five minutes, and stops polling getToken', async (context) => {
    useFakeClock(context);
    const { counter, getToken } = countedGetToken(async () => {
      throw new Error('HTTP 401');
    });
    const secure = secureWith({ getToken });
    secure.ready.catch(ignore);
    const waiting = settled(secure.transformRequest(tileUrl()));
    await advanceSeconds(context, 299);
    assert.equal(waiting.value, undefined);
    await advanceSeconds(context, 2);
    assert.deepEqual(waiting.value, untokenedTile());
    const polled = counter.calls;
    await advanceSeconds(context, 600);
    assert.ok(counter.calls - polled <= 1, `getToken was called ${counter.calls - polled} more times`);
  });

  it('never uses a token past its exp during an outage, even one issued late in a second', async (context) => {
    const issued = 1_700_000_000_900;
    useFakeClock(context, issued);
    const token = tokenExpiringAt(issued + 60_000, '1', issued);
    const { getToken } = countedGetToken(async (call) => {
      if (call > 1) throw new Error('token endpoint down');
      return token;
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    await advanceSeconds(context, 59);
    context.mock.timers.tick(400);
    await flush();
    const waiting = settled(secure.transformRequest(tileUrl()));
    await flush();
    assert.equal(waiting.value, undefined, 'a request just after exp waits instead of carrying the expired token');
  });

  it('waits rather than hand out a token about to expire during an outage', async (context) => {
    useFakeClock(context);
    const { getToken } = countedGetToken(async (call) => {
      if (call > 1) throw new Error('token endpoint down');
      return tokenExpiringAt(Date.now() + 60_000);
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    await advanceSeconds(context, 57);
    context.mock.timers.tick(500);
    await flush();
    const waiting = settled(secure.transformRequest(tileUrl()));
    await flush();
    assert.equal(waiting.value, undefined, 'a token 1.5 s from expiry is not handed out');
  });

  it('leaves no abort listeners on a caller signal once its requests got a token', async (context) => {
    useFakeClock(context);
    const { getToken } = countedGetToken(async (call) => {
      if (call === 1) throw new Error('token endpoint down');
      return tokenExpiringAt(Date.now() + 900_000);
    });
    const secure = secureWith({ getToken });
    secure.ready.catch(ignore);
    const controller = new AbortController();
    const results = Array.from({ length: 5 }, () =>
      settled(secure.transformRequest(tileUrl(), 'Unknown', { signal: controller.signal })),
    );
    await advanceSeconds(context, 5);
    assert.ok(results.every((result) => tokenOf(result.value) !== undefined));
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  it('refuses expiries that are not in milliseconds, such as microseconds or JWT times in milliseconds', async () => {
    const claims = Buffer.from(JSON.stringify({ sub: 'user', iat: Date.now(), exp: Date.now() + 900_000 }));
    const answers: ClientTokenResponse[] = [
      { token: 'pk.micro.signature', expiresAt: Date.now() * 1000 },
      `pk.${claims.toString('base64url')}.signature`,
    ];
    await Promise.all(
      answers.map((answer) =>
        assert.rejects(secureWith({ getToken: async () => answer }).ready, /far beyond any date/),
      ),
    );
  });

  it('does not credit a very late answer with a lifetime starting when it arrived', async (context) => {
    useFakeClock(context);
    const { getToken } = countedGetToken((call) => {
      if (call > 1) return Promise.reject(new Error('token endpoint down'));
      const issued = tokenExpiringAt(Date.now() + 900_000);
      return answerAfter(issued, 12 * 60_000);
    });
    const secure = secureWith({ getToken });
    secure.ready.catch(ignore);
    await advanceSeconds(context, 16 * 60);
    assert.ok(secure.transformRequest(tileUrl()) instanceof Promise, 'the token issued 16 minutes ago is not sent');
  });

  it('accepts the same 10-second token twice within a second, as two maps on one page may get it', async (context) => {
    useFakeClock(context);
    const shared = tokenExpiringAt(Date.now() + 10_000);
    const options = { getToken: async () => shared };
    await secureWith(options).ready;
    context.mock.timers.tick(300);
    await secureWith(options).ready;
  });

  it('remembers an expired token even after other tokens arrive, so handing it back later is refused', async (context) => {
    useFakeClock(context);
    const cached = tokenExpiringAt(Date.now() + 900_000, 'cached');
    const first = secureWith({ getToken: async () => cached });
    await first.ready;
    first.stop();
    context.mock.timers.tick(2 * 60 * 60_000);
    await secureWith({ getToken: async () => tokenExpiringAt(Date.now() + 900_000, 'fresh') }).ready;
    const again = secureWith({ getToken: async () => cached });
    await assert.rejects(again.ready, /gave before/);
  });

  it('trims a token, refuses characters a header cannot carry, and takes a Date as expiresAt', async (context) => {
    useFakeClock(context);
    const trimmed = secureWith({ getToken: async () => 'pk.trimmed.signature\n' });
    await trimmed.ready;
    assert.equal(tokenOf(await trimmed.transformRequest(tileUrl())), 'pk.trimmed.signature');
    await Promise.all(
      ['pk.line\nbreak.signature', 'pk.café.signature'].map((token) =>
        assert.rejects(secureWith({ getToken: async () => token }).ready, /cannot go in a request header/),
      ),
    );
    const { counter, getToken } = countedGetToken(async (call) => ({
      token: `pk.dated${call}.signature`,
      expiresAt: new Date(Date.now() + 60_000),
    }));
    const dated = secureWith({ getToken });
    await dated.ready;
    await advanceSeconds(context, 31);
    assert.equal(counter.calls, 2, 'a 60-second Date expiry is refreshed at half its life');
  });

  it('reports no map session for a tile abandoned while the first token was on its way', async (context) => {
    const reports = recordReports(context);
    const answer: { resolve?: (token: string) => void } = {};
    const secure = secureWith({
      getToken: () =>
        new Promise<string>((resolve) => {
          answer.resolve = resolve;
        }),
    });
    const controller = new AbortController();
    const tile = glTileUrl('101abandoned1', 0);
    const result = secure.transformRequest(tile, 'Tile', { signal: controller.signal });
    await flush();
    controller.abort();
    answer.resolve?.('pk.late.signature');
    await secure.ready;
    await result;
    await flush();
    assert.deepEqual(reports, []);
  });

  it('does not send an expired token after the clock is set back and the device then sleeps', async (context) => {
    const clock = useDeviceClock(context);
    const secure = secureWith({
      getToken: async () => tokenExpiringAt(clock.wall + 900_000, String(clock.wall), clock.wall),
    });
    await secure.ready;
    clock.wall -= 24 * 60 * 60_000;
    assert.equal(typeof secure.transformRequest(tileUrl()), 'object', 'still valid right after the clock change');
    clock.wall += 2 * 60 * 60_000;
    assert.ok(secure.transformRequest(tileUrl()) instanceof Promise, 'two hours of sleep later, the token is expired');
  });

  it('waits for a fresh token after the clock jumps, even when a set-back hides a sleep', async (context) => {
    const clock = useDeviceClock(context);
    const { counter, getToken } = countedGetToken(async (call) =>
      tokenExpiringAt(clock.wall + 900_000, String(call), clock.wall),
    );
    const secure = secureWith({ getToken });
    await secure.ready;
    clock.wall += 30 * 60_000 - 60 * 60_000;
    const waiting = secure.transformRequest(tileUrl());
    assert.ok(waiting instanceof Promise, 'the token is not trusted after a jump');
    assert.equal(tokenOf(await waiting)?.includes('.signature2'), true);
    assert.equal(counter.calls, 2);
  });

  it('does not hand waiting requests a token that answered too late to be usable', async (context) => {
    useFakeClock(context);
    const { getToken } = countedGetToken((call) => {
      if (call > 1) return forever();
      const late = tokenExpiringAt(Date.now() + 10_000, 'late');
      return answerAfter(late, 20_000);
    });
    const secure = secureWith({ getToken });
    secure.ready.catch(ignore);
    const waiting = settled(secure.transformRequest(tileUrl()));
    await advanceSeconds(context, 21);
    assert.equal(waiting.value, undefined);
  });

  it('dates a token shared by a deduplicating getToken from the oldest call that received it', async (context) => {
    useFakeClock(context);
    const shared: { fetch?: Promise<string> } = {};
    const secure = secureWith({
      getToken: async () => {
        if (shared.fetch !== undefined) return shared.fetch;
        const token = tokenExpiringAt(Date.now() + 20_000, 'shared');
        shared.fetch = answerAfter(token, 40_000);
        const first = await shared.fetch;
        return await Promise.resolve(first);
      },
    });
    secure.ready.catch(ignore);
    void Promise.resolve(secure.transformRequest(tileUrl())).catch(ignore);
    await advanceSeconds(context, 41);
    assert.ok(
      secure.transformRequest(tileUrl()) instanceof Promise,
      'the token was issued when the first call started, so it has already expired',
    );
  });

  it('advises longer-lived tokens, not passing signal on, when a slow answer still came within tokenTimeoutMs', async (context) => {
    useFakeClock(context);
    const secure = secureWith({
      tokenTimeoutMs: 30_000,
      getToken: () => {
        const token = tokenExpiringAt(Date.now() + 10_000, 'slow');
        return answerAfter(token, 20_000);
      },
    });
    const outcome = secure.ready.catch((error: unknown) => error);
    await advanceSeconds(context, 21);
    const failure = String(await outcome);
    assert.match(failure, /answered so late \(after 20 s\)/);
    assert.match(failure, /longer-lived tokens/);
    assert.doesNotMatch(failure, /signal/);
  });

  it('reports a late answer as late, not as a token given before, however many times it is looked at', async (context) => {
    useFakeClock(context);
    const errors: unknown[] = [];
    const secure = secureWith({
      onTokenError: (error) => errors.push(error),
      getToken: () => {
        const late = tokenExpiringAt(Date.now() + 12_000, 'late');
        return answerAfter(late, 20_000);
      },
    });
    secure.ready.catch(ignore);
    await advanceSeconds(context, 21);
    const messages = errors.map(String);
    assert.ok(
      messages.some((message) => /answered so late .*pass `signal` on/.test(message)),
      String(messages),
    );
    assert.ok(!messages.some((message) => /gave before/.test(message)), String(messages));
  });

  it('blames a sleep, not the signal, for an answer that arrives before its overdue timeout fires', async (context) => {
    useFakeClock(context);
    const answers: ((token: string) => void)[] = [];
    const secure = secureWith({
      getToken: () =>
        new Promise<string>((resolve) => {
          answers.push(resolve);
        }),
    });
    const failure = secure.ready.then(
      () => '',
      (error: unknown) => String(error),
    );
    await flush();
    context.mock.timers.setTime(Date.now() + 1_200_000);
    answers[0]?.(tokenExpiringAt(Date.now() + 900_000, 'slept'));
    assert.match(await failure, /answered so late \(after 1200 s, as when the device sleeps/);
    assert.doesNotMatch(await failure, /signal/);
    secure.stop();
  });

  it('keeps waiting for a newer getToken call when an older one answers with an unusable token', async (context) => {
    useFakeClock(context);
    const { getToken } = countedGetToken((call, { signal }) => {
      const first = call === 1;
      const token = first
        ? tokenExpiringAt(Date.now() + 20_000, 'stale')
        : tokenExpiringAt(Date.now() + 900_000, 'newer');
      const answer = answerAfter(token, first ? 30_000 : 14_000);
      return first ? answer : Promise.race([answer, rejectOnAbort(signal)]);
    });
    const secure = secureWith({ getToken });
    secure.ready.catch(ignore);
    const waiting = settled(secure.transformRequest(tileUrl()));
    await advanceSeconds(context, 32);
    assert.match(String(tokenOf(waiting.value)), /\.signaturenewer$/);
  });

  it('asks again for a token when the device slept during the getToken call, since it may predate the sleep', async (context) => {
    const clock = useDeviceClock(context);
    const { counter, getToken } = countedGetToken(async (call) => {
      if (call > 1) return tokenExpiringAt(clock.wall + 900_000, 'fresh', clock.wall);
      const issuedBeforeSleep = tokenExpiringAt(clock.wall + 900_000, 'old', clock.wall);
      clock.wall += 20 * 60_000;
      return issuedBeforeSleep;
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    const sent = secure.transformRequest(tileUrl());
    assert.ok(!(sent instanceof Promise));
    assert.match(String(tokenOf(sent)), /\.signaturefresh$/);
    assert.equal(counter.calls, 2);
  });

  it('asks again when the clock was set back during the getToken call, since that can hide a sleep', async (context) => {
    const clock = useDeviceClock(context);
    const { counter, getToken } = countedGetToken(async (call) => {
      if (call > 1) return tokenExpiringAt(clock.wall + 900_000, 'fresh', clock.wall);
      const issuedBeforeSleep = tokenExpiringAt(clock.wall + 900_000, 'old', clock.wall);
      clock.wall += 20 * 60_000 - 60 * 60_000;
      return issuedBeforeSleep;
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    const sent = secure.transformRequest(tileUrl());
    assert.ok(!(sent instanceof Promise));
    assert.match(String(tokenOf(sent)), /\.signaturefresh$/);
    assert.equal(counter.calls, 2);
  });

  it('accepts a token issued again after a sleep during its call, even within the same second', async (context) => {
    const clock = useDeviceClock(context);
    const tokens = createClientTokens({ secret: 'client-test-secret-that-is-long-enough-0123', ttlSeconds: 900 });
    const { counter, getToken } = countedGetToken(async (call) => {
      if (call === 1) clock.wall += 20 * 60_000;
      return tokens.issue({ sub: 'user' });
    });
    const secure = secureWith({ getToken });
    await secure.ready;
    assert.equal(counter.calls, 2);
  });

  it('refuses a cached token handed back after a sleep during its call, since it may have expired meanwhile', async (context) => {
    const clock = useDeviceClock(context);
    const cached = tokenExpiringAt(clock.wall + 20_000, 'cached', clock.wall);
    const { counter, getToken } = countedGetToken(async (call) => {
      if (call === 1) clock.wall += 60 * 60_000;
      else Object.assign(clock, { wall: clock.wall + 8_000, monotonic: clock.monotonic + 8_000 });
      return cached;
    });
    const secure = secureWith({ getToken });
    await assert.rejects(secure.ready, /gave before/);
    assert.equal(counter.calls, 2);
  });

  it('refuses a token without iat that arrives late with little time left, instead of trusting it for 30 seconds', async (context) => {
    useFakeClock(context);
    const errors: unknown[] = [];
    const { getToken } = countedGetToken((call) => {
      if (call > 1) return forever();
      return answerAfter({ token: 'pk.opaque.late', expiresAt: Date.now() + 5_000 }, 20_000);
    });
    const secure = secureWith({
      onTokenError: (error) => errors.push(error),
      getToken,
    });
    secure.ready.catch(ignore);
    await advanceSeconds(context, 21);
    assert.ok(secure.transformRequest(tileUrl()) instanceof Promise, 'the late token is not used');
    assert.match(String(errors.at(-1)), /answered so late/);
  });

  it('never revives a token handed back after a set-back and a sleep it saw separately', async (context) => {
    const clock = useDeviceClock(context);
    const cached = tokenExpiringAt(clock.wall + 900_000, 'cached', clock.wall);
    const errors: unknown[] = [];
    const secure = secureWith({ onTokenError: (error) => errors.push(error), getToken: async () => cached });
    await secure.ready;
    clock.wall -= 10 * 60_000;
    const afterSetBack = await secure.transformRequest(tileUrl());
    assert.match(String(tokenOf(afterSetBack)), /\.signaturecached$/);
    clock.wall += 15 * 60_000;
    const afterSleep = settled(secure.transformRequest(tileUrl()));
    await flush();
    await flush();
    assert.equal(afterSleep.value, undefined, 'the token expired during the sleep');
    assert.match(String(errors.at(-1)), /gave before/);
  });

  it('tells apart tokens from servers whose clocks differ, even with the same iat and exp', async (context) => {
    useFakeClock(context);
    const issuedAt = Date.now();
    const errors: unknown[] = [];
    const { getToken } = countedGetToken(async (call) => tokenExpiringAt(issuedAt + 15_000, String(call), issuedAt));
    const secure = secureWith({
      onTokenError: (error) => errors.push(error),
      getToken,
    });
    await secure.ready;
    await advanceSeconds(context, 8);
    assert.deepEqual(errors, []);
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(tokenOf(sent)), /\.signature2$/);
  });

  it('trusts a slow answer to be at most 15 seconds old, whatever tokenTimeoutMs is', async (context) => {
    useFakeClock(context);
    const { counter, getToken } = countedGetToken((call) => {
      const token = tokenExpiringAt(Date.now() + 60_000, String(call));
      return answerAfter(token, 40_000);
    });
    const secure = secureWith({
      tokenTimeoutMs: 60_000,
      getToken,
    });
    await advanceSeconds(context, 40);
    await secure.ready;
    await advanceSeconds(context, 20);
    assert.equal(counter.calls, 2, 'refreshed as if the token had 34 seconds left, not 59');
  });

  it('remembers tokens per baseUrl, so another endpoint cannot push a remembered one out', async (context) => {
    useFakeClock(context);
    const cached = tokenExpiringAt(Date.now() + 900_000, 'cached');
    const first = secureWith({ getToken: async () => cached });
    await first.ready;
    first.stop();
    const { getToken } = countedGetToken(async (call) =>
      tokenExpiringAt(Date.now() + 900_000, String(call), Date.now() - call * 1_000),
    );
    const other = secureWith({ baseUrl: `${isolation.base}-other`, getToken });
    await other.ready;
    await sequence(
      Array.from({ length: 260 }, (_, index) => index),
      () => other.refreshToken(),
    );
    other.stop();
    context.mock.timers.tick(2 * 60 * 60_000);
    const again = secureWith({ getToken: async () => cached });
    await assert.rejects(again.ready, /gave before/);
  });

  it('forgets the oldest token once 256 newer ones are remembered, so memory stays bounded', async (context) => {
    useFakeClock(context);
    const cached = tokenExpiringAt(Date.now() + 900_000, 'cached');
    const first = secureWith({ getToken: async () => cached });
    await first.ready;
    first.stop();
    const { getToken } = countedGetToken(async (call) =>
      tokenExpiringAt(Date.now() + 900_000, String(call), Date.now() - call * 1_000),
    );
    const other = secureWith({ getToken });
    await other.ready;
    await sequence(
      Array.from({ length: 255 }, (_, index) => index),
      () => other.refreshToken(),
    );
    other.stop();
    context.mock.timers.tick(2 * 60 * 60_000);
    await assert.doesNotReject(secureWith({ getToken: async () => cached }).ready);
  });

  it("lets the README's stable wrapper move a request waiting on a stopped instance to the new one", async () => {
    const { mapboxgl } = fakeMapboxgl();
    const holder = { current: secureWith({ getToken: () => forever() }, mapboxgl) };
    const transformRequest: typeof holder.current.transformRequest = async (url, type, request) => {
      const instance = holder.current;
      const result = await instance.transformRequest(url, type, request);
      return instance === holder.current || request?.signal?.aborted ? result : transformRequest(url, type, request);
    };
    holder.current.ready.catch(ignore);
    const waiting = transformRequest(tileUrl(), 'Tile');
    await flush();
    const old = holder.current;
    holder.current = secureWith({ getToken: async () => tokenExpiringAt(Date.now() + 900_000, 'new') }, mapboxgl);
    old.stop();
    const sent = await waiting;
    assert.match(String(tokenOf(sent)), /\.signaturenew$/);
    holder.current.stop();
  });

  it('never lets a call older than an explicit refreshToken() answer late and replace its token', async (context) => {
    useFakeClock(context);
    const plan = { current: 'free', down: false };
    const { getToken } = countedGetToken((call) => {
      if (call === 2) {
        return answerAfter(tokenExpiringAt(Date.now() + 900_000, `${call}free`), 78_000);
      }
      if (plan.down) return Promise.reject(new Error('token endpoint down'));
      return Promise.resolve(tokenExpiringAt(Date.now() + 60_000, `${call}${plan.current}`));
    });
    const secure = secureWith({ getToken });
    await flush();
    await secure.ready;
    secure.refreshToken().catch(ignore);
    await advanceSeconds(context, 17);
    plan.current = 'pro';
    await promptly(secure.refreshToken().catch(ignore));
    await advanceSeconds(context, 40);
    plan.down = true;
    await advanceSeconds(context, 23);
    const sent = await promptly(secure.transformRequest(tileUrl()));
    assert.match(String(tokenOf(sent)), /pro$/);
    secure.stop();
  });

  it('refuses an expiresAt time without a time zone, which devices would read in their own', async () => {
    const tokenFor = (expiresAt: string) =>
      secureWith({ getToken: async () => ({ token: 'pk.zoned.signature', expiresAt }) }).ready;
    await Promise.all(
      ['2027-01-15T08:15:00', '2027-01-15 08:15:00', 'Fri, 15 Jan 2027 08:15:00'].map((expiresAt) =>
        assert.rejects(tokenFor(expiresAt), /without a time zone/),
      ),
    );
    const later = new Date(Date.now() + 3_600_000);
    await Promise.all(
      [
        later.toISOString(),
        later.toUTCString(),
        later.toString(),
        later.toISOString().replace('Z', '+00:00'),
        later.toUTCString().replace('GMT', 'UT'),
        new Date(later.getTime() - 5 * 3_600_000).toUTCString().replace('GMT', 'EST'),
      ].map((expiresAt) => tokenFor(expiresAt)),
    );
  });

  it('makes an explicit refreshToken() wait for its own call, not an older one still running', async (context) => {
    useFakeClock(context);
    const plan = { current: 'free' };
    const delays = [0, 16_500, 2_000];
    const { getToken } = countedGetToken((call) =>
      answerAfter(tokenExpiringAt(Date.now() + 900_000, `${call}${plan.current}`), delays[call - 1] ?? 0),
    );
    const secure = secureWith({ getToken });
    await advanceSeconds(context, 0.5, 500);
    await secure.ready;
    secure.refreshToken().catch(ignore);
    await advanceSeconds(context, 16, 500);
    plan.current = 'pro';
    const upgraded = secure.refreshToken();
    await advanceSeconds(context, 3, 500);
    await upgraded;
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(tokenOf(sent)), /\.signature3pro$/);
    secure.stop();
  });

  it('refuses an expiresAt string that is not a date', async () => {
    const secure = secureWith({
      getToken: async () => ({ token: 'pk.numeric.signature', expiresAt: '1796623876000' }),
    });
    await assert.rejects(secure.ready, /expiresAt that is not a date/);
    await Promise.all(
      [Number.NaN, new Date(Number.NaN), true, {}].map((expiresAt) =>
        assert.rejects(
          secureWith({ getToken: async () => ({ token: 'pk.odd.signature', expiresAt: expiresAt as never }) }).ready,
          /expiresAt that is not a date/,
        ),
      ),
    );
  });

  it('keeps the real expiry of a token handed back to a new instance after the device slept', async (context) => {
    const clock = useDeviceClock(context);
    const cached = tokenExpiringAt(clock.wall + 900_000, '1', clock.wall);
    const options = { getToken: async () => cached };
    const first = secureWith(options);
    await first.ready;
    clock.wall += 14 * 60_000;
    first.stop();
    const second = secureWith(options);
    await second.ready;
    clock.wall += 2 * 60_000;
    clock.monotonic += 2 * 60_000;
    assert.ok(second.transformRequest(tileUrl()) instanceof Promise, 'a request after the real expiry waits');
  });

  it('refreshes on becoming visible when the device slept past the refresh point but not the expiry', async (context) => {
    const clock = useDeviceClock(context);
    const page = stubGlobal(context, 'document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    const { counter, getToken } = countedGetToken(async (call) =>
      tokenExpiringAt(clock.wall + 900_000, String(call), clock.wall),
    );
    const secure = secureWith({ getToken });
    await secure.ready;
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    clock.wall += 12.5 * 60_000;
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    await flush();
    assert.equal(counter.calls, 2);
  });

  it('accepts the documented minimum ttlSeconds of 10 on every refresh', async (context) => {
    useFakeClock(context, 1_700_000_000_100);
    const errors: unknown[] = [];
    const secure = secureWith({
      onTokenError: (error) => errors.push(error),
      getToken: async () => tokenExpiringAt(Date.now() + 10_000, String(Date.now()), Date.now()),
    });
    await secure.ready;
    context.mock.timers.tick(1_500);
    await secure.refreshToken();
    await advanceSeconds(context, 60);
    assert.deepEqual(errors, []);
  });

  it("accepts fresh tokens after the issuer's clock steps back, in the same and in new instances", async (context) => {
    useFakeClock(context);
    const issuer = { aheadMs: 20 * 60_000 };
    const options = {
      getToken: async () =>
        tokenExpiringAt(Date.now() + issuer.aheadMs + 900_000, String(issuer.aheadMs), Date.now() + issuer.aheadMs),
    };
    const first = secureWith(options);
    await first.ready;
    issuer.aheadMs = 0;
    context.mock.timers.tick(60_000);
    await first.refreshToken();
    first.stop();
    await secureWith(options).ready;
  });

  it('keeps the real expiry of a token that getToken hands back again', async (context) => {
    useFakeClock(context);
    const cached = tokenExpiringAt(Date.now() + 900_000);
    const secure = secureWith({ getToken: async () => cached });
    await secure.ready;
    await advanceSeconds(context, 896);
    assert.ok(secure.transformRequest(tileUrl()) instanceof Promise, 'a request near the real expiry waits');
  });

  it('stops polling getToken once every waiting request has been abandoned', async (context) => {
    useFakeClock(context);
    const { counter, getToken } = countedGetToken(async () => {
      throw new Error('HTTP 401');
    });
    const secure = secureWith({ getToken });
    secure.ready.catch(ignore);
    const controller = new AbortController();
    const waiting = settled(secure.transformRequest(tileUrl(), 'Tile', { signal: controller.signal }));
    await flush();
    controller.abort();
    await flush();
    assert.deepEqual(waiting.value, untokenedTile());
    await advanceSeconds(context, 600);
    assert.ok(counter.calls <= 3, `getToken was called ${counter.calls} times for a request nobody waits for`);
  });

  it('accepts an optional abort signal that may be undefined', async () => {
    const secure = secureWith();
    const maybe: AbortSignal | undefined = undefined;
    assert.ok(await secure.transformRequest(tileUrl(), 'Tile', { signal: maybe }));
  });

  it('refuses options it does not know, so a typo is not silently ignored', () => {
    assert.throws(() => secureMapbox(fakeMapboxgl().mapboxgl, { baseURL: '/x' } as never), /has no option `baseURL`/);
  });

  it('refuses a baseUrl that looks like a path but would resolve to another origin', () => {
    [
      '//mapbox',
      '/\\mapbox',
      '\\\\mapbox',
      'mapbox\\x',
      '/mapbox?x=1',
      '/mapbox#top',
      '/\t/evil.example/mapbox',
      '\n//evil.example/mapbox',
      123 as never,
    ].forEach((baseUrl) => {
      assert.throws(() => secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl }), /`baseUrl` must be a path/);
    });
  });

  it('refuses GL JS builds it cannot secure, with a clear message', () => {
    const versioned = (version: string) => ({ ...fakeMapboxgl().mapboxgl, version });
    assert.throws(() => secureWith({}, versioned('3.25.0')), /3\.25\.0 is not supported; use 3\.26/);
    assert.throws(() => secureWith({}, versioned('2.15.0')), /2\.15\.0 is not supported/);
    assert.throws(() => secureWith({}, {} as MapboxGlNamespace), /could not configure Mapbox GL JS/);
    assert.throws(() => secureWith({}, versioned('v3.36.0')), /v3\.36\.0 is not supported/);
    ['https://cdn.example.com/vendor', 'wss://cdn.example.com', 'cdn.example.com'].forEach((staticAssetsOrigin) => {
      assert.throws(() => secureWith({ staticAssetsOrigin }), /`staticAssetsOrigin` must be an http\(s\) origin/);
    });
    assert.throws(() => secureWith({ tokenTimeoutMs: 0.5 }), /`tokenTimeoutMs` must be between 1/);
    const frozen = Object.freeze({ version: '3.36.0', accessToken: null, baseApiUrl: 'https://api.mapbox.com' });
    assert.throws(() => secureWith({}, frozen), /could not configure Mapbox GL JS/);
    assert.throws(() => secureWith({ getToken: 'x' as never }), /`getToken` must be a function/);
    assert.throws(() => secureWith({ onTokenError: 'x' as never }), /`onTokenError` must be a function/);
    const untouched = fakeMapboxgl();
    assert.throws(() => secureWith({ tokenTimeoutMs: 0 }, untouched.mapboxgl), /`tokenTimeoutMs` must be between 1/);
    assert.equal(untouched.config.apiUrl, 'https://api.mapbox.com', 'GL JS is left alone when the options are wrong');
  });
});

describe('secureMapbox when getToken hangs, fails or returns the wrong thing', () => {
  it('stops at four hung calls that ignore their signal, warns about that once, and recovers when one answers', async (context) => {
    useFakeClock(context);
    const logged = context.mock.method(console, 'warn', ignore);
    const { answers, getToken } = answeredByHand();
    const secure = secureWith({ onTokenError: ignore, getToken });
    secure.ready.catch(ignore);
    const waiting = settled(secure.transformRequest(tileUrl(), 'Tile', { signal: new AbortController().signal }));
    await advanceSeconds(context, 20 * 60, 5_000);
    assert.deepEqual(
      [answers.length, logged.mock.calls.map((call) => call.arguments[0])],
      [4, ['mapbox-secure: getToken() ignores its `signal`; pass it on to fetch so stuck calls are cancelled']],
    );
    assert.deepEqual(waiting.value, untokenedTile(), 'the waiting request gave up after five minutes');
    answers[0]?.resolve({ token: 'pk.back.signature', expiresAt: Date.now() + 900_000 });
    await flush();
    assert.equal(tokenOf(await secure.transformRequest(tileUrl(), 'Tile')), 'pk.back.signature');
  });

  it('logs the first failure of each outage when onTokenError is not given', async (context) => {
    useFakeClock(context);
    const logged = context.mock.method(console, 'warn', ignore);
    const backend = { failing: true };
    const { getToken } = countedGetToken(async (call) => {
      if (backend.failing) throw new Error('HTTP 503');
      return tokenExpiringAt(Date.now() + 60_000, `${call}`);
    });
    const secure = secureWith({ getToken });
    const waiting = secure.transformRequest(tileUrl());
    await advanceSeconds(context, 30);
    const messages = () => logged.mock.calls.map((call) => String(call.arguments[0]).split(';')[0]);
    assert.deepEqual(
      [messages(), logged.mock.calls.map((call) => String(call.arguments[1]))],
      [['mapbox-secure: could not get a token, so map requests wait for one'], ['Error: HTTP 503']],
    );
    backend.failing = false;
    await advanceSeconds(context, 15);
    assert.ok(tokenOf(await promptly(waiting)));
    backend.failing = true;
    await advanceSeconds(context, 120);
    assert.deepEqual(messages().slice(1), [
      'mapbox-secure: could not get a token, so map requests keep the current one until it expires',
    ]);
    const quiet = context.mock.method(console, 'warn', ignore);
    await assert.rejects(secureWith({ getToken, onTokenError: ignore }).ready);
    assert.equal(quiet.mock.callCount(), 0, 'nothing is logged when the app handles failures');
  });

  it('explains a Response returned by getToken instead of its JSON', async () => {
    const secure = secureWith({ getToken: async () => new Response('{"token":"pk.a.b"}') as never });
    await assert.rejects(
      secure.ready,
      /getToken\(\) returned a Response; return `await response\.json\(\)` or a token string/,
    );
  });
});

describe('secureMapbox reset()', () => {
  it('forgets the token, ignores the call in flight and settles with the new token', async (context) => {
    useFakeClock(context);
    const { answers, signals, getToken } = answeredByHand();
    const secure = secureWith({ getToken });
    await flush();
    answers[0]?.resolve(tokenExpiringAt(Date.now() + 900_000, 'alice'));
    await secure.ready;
    void secure.refreshToken().catch(ignore);
    await flush();
    const reset = settled(secure.reset().then(() => 'settled'));
    assert.equal(signals[1]?.aborted, true, 'the call in flight is aborted');
    const waiting = secure.transformRequest(tileUrl());
    assert.ok(waiting instanceof Promise, 'the old token is forgotten at once');
    answers[1]?.resolve(tokenExpiringAt(Date.now() + 900_000, 'alicelate'));
    await flush();
    assert.equal(reset.value, undefined);
    answers[2]?.resolve(tokenExpiringAt(Date.now() + 900_000, 'bob'));
    await flush();
    await flush();
    assert.deepEqual([reset.value, signals.length], ['settled', 3]);
    assert.match(String(tokenOf(await waiting)), /\.signaturebob$/);
    assert.match(String(tokenOf(await secure.transformRequest(tileUrl()))), /\.signaturebob$/);
  });

  it('carries ready over to the new token when reset() comes before the first one', async (context) => {
    useFakeClock(context);
    const { getToken } = countedGetToken((call, { signal }) =>
      call === 1 ? rejectOnAbort(signal) : answerAfter(tokenExpiringAt(Date.now() + 900_000, 'second'), 1_000),
    );
    const secure = secureWith({ getToken });
    const ready = settled(secure.ready.then(() => tokenOf(secure.transformRequest(tileUrl()) as RequestParameters)));
    await flush();
    void secure.reset();
    await advanceSeconds(context, 2);
    assert.match(String(ready.value), /\.signaturesecond$/);
  });

  it('drops a refreshToken() follow-up that was pending when reset() came, instead of calling getToken again', async (context) => {
    useFakeClock(context);
    const { answers, getToken } = answeredByHand();
    const secure = secureWith({ getToken });
    await flush();
    answers[0]?.resolve(tokenExpiringAt(Date.now() + 900_000, 'alice'));
    await secure.ready;
    const refreshed = settled(secure.refreshToken().catch(ignore));
    const followUp = settled(secure.refreshToken().then(() => 'settled'));
    await flush();
    const reset = secure.reset();
    await flush();
    answers[2]?.resolve(tokenExpiringAt(Date.now() + 900_000, 'bob'));
    await reset;
    await advanceSeconds(context, 5);
    assert.deepEqual([answers.length, followUp.value, refreshed.value], [3, 'settled', undefined]);
    assert.match(String(tokenOf(await secure.transformRequest(tileUrl()))), /\.signaturebob$/);
  });

  it('reports a failed first attempt after reset() only through reset(), even with a refresh in flight', async (context) => {
    useFakeClock(context);
    const { answers, getToken } = answeredByHand();
    const errors: unknown[] = [];
    const secure = secureWith({ getToken, onTokenError: (error) => errors.push(error) });
    await flush();
    answers[0]?.resolve(tokenExpiringAt(Date.now() + 900_000, 'alice'));
    await secure.ready;
    context.mock.timers.tick(675_000);
    await flush();
    assert.equal(answers.length, 2, 'a background refresh is in flight');
    const reset = secure.reset();
    await flush();
    answers[2]?.reject(new Error('bob was refused'));
    await assert.rejects(reset, /bob was refused/);
    await flush();
    assert.deepEqual(errors, []);
  });

  it('resolves at once in cookie mode, and does nothing after stop()', async () => {
    await secureWith().reset();
    const { counter, getToken } = countedGetToken(async () => 'pk.user.signature');
    const secure = secureWith({ getToken });
    await secure.ready;
    secure.stop();
    await secure.reset();
    assert.equal(counter.calls, 1);
    assert.equal(tokenOf(await secure.transformRequest(tileUrl())), undefined);
  });
});

describe('secureMapbox fetch', () => {
  const recordRequests = (context: TestContext) => {
    const requests: Request[] = [];
    const passed: unknown[][] = [];
    context.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      passed.push([input, init]);
      requests.push(request);
      if (request.signal.aborted) throw request.signal.reason;
      return new Response('{}');
    });
    return { requests, passed };
  };

  it('sends Mapbox API URLs and endpoint URLs through the endpoint with the token, and passes other URLs on untouched', async (context) => {
    const { requests, passed } = recordRequests(context);
    const secure = secureWith({ getToken: async () => 'pk.user.signature' });
    await secure.ready;
    const path = new URL(isolation.base).pathname;
    const elsewhere: [string, RequestInit] = [
      'https://tiles.example.com/a.pbf?access_token=keep',
      { headers: { a: 'b' } },
    ];
    await secure.fetch('https://api.mapbox.com/search/searchbox/v1/suggest?q=caf%C3%A9&access_token=pk.public', {
      headers: { accept: 'application/json' },
    });
    await secure.fetch('https://api.mapbox.com/geocoding/v5/mapbox.places/paris.json?access_token=pk.public&limit=1');
    await secure.fetch(`${path}/styles/v1/mapbox/streets-v12`);
    await secure.fetch(new URL(`${isolation.base}/fonts/v1/mapbox/a/0-255.pbf`));
    await secure.fetch(
      new Request('https://api.mapbox.com/search/geocode/v6/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '[{"q":"paris"}]',
      }),
    );
    await secure.fetch(...elsewhere);
    assert.deepEqual(
      requests.map((request) => [request.method, request.url, request.headers.get(TOKEN_HEADER)]),
      [
        ['GET', `${isolation.base}/search/searchbox/v1/suggest?q=caf%C3%A9`, 'pk.user.signature'],
        ['GET', `${isolation.base}/geocoding/v5/mapbox.places/paris.json?limit=1`, 'pk.user.signature'],
        ['GET', `${isolation.base}/styles/v1/mapbox/streets-v12`, 'pk.user.signature'],
        ['GET', `${isolation.base}/fonts/v1/mapbox/a/0-255.pbf`, 'pk.user.signature'],
        ['POST', `${isolation.base}/search/geocode/v6/batch`, 'pk.user.signature'],
        ['GET', 'https://tiles.example.com/a.pbf?access_token=keep', null],
      ],
    );
    assert.equal(requests[0]?.headers.get('accept'), 'application/json');
    assert.deepEqual(
      [requests[4]?.headers.get('content-type'), await requests[4]?.text()],
      ['application/json', '[{"q":"paris"}]'],
    );
    assert.deepEqual(passed.at(-1), elsewhere);
  });

  it('waits for a token, and gives up when the caller aborts', async (context) => {
    const { requests } = recordRequests(context);
    const answer = Promise.withResolvers<string>();
    const secure = secureWith({ getToken: () => answer.promise });
    const controller = new AbortController();
    const abandoned = secure.fetch('https://api.mapbox.com/search/searchbox/v1/suggest?q=a', {
      signal: controller.signal,
    });
    const waiting = secure.fetch('https://api.mapbox.com/search/searchbox/v1/suggest?q=b');
    await flush();
    assert.equal(requests.length, 0, 'nothing goes out before the token');
    controller.abort();
    await assert.rejects(abandoned, { name: 'AbortError' });
    answer.resolve('pk.user.signature');
    await waiting;
    assert.equal(requests.at(-1)?.headers.get(TOKEN_HEADER), 'pk.user.signature');
  });

  it('passes paths on the page origin on untouched, and sends api.mapbox.com URLs through the endpoint, whether given a string, URL or Request', async (context) => {
    stubGlobal(context, 'location', { href: 'https://app.example.com/page', origin: 'https://app.example.com' });
    const sent: [string, string | null][] = [];
    context.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      sent.push([input instanceof Request ? input.url : String(input), new Headers(init?.headers).get(TOKEN_HEADER)]);
      return new Response('{}');
    });
    const secure = secureWith({ getToken: async () => 'pk.user.signature' });
    await secure.ready;
    const page = 'https://app.example.com';
    const search = '/search/searchbox/v1/suggest?q=a';
    const mapbox = `https://api.mapbox.com${search}`;
    const inputs = [
      '/api/me',
      new Request(`${page}/api/me`),
      search,
      `${page}${search}`,
      new URL(`${page}/fonts/v1/inter.woff2`),
      `https://other.example.com${search}`,
      mapbox,
      new URL(mapbox),
      new Request(mapbox),
    ];
    await sequence(inputs, (input) => secure.fetch(input));
    assert.deepEqual(sent, [
      ['/api/me', null],
      [`${page}/api/me`, null],
      [search, null],
      [`${page}${search}`, null],
      [`${page}/fonts/v1/inter.woff2`, null],
      [`https://other.example.com${search}`, null],
      ...Array.from({ length: 3 }, (): [string, string] => [`${isolation.base}${search}`, 'pk.user.signature']),
    ]);
  });

  it('works as the global fetch, sending each request and map-session report out once', async (context) => {
    const { requests } = recordRequests(context);
    const secure = secureWith({ getToken: async () => 'pk.user.signature' });
    await secure.ready;
    const original = globalThis.fetch;
    globalThis.fetch = secure.fetch;
    context.after(() => {
      globalThis.fetch = original;
    });
    await fetch('https://api.mapbox.com/search/searchbox/v1/suggest?q=a');
    await fetch('https://tiles.example.com/a.pbf');
    await secure.transformRequest(tileUrl());
    await flush();
    assert.deepEqual(
      requests.map((request) => request.url),
      [
        `${isolation.base}/search/searchbox/v1/suggest?q=a`,
        'https://tiles.example.com/a.pbf',
        `${isolation.base}/map-sessions/v1?sku=101abcdefghij`,
      ],
    );
  });

  it('never loops when other instances and wrappers sit on the global fetch', async (context) => {
    const { requests } = recordRequests(context);
    const original = globalThis.fetch;
    context.after(() => {
      globalThis.fetch = original;
    });
    const first = secureWith();
    globalThis.fetch = first.fetch;
    const second = secureWith();
    const depth = { current: 0 };
    globalThis.fetch = async (input, init) => {
      depth.current += 1;
      if (depth.current > 5) throw new Error('fetch loops');
      return second.fetch(input, init).finally(() => {
        depth.current -= 1;
      });
    };
    const third = secureWith();
    await sequence([first.fetch, second.fetch, third.fetch, globalThis.fetch], (send) =>
      send('https://tiles.example.com/a.pbf'),
    );
    assert.equal(requests.length, 4);
  });

  it('never loops through a wrapper, plain or async, installed before the instance it calls', async (context) => {
    const { requests } = recordRequests(context);
    const reloaded: typeof import('../src/client/index.ts') = await import(`../src/client/index.ts?${isolation.tests}`);
    const original = globalThis.fetch;
    context.after(() => {
      globalThis.fetch = original;
    });
    const holder: { secure?: SecureMapbox } = {};
    const entries = { count: 0 };
    const shims: (typeof fetch)[] = [
      (input, init) => holder.secure?.fetch(input, init) ?? original(input, init),
      async (input, init) => {
        entries.count += 1;
        if (entries.count > 20) throw new Error('fetch loops');
        await flush();
        return holder.secure?.fetch(input, init) ?? original(input, init);
      },
    ];
    await sequence(shims, async (shim) => {
      globalThis.fetch = shim;
      holder.secure = reloaded.secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
      await fetch('https://tiles.example.com/a.pbf');
      await fetch('https://api.mapbox.com/search/searchbox/v1/suggest?q=a');
    });
    assert.deepEqual(
      requests.map((request) => request.url),
      Array.from({ length: 2 }, () => [
        'https://tiles.example.com/a.pbf',
        `${isolation.base}/search/searchbox/v1/suggest?q=a`,
      ]).flat(),
    );
  });

  it('fails clearly, instead of looping, when a wrapper (plain or async) that calls secure.fetch was installed before the module loaded', async (context) => {
    const original = globalThis.fetch;
    context.after(() => {
      globalThis.fetch = original;
    });
    const holder: { secure?: SecureMapbox } = {};
    const bounded = (forward: typeof fetch): typeof fetch => {
      const hops = { left: 100 };
      return (input, init) => {
        hops.left -= 1;
        return hops.left < 0 ? Promise.reject(new Error('the fetch wrappers looped')) : forward(input, init);
      };
    };
    const forwarders = [
      bounded((input, init) => holder.secure?.fetch(input, init) ?? original(input, init)),
      bounded(async (input, init) => {
        await flush();
        return holder.secure?.fetch(input, init) ?? original(input, init);
      }),
    ];
    const outcomes = await sequence(forwarders, async (forwarder) => {
      globalThis.fetch = forwarder;
      isolation.tests += 1;
      const reloaded: typeof import('../src/client/index.ts') = await import(
        `../src/client/index.ts?early-${isolation.tests}`
      );
      holder.secure = reloaded.secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
      return fetch('https://tiles.example.com/a.pbf').then(
        () => 'sent',
        (error: Error) => error.message,
      );
    });
    assert.deepEqual(
      outcomes,
      Array.from(
        { length: 2 },
        () =>
          'mapbox-secure: the global fetch leads back into secure.fetch; install fetch wrappers that call secure.fetch after importing mapbox-secure/client',
      ),
    );
  });

  it('passes on every field of an init built with getters, as fetch itself reads them', async (context) => {
    const { requests } = recordRequests(context);
    class Init {
      get method() {
        return 'POST';
      }
      get headers() {
        return { 'x-app': 'yes' };
      }
      get body() {
        return 'payload';
      }
    }
    await secureWith().fetch('https://tiles.example.com/a', new Init());
    await secureWith().fetch(
      'https://tiles.example.com/b',
      new Request('https://ignored.example', { method: 'PUT', body: 'x' }),
    );
    assert.deepEqual(
      await Promise.all(
        requests.map(async (request) => [request.method, request.headers.get('x-app'), await request.text()]),
      ),
      [
        ['POST', 'yes', 'payload'],
        ['PUT', null, 'x'],
      ],
    );
  });

  it('gives up waiting for a token after five minutes even when given a Request, and keeps the priority it was given', async (context) => {
    useFakeClock(context);
    const { requests, passed } = recordRequests(context);
    const { getToken } = answeredByHand();
    const secure = secureWith({ onTokenError: ignore, getToken });
    secure.ready.catch(ignore);
    const sent = secure.fetch(new Request('https://api.mapbox.com/search/searchbox/v1/suggest?q=a'), {
      priority: 'low',
    });
    await advanceSeconds(context, 4 * 60, 5_000);
    assert.equal(requests.length, 0, 'still waiting for a token');
    await advanceSeconds(context, 2 * 60, 5_000);
    await sent;
    assert.deepEqual(
      [requests[0]?.url, requests[0]?.headers.has(TOKEN_HEADER), (passed[0]?.[1] as RequestInit | undefined)?.priority],
      [`${isolation.base}/search/searchbox/v1/suggest?q=a`, false, 'low'],
    );
  });

  it('waits as long as one getToken call may take, when tokenTimeoutMs is longer than five minutes', async (context) => {
    useFakeClock(context);
    const { answers, getToken } = answeredByHand();
    const secure = secureWith({ onTokenError: ignore, getToken, tokenTimeoutMs: 600_000 });
    const waiting = settled(secure.transformRequest(tileUrl(), 'Tile', { signal: new AbortController().signal }));
    await advanceSeconds(context, 8 * 60, 5_000);
    assert.equal(waiting.value, undefined, 'still waiting for the first call');
    answers[0]?.resolve({ token: 'pk.late.signature', expiresAt: Date.now() + 900_000 });
    await flush();
    assert.equal(tokenOf(waiting.value), 'pk.late.signature');
  });

  it('sends no token header in cookie mode', async (context) => {
    const { requests } = recordRequests(context);
    await secureWith().fetch('https://api.mapbox.com/search/searchbox/v1/suggest?q=a');
    assert.deepEqual(
      [requests[0]?.url, requests[0]?.headers.has(TOKEN_HEADER), requests[0]?.credentials],
      [`${isolation.base}/search/searchbox/v1/suggest?q=a`, false, 'same-origin'],
    );
  });
});

describe('secureMapbox and GL JS assets', () => {
  const withConfig = <Config extends object>(config: Config) => Object.assign(fakeMapboxgl().mapboxgl, { config });
  const glConfig = () => ({
    API_URL: 'https://api.mapbox.com',
    RTL_TEXT_URL: '/mapbox-gl-js/rtl_text_v1.0.0.wasm',
    TILE_PROVIDER_URLS: Object.assign(Object.create(null), {
      pmtiles: '/mapbox-gl-js/plugins/mapbox-gl-pmtiles-provider/v0.0.3/mapbox-gl-pmtiles-provider.js',
      custom: 'https://cdn.example.com/provider.js',
    }),
  });

  it('loads the right-to-left shaper and the PMTiles provider from the CDN, leaving custom ones alone', () => {
    const moved = withConfig(glConfig());
    secureWith({}, moved);
    assert.deepEqual(
      [moved.config.RTL_TEXT_URL, { ...moved.config.TILE_PROVIDER_URLS }],
      [
        'https://api.mapbox.com/mapbox-gl-js/rtl_text_v1.0.0.wasm',
        {
          pmtiles:
            'https://api.mapbox.com/mapbox-gl-js/plugins/mapbox-gl-pmtiles-provider/v0.0.3/mapbox-gl-pmtiles-provider.js',
          custom: 'https://cdn.example.com/provider.js',
        },
      ],
    );
    const kept = withConfig(glConfig());
    secureWith({ staticAssetsOrigin: false }, kept);
    assert.equal(kept.config.RTL_TEXT_URL, '/mapbox-gl-js/rtl_text_v1.0.0.wasm');
    assert.doesNotThrow(() => secureWith({}, withConfig(Object.freeze(glConfig()))));
    assert.doesNotThrow(() => secureWith({}, withConfig({ TILE_PROVIDER_URLS: 'none' })));
  });
});
