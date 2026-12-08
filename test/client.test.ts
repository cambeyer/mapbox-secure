import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import {
  type ClientTokenResponse,
  secureMapbox as createSecureMapbox,
  type MapboxGlNamespace,
  PLACEHOLDER_TOKEN,
  type RequestParameters,
  type SecureMapbox,
} from '../src/client/index.ts';
import { createClientTokens } from '../src/index.ts';
import { sequence } from './helpers.ts';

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
    secureMapbox(custom.mapboxgl, { baseUrl: isolation.base });
    assert.equal(custom.mapboxgl.dracoUrl, 'https://cdn.example.com/draco.wasm');
    const sameOrigin = fakeMapboxgl();
    secureMapbox(sameOrigin.mapboxgl, { baseUrl: isolation.base, staticAssetsOrigin: false });
    assert.equal(sameOrigin.mapboxgl.dracoUrl, 'https://app.example.com/mapbox-gl-js/draco_decoder_gltf_v1.5.6.wasm');
  });

  it('moves sku and token out of endpoint URLs only, so tile URLs stay cacheable', () => {
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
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
          headers: { 'x-mapbox-secure-sku': '101abcdefghij' },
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
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
    assert.deepEqual(secure.transformRequest(`${isolation.base}/styles/v1/mapbox/streets-v12`), {
      url: `${isolation.base}/styles/v1/mapbox/streets-v12`,
      headers: {},
    });
  });

  it('configures the mapbox-gl/esm module through its setters', () => {
    const calls: string[] = [];
    const draco = { url: 'https://app.example.com/mapbox-gl-js/draco.wasm' };
    secureMapbox(
      {
        version: '3.36.0',
        setAccessToken: (token: string) => calls.push(token === PLACEHOLDER_TOKEN ? 'placeholder token' : token),
        setBaseApiUrl: (url: string) => calls.push(url),
        getDracoUrl: () => draco.url,
        setDracoUrl: (url: string) => {
          draco.url = url;
        },
      },
      { baseUrl: isolation.base },
    );
    assert.deepEqual(calls, [isolation.base, 'placeholder token']);
    assert.equal(draco.url, 'https://api.mapbox.com/mapbox-gl-js/draco.wasm');
  });

  it("unwraps a module's default export, and refuses an object it cannot configure", () => {
    const { mapboxgl, config } = fakeMapboxgl();
    secureMapbox({ default: mapboxgl }, { baseUrl: isolation.base });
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
    assert.throws(() => secureMapbox(inert, { baseUrl: isolation.base }), /could not configure Mapbox GL JS/);
  });
});

describe('secureMapbox edge cases', () => {
  it('leaves raster-array URLs intact, because GL JS replaces their headers with a Range header', () => {
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
    const url = `${isolation.base}/rasterarrays/v1/mapbox.gfs-winds/1/2/3.mrt?sku=101abcdefghij&access_token=${PLACEHOLDER_TOKEN}`;
    assert.deepEqual(secure.transformRequest(url), { url });
  });

  it('explains itself when run outside the browser', () => {
    assert.throws(() => secureMapbox(fakeMapboxgl().mapboxgl), /must run in the browser/);
  });

  it('holds tile requests during a token outage and releases them all with the next token', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const state = { calls: 0, failing: true };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        state.calls += 1;
        if (state.failing) throw new Error('offline');
        return 'pk.recovered.signature';
      },
    });
    await assert.rejects(secure.ready);
    const pending = Promise.all(
      Array.from({ length: 20 }, () =>
        secure.transformRequest(`${isolation.base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`),
      ),
    );
    await flush();
    assert.equal(state.calls, 1, 'tile requests wait for the scheduled retry instead of each retrying');
    context.mock.timers.tick(2_000);
    await flush();
    assert.equal(state.calls, 2, 'one retry after the backoff');
    state.failing = false;
    context.mock.timers.tick(4_000);
    const released = await pending;
    assert.equal(state.calls, 3);
    assert.deepEqual(
      new Set(released.map((parameters) => parameters.headers?.['x-mapbox-secure-token'])),
      new Set(['pk.recovered.signature']),
    );
    secure.stop();
  });

  it('stops retrying in the background once the token has expired and no map is waiting', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const state = { calls: 0, failing: false };
    secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        state.calls += 1;
        if (state.failing) throw new Error('signed out');
        return tokenExpiringAt(Date.now() + 60_000);
      },
    });
    await flush();
    state.failing = true;
    await sequence(
      Array.from({ length: 60 }, () => 5_000),
      async (milliseconds) => {
        context.mock.timers.tick(milliseconds);
        await flush();
      },
    );
    const settled = state.calls;
    await sequence(
      Array.from({ length: 60 }, () => 5_000),
      async (milliseconds) => {
        context.mock.timers.tick(milliseconds);
        await flush();
      },
    );
    assert.ok(settled <= 8, `retried ${settled - 1} times before expiry`);
    assert.equal(state.calls, settled, 'no polling after expiry while nothing needs a token');
  });
});

describe('map-session reporting', () => {
  it('reports each GL JS map session until Mapbox accepts it, retrying at most every two seconds', async (context) => {
    const reports: string[] = [];
    const statuses = [503, 401, 200, 200];
    context.mock.method(globalThis, 'fetch', async (url: string) => {
      reports.push(url);
      return new Response(null, { status: statuses.shift() ?? 200 });
    });
    context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    context.mock.method(performance, 'now', () => Date.now());
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
    const tile = (sessionSku: string, column: number) =>
      `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/${column}/3.vector.pbf?sku=${sessionSku}&access_token=${PLACEHOLDER_TOKEN}`;
    const load = async (sessionSku: string, columns: number[], afterMs = 0) => {
      context.mock.timers.tick(afterMs);
      await Promise.all(columns.map((column) => secure.transformRequest(tile(sessionSku, column))));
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
      const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
      const sent = secure.transformRequest(
        `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/0/0.vector.pbf?sku=101nofetch&access_token=${PLACEHOLDER_TOKEN}`,
      );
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
    const reports: string[] = [];
    context.mock.method(globalThis, 'fetch', (url: string) => {
      reports.push(url);
      return reports.length === 1 ? first.promise : Promise.resolve(new Response(null, { status: 200 }));
    });
    context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    context.mock.method(performance, 'now', () => Date.now());
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
    const tile = (column: number) =>
      `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/${column}/3.vector.pbf?sku=101inflight01&access_token=${PLACEHOLDER_TOKEN}`;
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
    const reports: string[] = [];
    context.mock.method(globalThis, 'fetch', async (url: string) => {
      reports.push(url);
      return new Response(null, { status: 200 });
    });
    const tile = (sessionBase: string) =>
      `${sessionBase}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101sharedsku1&access_token=${PLACEHOLDER_TOKEN}`;
    const first = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
    await first.transformRequest(tile(isolation.base));
    await flush();
    first.stop();
    const second = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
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
    const clock = { wall: 1_700_000_000_000, monotonic: 1_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const reports: string[] = [];
    context.mock.method(globalThis, 'fetch', async (url: string) => {
      reports.push(url);
      return new Response(null, { status: reports.length === 1 ? 503 : 200 });
    });
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
    const tile = (column: number) =>
      `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/${column}/3.vector.pbf?sku=101clockback1&access_token=${PLACEHOLDER_TOKEN}`;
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
    const secure = secureMapbox(mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => ({ token, expiresAt: Date.now() + 900_000 }),
    });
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
        { url: `${isolation.base}/styles/v1/mapbox/streets-v12`, headers: { 'x-mapbox-secure-token': token } },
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
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, getToken: async () => token });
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
      headers: { 'x-mapbox-secure-token': token },
    });
  });

  it('refreshes short-lived tokens at most once every half lifetime', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        state.calls += 1;
        return tokenExpiringAt(Date.now() + 20_000, String(state.calls));
      },
    });
    await secure.ready;
    await sequence(
      Array.from({ length: 60 }, () => 1_000),
      async (milliseconds) => {
        context.mock.timers.tick(milliseconds);
        await flush();
      },
    );
    assert.equal(state.calls, 7, 'every 10 seconds for a 20-second token, not every second');
    secure.stop();
    await secure.refreshToken();
    assert.equal(state.calls, 7, 'nothing is fetched after stop()');
  });

  it('waits patiently with long-lived tokens instead of overflowing the timer', async () => {
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        state.calls += 1;
        return tokenExpiringAt(Date.now() + 45 * 86_400_000);
      },
    });
    await secure.ready;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(state.calls, 1);
    secure.stop();
  });

  it('refreshes before expiry, backs off on failure and stops cleanly', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const { mapboxgl } = fakeMapboxgl();
    const state = { calls: 0, failing: false, errors: 0 };
    const secure = secureMapbox(mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => {
        state.errors += 1;
      },
      getToken: async () => {
        state.calls += 1;
        if (state.failing) throw new Error('offline');
        return tokenExpiringAt(Date.now() + 600_000, String(state.calls));
      },
    });
    await secure.ready;
    context.mock.timers.tick(449_000);
    await flush();
    assert.equal(state.calls, 1, 'not refreshed before 75% of the lifetime');
    context.mock.timers.tick(2_000);
    await flush();
    const style = await secure.transformRequest(`${isolation.base}/styles/v1/mapbox/streets-v12`);
    assert.deepEqual([state.calls, style.headers?.['x-mapbox-secure-token']?.endsWith('signature2')], [2, true]);
    state.failing = true;
    context.mock.timers.tick(451_000);
    await flush();
    context.mock.timers.tick(2_000);
    await flush();
    assert.deepEqual([state.calls, state.errors], [4, 2]);
    secure.stop();
    context.mock.timers.tick(600_000);
    await flush();
    assert.equal(state.calls, 4);
  });

  it('waits for a fresh token when the tab slept past expiry', async (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const counter = { issued: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.issued += 1;
        return { token: `pk.token${counter.issued}.signature`, expiresAt: Date.now() + 60_000 };
      },
    });
    await secure.ready;
    context.mock.timers.tick(120_000);
    const pending = secure.transformRequest(
      `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`,
    );
    assert.ok(pending instanceof Promise);
    assert.equal((await pending).headers?.['x-mapbox-secure-token'], 'pk.token2.signature');
    secure.stop();
  });

  it('accepts expiresAt as an ISO date for tokens it cannot read', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        state.calls += 1;
        return { token: `pk.opaque${state.calls}.signature`, expiresAt: new Date(Date.now() + 600_000).toISOString() };
      },
    });
    await secure.ready;
    context.mock.timers.tick(449_000);
    await flush();
    assert.equal(state.calls, 1);
    context.mock.timers.tick(2_000);
    await flush();
    assert.equal(state.calls, 2);
    secure.stop();
  });

  it('times refreshes by the token lifetime, whatever the browser clock says', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const serverAhead = 3_600_000;
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        state.calls += 1;
        const serverNow = Date.now() + serverAhead;
        return tokenExpiringAt(serverNow + 600_000, String(state.calls), serverNow);
      },
    });
    await secure.ready;
    context.mock.timers.tick(449_000);
    await flush();
    assert.equal(state.calls, 1);
    context.mock.timers.tick(2_000);
    await flush();
    assert.equal(state.calls, 2, 'refreshed at 75% of the lifetime despite the browser clock being an hour behind');
    secure.stop();
  });

  it('reports a map session only once a token exists to authorize it', async (context) => {
    const reports: (string | undefined)[] = [];
    context.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
      reports.push(new Headers(init?.headers).get('x-mapbox-secure-token') ?? undefined);
      return new Response(null, { status: 200 });
    });
    const state: { failing: boolean; issued?: string } = { failing: true };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        if (state.failing) throw new Error('offline');
        state.issued = tokenExpiringAt(Date.now() + 600_000);
        return state.issued;
      },
    });
    await assert.rejects(secure.ready);
    const tile = `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101tokenfirst`;
    const waiting = secure.transformRequest(tile);
    await flush();
    assert.deepEqual(reports, []);
    state.failing = false;
    await secure.refreshToken();
    await waiting;
    await secure.transformRequest(tile);
    await flush();
    assert.deepEqual(reports, [state.issued]);
    secure.stop();
  });

  it('refreshes as soon as a tab that slept near expiry becomes visible again', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
    context.after(() => Reflect.deleteProperty(globalThis, 'document'));
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        state.calls += 1;
        return tokenExpiringAt(Date.now() + 600_000, String(state.calls));
      },
    });
    await secure.ready;
    context.mock.timers.setTime(Date.now() + 570_000);
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    await flush();
    assert.equal(state.calls, 2);
    secure.stop();
  });

  it('never reports a map session with an expired token', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const reports: string[] = [];
    context.mock.method(globalThis, 'fetch', async (url: string) => {
      reports.push(url);
      return new Response(null, { status: 200 });
    });
    const state = { failing: false };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        if (state.failing) throw new Error('offline');
        return tokenExpiringAt(Date.now() + 60_000);
      },
    });
    await secure.ready;
    state.failing = true;
    await sequence(
      Array.from({ length: 24 }, () => 5_000),
      async (milliseconds) => {
        context.mock.timers.tick(milliseconds);
        await flush();
      },
    );
    const tile = `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101expiredtk1`;
    const waiting = secure.transformRequest(tile);
    await flush();
    assert.deepEqual(reports, []);
    state.failing = false;
    await secure.refreshToken();
    await waiting;
    await secure.transformRequest(tile);
    await flush();
    assert.equal(reports.length, 1);
    secure.stop();
  });

  it('surfaces failures through ready and refuses secret-looking tokens', async () => {
    const failing = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        throw new Error('not signed in');
      },
    });
    const secret = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, getToken: async () => 'sk.nope' });
    await assert.rejects(failing.ready, /not signed in/);
    await assert.rejects(secret.ready, /secret or temporary token/);
    failing.stop();
    secret.stop();
  });
});

describe('secureMapbox recovery and validation', () => {
  const tileUrl = () => `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`;
  const settled = <Value>(promise: Promise<Value>) => {
    const outcome: { value?: Value } = {};
    void promise.then((value) => {
      outcome.value = value;
    });
    return outcome;
  };

  it('keeps a late answer once a refresh is due, instead of asking again and again', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: () => {
        counter.calls += 1;
        const token = tokenExpiringAt(Date.now() + 60_000, String(counter.calls));
        if (counter.calls === 1) return Promise.resolve(token);
        return new Promise((resolve) => {
          setTimeout(() => resolve(token), 16_000);
        });
      },
    });
    await secure.ready;
    await sequence(
      Array.from({ length: 47 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(sent.headers?.['x-mapbox-secure-token']), /\.signature2$/);
    secure.stop();
  });

  it('fetches a fresh token when refreshToken() is called during a refresh already under way', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const plan = { current: 'free' };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: () => {
        counter.calls += 1;
        const token = tokenExpiringAt(Date.now() + 900_000, `${counter.calls}${plan.current}`);
        return new Promise((resolve) => {
          setTimeout(() => resolve(token), 1_000);
        });
      },
    });
    const seconds = (count: number) =>
      sequence(
        Array.from({ length: count * 2 }, (_, step) => step),
        async () => {
          context.mock.timers.tick(500);
          await flush();
        },
      );
    await seconds(1);
    await secure.ready;
    const scheduled = secure.refreshToken();
    await seconds(0.5);
    plan.current = 'pro';
    const requested = secure.refreshToken();
    await seconds(3);
    await Promise.all([scheduled, requested]);
    assert.equal(counter.calls, 3);
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(sent.headers?.['x-mapbox-secure-token']), /\.signature3pro$/);
    secure.stop();
  });

  it('uses a late answer after its own refreshToken() call failed, instead of asking again and again', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: () => {
        counter.calls += 1;
        const token = tokenExpiringAt(Date.now() + 900_000, String(counter.calls));
        if (counter.calls === 1) return Promise.resolve(token);
        return new Promise((resolve) => {
          setTimeout(() => resolve(token), 16_000);
        });
      },
    });
    await secure.ready;
    void secure.refreshToken().catch(() => undefined);
    await sequence(
      Array.from({ length: 60 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.equal(counter.calls, 2);
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(sent.headers?.['x-mapbox-secure-token']), /\.signature2$/);
    secure.stop();
  });

  it('reports an unusable token from a retry at once, even while an older call still hangs', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const errors: unknown[] = [];
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: (error) => errors.push(error),
      getToken: () => {
        counter.calls += 1;
        return counter.calls === 1 ? new Promise<never>(() => undefined) : Promise.resolve('sk.secret.token');
      },
    });
    secure.ready.catch(() => undefined);
    void Promise.resolve(secure.transformRequest(tileUrl())).catch(() => undefined);
    await sequence(
      Array.from({ length: 18 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.equal(counter.calls, 2);
    assert.match(String(errors.at(-1)), /secret or temporary token/);
    secure.stop();
  });

  it('keeps serving the current token while the token endpoint hangs, once an attempt has failed', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: ({ signal }) => {
        counter.calls += 1;
        if (counter.calls === 1) return Promise.resolve(tokenExpiringAt(clock.wall + 900_000, 'good', clock.wall));
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        });
      },
    });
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
    const first = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await seconds(16);
    assert.ok(first.value, 'served once the first attempt failed');
    await seconds(3);
    assert.equal(counter.calls, 3, 'a retry is running and hanging');
    const second = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await flush();
    assert.match(String(second.value?.headers?.['x-mapbox-secure-token']), /\.signaturegood$/);
    secure.stop();
  });

  it('ignores an onTokenError that rejects, as it ignores one that throws', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const reports = { count: 0 };
    try {
      const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
        baseUrl: isolation.base,
        onTokenError: async () => {
          reports.count += 1;
          throw new Error('error tracker down');
        },
        getToken: async () => {
          throw new Error('token endpoint down');
        },
      });
      secure.ready.catch(() => undefined);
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
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 1_700_000_000_000 };
    context.mock.method(Date, 'now', () => clock.now);
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => {
        counter.calls += 1;
        if (counter.calls === 2) throw new Error('network still waking up');
        return { token: `pk.token${counter.calls}.signature`, expiresAt: Date.now() + 900_000 };
      },
    });
    await secure.ready;
    clock.now += 7_200_000;
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await flush();
    assert.equal(counter.calls, 2);
    context.mock.timers.tick(2_000);
    await flush();
    await flush();
    assert.equal(waiting.value?.headers?.['x-mapbox-secure-token'], 'pk.token3.signature');
  });

  it('abandons a getToken call that never finishes, and tries again', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const signals: AbortSignal[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      tokenTimeoutMs: 5_000,
      onTokenError: () => undefined,
      getToken: ({ signal }) => {
        signals.push(signal);
        return signals.length === 1
          ? new Promise(() => undefined)
          : Promise.resolve({ token: 'pk.token2.signature', expiresAt: Date.now() + 900_000 });
      },
    });
    const ready = assert.rejects(secure.ready, /getToken\(\) did not finish within 5000 ms/);
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await flush();
    context.mock.timers.tick(5_000);
    await ready;
    assert.equal(signals[0]?.aborted, true);
    context.mock.timers.tick(2_000);
    await flush();
    await flush();
    assert.equal(waiting.value?.headers?.['x-mapbox-secure-token'], 'pk.token2.signature');
  });

  it('keeps at most two getToken calls open when they ignore the signal, and uses a late answer', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const answers: PromiseWithResolvers<{ token: string; expiresAt: number }>[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      tokenTimeoutMs: 5_000,
      onTokenError: () => undefined,
      getToken: () => {
        const answer = Promise.withResolvers<{ token: string; expiresAt: number }>();
        answers.push(answer);
        return answer.promise;
      },
    });
    const ready = assert.rejects(secure.ready, /did not finish within 5000 ms/);
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await sequence(
      Array.from({ length: 19 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    await ready;
    assert.equal(answers.length, 2, 'no pile-up of hung calls');
    answers[0]?.resolve({ token: 'pk.late.signature', expiresAt: Date.now() + 900_000 });
    await sequence(
      Array.from({ length: 12 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.equal(waiting.value?.headers?.['x-mapbox-secure-token'], 'pk.late.signature');
  });

  it('tries a fresh getToken call once hung ones have been stuck for four timeouts', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      tokenTimeoutMs: 5_000,
      onTokenError: () => undefined,
      getToken: () => {
        counter.calls += 1;
        return counter.calls <= 2
          ? new Promise(() => undefined)
          : Promise.resolve({ token: 'pk.recovered.signature', expiresAt: Date.now() + 900_000 });
      },
    });
    secure.ready.catch(() => undefined);
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await sequence(
      Array.from({ length: 60 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.equal(waiting.value?.headers?.['x-mapbox-secure-token'], 'pk.recovered.signature');
    assert.equal(counter.calls, 3);
  });

  it('takes a token from a newer call when an older abandoned one fails meanwhile', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const answers: PromiseWithResolvers<{ token: string; expiresAt: number }>[] = [];
    const errors: unknown[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      tokenTimeoutMs: 5_000,
      onTokenError: (error) => errors.push(error),
      getToken: () => {
        const answer = Promise.withResolvers<{ token: string; expiresAt: number }>();
        answers.push(answer);
        return answer.promise;
      },
    });
    secure.ready.catch(() => undefined);
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    const advance = (seconds: number) =>
      sequence(
        Array.from({ length: seconds }, (_, second) => second),
        async () => {
          context.mock.timers.tick(1_000);
          await flush();
        },
      );
    await advance(17);
    answers[0]?.reject(new Error('the old request finally failed'));
    await flush();
    answers[1]?.resolve({ token: 'pk.newer.signature', expiresAt: Date.now() + 900_000 });
    await advance(1);
    assert.equal(waiting.value?.headers?.['x-mapbox-secure-token'], 'pk.newer.signature');
    assert.equal(errors.length, 1, 'only the abandoned second attempt counts as a failure');
  });

  it('cancels a pending getToken call when stopped', async () => {
    const signals: AbortSignal[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: ({ signal }) => {
        signals.push(signal);
        return new Promise(() => undefined);
      },
    });
    await flush();
    secure.stop();
    assert.equal(signals[0]?.aborted, true);
    await assert.rejects(secure.ready, /stopped before the first token arrived/);
  });

  it('treats a token clock that was set back as expired once its lifetime has passed', async (context) => {
    const clock = { wall: 1_700_000_000_000, monotonic: 1_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        return { token: `pk.token${counter.calls}.signature`, expiresAt: Date.now() + 900_000 };
      },
    });
    await secure.ready;
    clock.wall -= 3_600_000;
    clock.monotonic += 960_000;
    const request = await secure.transformRequest(tileUrl());
    assert.equal(request.headers?.['x-mapbox-secure-token'], 'pk.token2.signature');
  });

  it('keeps maps working, without refetching in a loop, when the device clock runs ahead of token expiry', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        return { token: `pk.opaque${counter.calls}.signature`, expiresAt: Date.now() - 300_000 };
      },
    });
    await secure.ready;
    assert.equal((await secure.transformRequest(tileUrl())).headers?.['x-mapbox-secure-token'], 'pk.opaque1.signature');
    await sequence(
      Array.from({ length: 60 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(counter.calls >= 3 && counter.calls <= 5, `fetched ${counter.calls} tokens in a minute`);
  });

  it('refuses tokens whose own lifetime is under 10 seconds, instead of refetching them in a loop', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const errors: unknown[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: (error) => errors.push(error),
      getToken: async () => {
        counter.calls += 1;
        return tokenExpiringAt(Date.now() + 8_000);
      },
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
    const opaque = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => 'session_abc123',
    });
    const secrets = ['sk.eyJ1IjoieCJ9.x', 'SK.eyJ1IjoieCJ9.x', ' sk.eyJ1IjoieCJ9.x', 'tk.eyJ1IjoieCJ9.x'].map(
      (secret) => secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, getToken: async () => secret }),
    );
    await opaque.ready;
    assert.equal((await opaque.transformRequest(tileUrl())).headers?.['x-mapbox-secure-token'], 'session_abc123');
    await Promise.all(secrets.map((secret) => assert.rejects(secret.ready, /secret or temporary token/)));
  });

  it('puts the token in model URLs only for GL JS versions that drop model request headers', async () => {
    const model = `${isolation.base}/models/v1/mapbox/tree.glb`;
    const transform = async (version: string) => {
      const secure = secureMapbox(
        { ...fakeMapboxgl().mapboxgl, version },
        { baseUrl: isolation.base, getToken: async () => 'pk.peruser.signature' },
      );
      await secure.ready;
      return [await secure.transformRequest(model, 'Model'), await secure.transformRequest(model, 'Tile')];
    };
    const [oldModel, oldOther] = await transform('3.31.0');
    const [newModel] = await transform('3.32.0');
    assert.deepEqual(oldModel, { url: `${model}?access_token=pk.peruser.signature` });
    assert.deepEqual(oldOther, { url: model, headers: { 'x-mapbox-secure-token': 'pk.peruser.signature' } });
    assert.deepEqual(newModel, { url: model, headers: { 'x-mapbox-secure-token': 'pk.peruser.signature' } });
  });

  it('recognizes endpoint URLs given relative to the page', async () => {
    Object.defineProperty(globalThis, 'location', {
      value: { href: 'https://app.example.com/maps/view' },
      configurable: true,
    });
    try {
      const secure = secureMapbox(fakeMapboxgl().mapboxgl, { getToken: async () => 'pk.peruser.signature' });
      await secure.ready;
      assert.deepEqual(await secure.transformRequest('/mapbox/styles/v1/mapbox/streets-v12?sku=101abcdefghij'), {
        url: 'https://app.example.com/mapbox/styles/v1/mapbox/streets-v12',
        headers: { 'x-mapbox-secure-sku': '101abcdefghij', 'x-mapbox-secure-token': 'pk.peruser.signature' },
      });
      assert.deepEqual(await secure.transformRequest('/elsewhere/data.json'), { url: '/elsewhere/data.json' });
    } finally {
      Reflect.deleteProperty(globalThis, 'location');
    }
  });

  it('keeps its retry timing when the device clock is set back during an outage', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 1_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => {
        counter.calls += 1;
        if (counter.calls === 1) throw new Error('offline');
        return { token: 'pk.back.signature', expiresAt: Date.now() + 900_000 };
      },
    });
    await assert.rejects(secure.ready, /offline/);
    clock.wall -= 3_600_000;
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await flush();
    clock.monotonic += 2_000;
    context.mock.timers.tick(2_000);
    await flush();
    await flush();
    assert.equal(waiting.value?.headers?.['x-mapbox-secure-token'], 'pk.back.signature');
  });

  it('keeps working when reading a decoder URL throws, as it does without WebAssembly', () => {
    const { mapboxgl, config } = fakeMapboxgl();
    Object.defineProperty(mapboxgl, 'meshoptUrl', {
      get: () => {
        throw new Error('WebAssembly not supported, cannot instantiate meshoptimizer');
      },
    });
    assert.doesNotThrow(() => secureMapbox(mapboxgl, { baseUrl: isolation.base }));
    assert.equal(config.apiUrl, isolation.base);
  });

  it('uses a token without iat for a short while when the device clock says it is nearly or already expired', async () => {
    const answers = await sequence([5_000, -60_000], async (left) => {
      const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
        baseUrl: isolation.base,
        getToken: async () => ({ token: `pk.left${left}.signature`, expiresAt: Date.now() + left }),
      });
      await secure.ready;
      return secure.transformRequest(tileUrl());
    });
    assert.deepEqual(
      answers.map((answer) => (answer as RequestParameters).headers?.['x-mapbox-secure-token']),
      ['pk.left5000.signature', 'pk.left-60000.signature'],
    );
  });

  it('keeps serving the map when onTokenError throws', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0, reported: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => {
        counter.reported += 1;
        throw new Error('the app error handler broke');
      },
      getToken: async () => {
        counter.calls += 1;
        if (counter.calls <= 2) throw new Error('token endpoint down');
        return 'pk.fine.signature';
      },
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
    assert.ok(counter.reported >= 1);
    assert.equal(waiting.value?.headers?.['x-mapbox-secure-token'], 'pk.fine.signature');
  });

  it('reports a failed background refresh once, even if the tab becomes visible meanwhile', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
    context.after(() => Reflect.deleteProperty(globalThis, 'document'));
    const answer = Promise.withResolvers<string>();
    const counter = { calls: 0, reported: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => {
        counter.reported += 1;
      },
      getToken: () => {
        counter.calls += 1;
        return counter.calls === 1
          ? Promise.resolve({ token: 'pk.first.signature', expiresAt: Date.now() + 60_000 })
          : answer.promise;
      },
    });
    await secure.ready;
    context.mock.timers.tick(30_000);
    await flush();
    page.dispatchEvent(new Event('visibilitychange'));
    answer.reject(new Error('token endpoint down'));
    await flush();
    await flush();
    assert.equal(counter.reported, 1);
  });

  it('lets GL JS abandon a request that is waiting for a token', async () => {
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: () => new Promise(() => undefined),
    });
    const controller = new AbortController();
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl(), 'Tile', { signal: controller.signal })));
    await flush();
    assert.equal(waiting.value, undefined);
    controller.abort();
    await flush();
    assert.deepEqual(waiting.value, { url: tileUrl() });
  });

  it('refreshes short-lived tokens early enough that map requests never wait for one', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(tokenExpiringAt(Date.now() + 10_000)), 2_000);
        }),
    });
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
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => ({
        token: tokenExpiringAt(Date.now() + 900_000),
        expiresAt: Math.floor(Date.now() / 1000),
      }),
    });
    await assert.rejects(secure.ready, /expiresAt in seconds; use epoch milliseconds/);
  });

  it('roots a relative baseUrl at the origin, as the server roots basePath', (context) => {
    Object.defineProperty(globalThis, 'location', {
      value: { href: 'https://app.example.com/maps/view' },
      configurable: true,
    });
    context.after(() => Reflect.deleteProperty(globalThis, 'location'));
    assert.equal(
      secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: 'api/mapbox' }).baseUrl,
      'https://app.example.com/api/mapbox',
    );
    assert.throws(() => secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: '//' }), /baseUrl must be a path/);
  });

  it('never keeps more than four getToken calls open, and reports a fast failure as itself', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0, hung: 0 };
    const errors: unknown[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      tokenTimeoutMs: 5_000,
      onTokenError: (error) => errors.push(error),
      getToken: () => {
        counter.calls += 1;
        if (counter.calls === 2) return Promise.reject(new Error('HTTP 401'));
        counter.hung += 1;
        return new Promise(() => undefined);
      },
    });
    secure.ready.catch(() => undefined);
    void secure.transformRequest(tileUrl());
    await sequence(
      Array.from({ length: 600 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(counter.hung <= 4, `${counter.hung} getToken calls left open`);
    assert.match(String(errors[0]), /HTTP 401/);
  });

  it('refreshes a token that carries no expiry as if it lived ten minutes', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        return `opaque-session-${counter.calls}`;
      },
    });
    await secure.ready;
    context.mock.timers.tick(449_000);
    await flush();
    assert.equal(counter.calls, 1);
    context.mock.timers.tick(2_000);
    await flush();
    assert.equal(counter.calls, 2);
  });

  it('does not report a failure twice when its refresh timer fires during a refresh already running', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const answer = Promise.withResolvers<string>();
    const counter = { calls: 0, reported: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => {
        counter.reported += 1;
      },
      getToken: () => {
        counter.calls += 1;
        return counter.calls === 1
          ? Promise.resolve({ token: 'pk.first.signature', expiresAt: Date.now() + 60_000 })
          : answer.promise;
      },
    });
    await secure.ready;
    context.mock.timers.tick(29_000);
    const refreshing = secure.refreshToken().catch(() => undefined);
    context.mock.timers.tick(2_000);
    await flush();
    answer.reject(new Error('token endpoint down'));
    await refreshing;
    await flush();
    assert.equal(counter.reported, 0, 'the failure belongs to the refreshToken() call that started it');
  });

  it('cancels a getToken call that is no longer needed, and never calls getToken after stop()', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const answers: PromiseWithResolvers<string>[] = [];
    const signals: AbortSignal[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      tokenTimeoutMs: 5_000,
      onTokenError: () => undefined,
      getToken: ({ signal }) => {
        signals.push(signal);
        const answer = Promise.withResolvers<string>();
        answers.push(answer);
        return answer.promise;
      },
    });
    secure.ready.catch(() => undefined);
    void secure.transformRequest(tileUrl());
    await flush();
    context.mock.timers.tick(5_000);
    await flush();
    context.mock.timers.tick(2_000);
    await flush();
    assert.equal(signals.length, 2);
    answers[0]?.resolve('pk.late.signature');
    await flush();
    await flush();
    assert.equal(signals[1]?.aborted, true);
    const counter = { calls: 0 };
    const stopped = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        return 'pk.never.signature';
      },
    });
    stopped.stop();
    await flush();
    assert.equal(counter.calls, 0);
  });

  it('refreshes when the tab becomes visible after the device slept past expiry', async (context) => {
    const clock = { wall: 1_700_000_000_000, monotonic: 1_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
    context.after(() => Reflect.deleteProperty(globalThis, 'document'));
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        return { token: `pk.token${counter.calls}.signature`, expiresAt: Date.now() + 900_000 };
      },
    });
    await secure.ready;
    clock.wall += 7_200_000;
    page.dispatchEvent(new Event('visibilitychange'));
    await flush();
    assert.equal(counter.calls, 2);
  });

  it('keeps using a token handed back again when its expiry is unknown or moves forward', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const answers: (() => ClientTokenResponse)[] = [
      () => 'pk.opaque.signature',
      () => ({ token: 'pk.sliding.signature', expiresAt: Date.now() + 120_000 }),
    ];
    const waited = await sequence(answers, async (answer) => {
      const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
        baseUrl: isolation.base,
        onTokenError: () => undefined,
        getToken: async () => answer(),
      });
      await secure.ready;
      await sequence(
        Array.from({ length: 1_800 }, (_, second) => second),
        async () => {
          context.mock.timers.tick(1_000);
          await flush();
        },
      );
      return secure.transformRequest(tileUrl()) instanceof Promise;
    });
    assert.deepEqual(waited, [false, false]);
  });

  it('keeps the real expiry of a cached token that a new instance gets after a remount', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const cached = tokenExpiringAt(Date.now() + 900_000);
    const options = { baseUrl: isolation.base, onTokenError: () => undefined, getToken: async () => cached };
    const first = secureMapbox(fakeMapboxgl().mapboxgl, options);
    await first.ready;
    context.mock.timers.tick(600_000);
    first.stop();
    const second = secureMapbox(fakeMapboxgl().mapboxgl, options);
    await second.ready;
    await sequence(
      Array.from({ length: 296 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(second.transformRequest(tileUrl()) instanceof Promise, 'a request near the real expiry waits');
  });

  it('refuses the placeholder token from getToken', async () => {
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => PLACEHOLDER_TOKEN,
    });
    await assert.rejects(secure.ready, /returned the placeholder token/);
  });

  it('says why getToken is not called again once hung calls fill every slot', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const errors: unknown[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      tokenTimeoutMs: 1_000,
      onTokenError: (error) => errors.push(error),
      getToken: () => {
        counter.calls += 1;
        return new Promise(() => undefined);
      },
    });
    secure.ready.catch(() => undefined);
    void secure.transformRequest(tileUrl());
    await sequence(
      Array.from({ length: 120 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.equal(counter.calls, 4);
    assert.match(String(errors.at(-1)), /earlier getToken\(\) calls are still running/);
  });

  it('gives up on a request without an abort signal after five minutes, and stops polling getToken', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => {
        counter.calls += 1;
        throw new Error('HTTP 401');
      },
    });
    secure.ready.catch(() => undefined);
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    const tick = (seconds: number) =>
      sequence(
        Array.from({ length: seconds }, (_, second) => second),
        async () => {
          context.mock.timers.tick(1_000);
          await flush();
        },
      );
    await tick(299);
    assert.equal(waiting.value, undefined);
    await tick(2);
    assert.deepEqual(waiting.value, { url: tileUrl() });
    const polled = counter.calls;
    await tick(600);
    assert.ok(counter.calls - polled <= 1, `getToken was called ${counter.calls - polled} more times`);
  });

  it('never uses a token past its exp during an outage, even one issued late in a second', async (context) => {
    const issued = 1_700_000_000_900;
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: issued });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const token = tokenExpiringAt(issued + 60_000, '1', issued);
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => {
        counter.calls += 1;
        if (counter.calls > 1) throw new Error('token endpoint down');
        return token;
      },
    });
    await secure.ready;
    await sequence(
      Array.from({ length: 59 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    context.mock.timers.tick(400);
    await flush();
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await flush();
    assert.equal(waiting.value, undefined, 'a request just after exp waits instead of carrying the expired token');
  });

  it('waits rather than hand out a token about to expire during an outage', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => {
        counter.calls += 1;
        if (counter.calls > 1) throw new Error('token endpoint down');
        return tokenExpiringAt(Date.now() + 60_000);
      },
    });
    await secure.ready;
    await sequence(
      Array.from({ length: 57 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    context.mock.timers.tick(500);
    await flush();
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await flush();
    assert.equal(waiting.value, undefined, 'a token 1.5 s from expiry is not handed out');
  });

  it('leaves no abort listeners on a caller signal once its requests got a token', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => {
        counter.calls += 1;
        if (counter.calls === 1) throw new Error('token endpoint down');
        return tokenExpiringAt(Date.now() + 900_000);
      },
    });
    secure.ready.catch(() => undefined);
    const controller = new AbortController();
    const results = Array.from({ length: 5 }, () =>
      settled(Promise.resolve(secure.transformRequest(tileUrl(), 'Unknown', { signal: controller.signal }))),
    );
    await sequence(
      Array.from({ length: 5 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(results.every((result) => result.value?.headers?.['x-mapbox-secure-token'] !== undefined));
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
        assert.rejects(
          secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, getToken: async () => answer }).ready,
          /far beyond any date/,
        ),
      ),
    );
  });

  it('does not credit a very late answer with a lifetime starting when it arrived', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: () => {
        counter.calls += 1;
        if (counter.calls > 1) return Promise.reject(new Error('token endpoint down'));
        const issued = tokenExpiringAt(Date.now() + 900_000);
        return new Promise((resolve) => {
          setTimeout(() => resolve(issued), 12 * 60_000);
        });
      },
    });
    secure.ready.catch(() => undefined);
    await sequence(
      Array.from({ length: 16 * 60 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(secure.transformRequest(tileUrl()) instanceof Promise, 'the token issued 16 minutes ago is not sent');
  });

  it('accepts the same 10-second token twice within a second, as two maps on one page may get it', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const shared = tokenExpiringAt(Date.now() + 10_000);
    const options = { baseUrl: isolation.base, getToken: async () => shared };
    await secureMapbox(fakeMapboxgl().mapboxgl, options).ready;
    context.mock.timers.tick(300);
    await secureMapbox(fakeMapboxgl().mapboxgl, options).ready;
  });

  it('remembers an expired token even after other tokens arrive, so handing it back later is refused', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const cached = tokenExpiringAt(Date.now() + 900_000, 'cached');
    const first = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, getToken: async () => cached });
    await first.ready;
    first.stop();
    context.mock.timers.tick(2 * 60 * 60_000);
    await secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => tokenExpiringAt(Date.now() + 900_000, 'fresh'),
    }).ready;
    const again = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => cached,
    });
    await assert.rejects(again.ready, /gave before/);
  });

  it('trims a token, refuses characters a header cannot carry, and takes a Date as expiresAt', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const trimmed = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => 'pk.trimmed.signature\n',
    });
    await trimmed.ready;
    assert.equal(
      (await trimmed.transformRequest(tileUrl())).headers?.['x-mapbox-secure-token'],
      'pk.trimmed.signature',
    );
    await Promise.all(
      ['pk.line\nbreak.signature', 'pk.café.signature'].map((token) =>
        assert.rejects(
          secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, getToken: async () => token }).ready,
          /cannot go in a request header/,
        ),
      ),
    );
    const counter = { calls: 0 };
    const dated = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        return { token: `pk.dated${counter.calls}.signature`, expiresAt: new Date(Date.now() + 60_000) };
      },
    });
    await dated.ready;
    await sequence(
      Array.from({ length: 31 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.equal(counter.calls, 2, 'a 60-second Date expiry is refreshed at half its life');
  });

  it('reports no map session for a tile abandoned while the first token was on its way', async (context) => {
    const reports: string[] = [];
    context.mock.method(globalThis, 'fetch', async (url: string) => {
      reports.push(url);
      return new Response(null, { status: 200 });
    });
    const answer: { resolve?: (token: string) => void } = {};
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: () =>
        new Promise<string>((resolve) => {
          answer.resolve = resolve;
        }),
    });
    const controller = new AbortController();
    const tile = `${isolation.base}/v4/mapbox.mapbox-streets-v8/1/0/0.vector.pbf?sku=101abandoned1&access_token=${PLACEHOLDER_TOKEN}`;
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
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => tokenExpiringAt(clock.wall + 900_000, String(clock.wall), clock.wall),
    });
    await secure.ready;
    clock.wall -= 24 * 60 * 60_000;
    assert.equal(typeof secure.transformRequest(tileUrl()), 'object', 'still valid right after the clock change');
    clock.wall += 2 * 60 * 60_000;
    assert.ok(secure.transformRequest(tileUrl()) instanceof Promise, 'two hours of sleep later, the token is expired');
  });

  it('waits for a fresh token after the clock jumps, even when a set-back hides a sleep', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        return tokenExpiringAt(clock.wall + 900_000, String(counter.calls), clock.wall);
      },
    });
    await secure.ready;
    clock.wall += 30 * 60_000 - 60 * 60_000;
    const waiting = secure.transformRequest(tileUrl());
    assert.ok(waiting instanceof Promise, 'the token is not trusted after a jump');
    assert.equal((await waiting).headers?.['x-mapbox-secure-token']?.includes('.signature2'), true);
    assert.equal(counter.calls, 2);
  });

  it('does not hand waiting requests a token that answered too late to be usable', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: () => {
        counter.calls += 1;
        if (counter.calls > 1) return new Promise(() => undefined);
        const late = tokenExpiringAt(Date.now() + 10_000, 'late');
        return new Promise((resolve) => {
          setTimeout(() => resolve(late), 20_000);
        });
      },
    });
    secure.ready.catch(() => undefined);
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await sequence(
      Array.from({ length: 21 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.equal(waiting.value, undefined);
  });

  it('dates a token shared by a deduplicating getToken from the oldest call that received it', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const shared: { fetch?: Promise<string> } = {};
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => {
        if (shared.fetch !== undefined) return shared.fetch;
        const token = tokenExpiringAt(Date.now() + 20_000, 'shared');
        shared.fetch = new Promise((resolve) => {
          setTimeout(() => resolve(token), 40_000);
        });
        const first = await shared.fetch;
        return await Promise.resolve(first);
      },
    });
    secure.ready.catch(() => undefined);
    void Promise.resolve(secure.transformRequest(tileUrl())).catch(() => undefined);
    await sequence(
      Array.from({ length: 41 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(
      secure.transformRequest(tileUrl()) instanceof Promise,
      'the token was issued when the first call started, so it has already expired',
    );
  });

  it('advises longer-lived tokens, not passing signal on, when a slow answer still came within tokenTimeoutMs', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      tokenTimeoutMs: 30_000,
      getToken: () => {
        const token = tokenExpiringAt(Date.now() + 10_000, 'slow');
        return new Promise((resolve) => {
          setTimeout(() => resolve(token), 20_000);
        });
      },
    });
    const outcome = secure.ready.catch((error: unknown) => error);
    await sequence(
      Array.from({ length: 21 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    const failure = String(await outcome);
    assert.match(failure, /answered so late \(after 20 s\)/);
    assert.match(failure, /longer-lived tokens/);
    assert.doesNotMatch(failure, /signal/);
  });

  it('reports a late answer as late, not as a token given before, however many times it is looked at', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const errors: unknown[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: (error) => errors.push(error),
      getToken: () => {
        const late = tokenExpiringAt(Date.now() + 12_000, 'late');
        return new Promise((resolve) => {
          setTimeout(() => resolve(late), 20_000);
        });
      },
    });
    secure.ready.catch(() => undefined);
    await sequence(
      Array.from({ length: 21 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    const messages = errors.map(String);
    assert.ok(
      messages.some((message) => /answered so late .*pass `signal` on/.test(message)),
      String(messages),
    );
    assert.ok(!messages.some((message) => /gave before/.test(message)), String(messages));
  });

  it('blames a sleep, not the signal, for an answer that arrives before its overdue timeout fires', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const answers: ((token: string) => void)[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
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
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: ({ signal }) => {
        counter.calls += 1;
        const first = counter.calls === 1;
        const token = first
          ? tokenExpiringAt(Date.now() + 20_000, 'stale')
          : tokenExpiringAt(Date.now() + 900_000, 'newer');
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(token), first ? 30_000 : 14_000);
          if (!first) {
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(signal.reason);
            });
          }
        });
      },
    });
    secure.ready.catch(() => undefined);
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await sequence(
      Array.from({ length: 32 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.match(String(waiting.value?.headers?.['x-mapbox-secure-token']), /\.signaturenewer$/);
  });

  it('asks again for a token when the device slept during the getToken call, since it may predate the sleep', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        if (counter.calls > 1) return tokenExpiringAt(clock.wall + 900_000, 'fresh', clock.wall);
        const issuedBeforeSleep = tokenExpiringAt(clock.wall + 900_000, 'old', clock.wall);
        clock.wall += 20 * 60_000;
        return issuedBeforeSleep;
      },
    });
    await secure.ready;
    const sent = secure.transformRequest(tileUrl());
    assert.ok(!(sent instanceof Promise));
    assert.match(String(sent.headers?.['x-mapbox-secure-token']), /\.signaturefresh$/);
    assert.equal(counter.calls, 2);
  });

  it('accepts a token issued again after a sleep during its call, even within the same second', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const tokens = createClientTokens({ secret: 'client-test-secret-that-is-long-enough-0123', ttlSeconds: 900 });
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        if (counter.calls === 1) clock.wall += 20 * 60_000;
        return tokens.issue({ sub: 'user' });
      },
    });
    await secure.ready;
    assert.equal(counter.calls, 2);
  });

  it('refuses a cached token handed back after a sleep during its call, since it may have expired meanwhile', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const cached = tokenExpiringAt(clock.wall + 20_000, 'cached', clock.wall);
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => {
        counter.calls += 1;
        if (counter.calls === 1) clock.wall += 60 * 60_000;
        else Object.assign(clock, { wall: clock.wall + 8_000, monotonic: clock.monotonic + 8_000 });
        return cached;
      },
    });
    await assert.rejects(secure.ready, /gave before/);
    assert.equal(counter.calls, 2);
  });

  it('refuses a token without iat that arrives late with little time left, instead of trusting it for 30 seconds', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const errors: unknown[] = [];
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: (error) => errors.push(error),
      getToken: () => {
        counter.calls += 1;
        if (counter.calls > 1) return new Promise(() => undefined);
        return new Promise((resolve) => {
          setTimeout(() => resolve({ token: 'pk.opaque.late', expiresAt: Date.now() + 5_000 }), 20_000);
        });
      },
    });
    secure.ready.catch(() => undefined);
    await sequence(
      Array.from({ length: 21 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(secure.transformRequest(tileUrl()) instanceof Promise, 'the late token is not used');
    assert.match(String(errors.at(-1)), /answered so late/);
  });

  it('never revives a token handed back after a set-back and a sleep it saw separately', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const cached = tokenExpiringAt(clock.wall + 900_000, 'cached', clock.wall);
    const errors: unknown[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: (error) => errors.push(error),
      getToken: async () => cached,
    });
    await secure.ready;
    clock.wall -= 10 * 60_000;
    const afterSetBack = await secure.transformRequest(tileUrl());
    assert.match(String(afterSetBack.headers?.['x-mapbox-secure-token']), /\.signaturecached$/);
    clock.wall += 15 * 60_000;
    const afterSleep = settled(Promise.resolve(secure.transformRequest(tileUrl())));
    await flush();
    await flush();
    assert.equal(afterSleep.value, undefined, 'the token expired during the sleep');
    assert.match(String(errors.at(-1)), /gave before/);
  });

  it('tells apart tokens from servers whose clocks differ, even with the same iat and exp', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const issuedAt = Date.now();
    const counter = { calls: 0 };
    const errors: unknown[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: (error) => errors.push(error),
      getToken: async () => {
        counter.calls += 1;
        return tokenExpiringAt(issuedAt + 15_000, String(counter.calls), issuedAt);
      },
    });
    await secure.ready;
    await sequence(
      Array.from({ length: 8 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.deepEqual(errors, []);
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(sent.headers?.['x-mapbox-secure-token']), /\.signature2$/);
  });

  it('trusts a slow answer to be at most 15 seconds old, whatever tokenTimeoutMs is', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      tokenTimeoutMs: 60_000,
      getToken: () => {
        counter.calls += 1;
        const token = tokenExpiringAt(Date.now() + 60_000, String(counter.calls));
        return new Promise((resolve) => {
          setTimeout(() => resolve(token), 40_000);
        });
      },
    });
    const seconds = (count: number) =>
      sequence(
        Array.from({ length: count }, (_, second) => second),
        async () => {
          context.mock.timers.tick(1_000);
          await flush();
        },
      );
    await seconds(40);
    await secure.ready;
    await seconds(20);
    assert.equal(counter.calls, 2, 'refreshed as if the token had 34 seconds left, not 59');
  });

  it('remembers tokens per baseUrl, so another endpoint cannot push a remembered one out', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const cached = tokenExpiringAt(Date.now() + 900_000, 'cached');
    const first = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, getToken: async () => cached });
    await first.ready;
    first.stop();
    const counter = { calls: 0 };
    const other = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: `${isolation.base}-other`,
      getToken: async () => {
        counter.calls += 1;
        return tokenExpiringAt(Date.now() + 900_000, String(counter.calls), Date.now() - counter.calls * 1_000);
      },
    });
    await other.ready;
    await sequence(
      Array.from({ length: 260 }, (_, index) => index),
      () => other.refreshToken(),
    );
    other.stop();
    context.mock.timers.tick(2 * 60 * 60_000);
    const again = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => cached,
    });
    await assert.rejects(again.ready, /gave before/);
  });

  it("lets the README's stable wrapper move a request waiting on a stopped instance to the new one", async () => {
    const { mapboxgl } = fakeMapboxgl();
    const options = (getToken: () => Promise<string>) => ({
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken,
    });
    const holder = {
      current: secureMapbox(
        mapboxgl,
        options(() => new Promise<string>(() => undefined)),
      ),
    };
    const transformRequest: typeof holder.current.transformRequest = async (url, type, request) => {
      const instance = holder.current;
      const result = await instance.transformRequest(url, type, request);
      return instance === holder.current || request?.signal?.aborted ? result : transformRequest(url, type, request);
    };
    holder.current.ready.catch(() => undefined);
    const waiting = transformRequest(tileUrl(), 'Tile');
    await flush();
    const old = holder.current;
    holder.current = secureMapbox(
      mapboxgl,
      options(async () => tokenExpiringAt(Date.now() + 900_000, 'new')),
    );
    old.stop();
    const sent = await waiting;
    assert.match(String(sent.headers?.['x-mapbox-secure-token']), /\.signaturenew$/);
    holder.current.stop();
  });

  it('never lets a call older than an explicit refreshToken() answer late and replace its token', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const plan = { current: 'free', down: false };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: () => {
        counter.calls += 1;
        const call = counter.calls;
        if (call === 2) {
          return new Promise((resolve) => {
            setTimeout(() => resolve(tokenExpiringAt(Date.now() + 900_000, `${call}free`)), 78_000);
          });
        }
        if (plan.down) return Promise.reject(new Error('token endpoint down'));
        return Promise.resolve(tokenExpiringAt(Date.now() + 60_000, `${call}${plan.current}`));
      },
    });
    const seconds = (count: number) =>
      sequence(
        Array.from({ length: count }, (_, step) => step),
        async () => {
          context.mock.timers.tick(1_000);
          await flush();
        },
      );
    await flush();
    await secure.ready;
    secure.refreshToken().catch(() => undefined);
    await seconds(17);
    plan.current = 'pro';
    await secure.refreshToken().catch(() => undefined);
    await seconds(40);
    plan.down = true;
    await seconds(23);
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(sent.headers?.['x-mapbox-secure-token']), /pro$/);
    secure.stop();
  });

  it('refuses an expiresAt time without a time zone, which devices would read in their own', async () => {
    const tokenFor = (expiresAt: string) =>
      secureMapbox(fakeMapboxgl().mapboxgl, {
        baseUrl: isolation.base,
        onTokenError: () => undefined,
        getToken: async () => ({ token: 'pk.zoned.signature', expiresAt }),
      }).ready;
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
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const plan = { current: 'free' };
    const delays = [0, 16_500, 2_000];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: () => {
        const delay = delays[counter.calls] ?? 0;
        counter.calls += 1;
        const token = tokenExpiringAt(Date.now() + 900_000, `${counter.calls}${plan.current}`);
        return new Promise((resolve) => {
          setTimeout(() => resolve(token), delay);
        });
      },
    });
    const seconds = (count: number) =>
      sequence(
        Array.from({ length: count * 2 }, (_, step) => step),
        async () => {
          context.mock.timers.tick(500);
          await flush();
        },
      );
    await seconds(0.5);
    await secure.ready;
    secure.refreshToken().catch(() => undefined);
    await seconds(16);
    plan.current = 'pro';
    const upgraded = secure.refreshToken();
    await seconds(3);
    await upgraded;
    const sent = await secure.transformRequest(tileUrl());
    assert.match(String(sent.headers?.['x-mapbox-secure-token']), /\.signature3pro$/);
    secure.stop();
  });

  it('refuses an expiresAt string that is not a date', async () => {
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => ({ token: 'pk.numeric.signature', expiresAt: '1796623876000' }),
    });
    await assert.rejects(secure.ready, /expiresAt that is not a date/);
    await Promise.all(
      [Number.NaN, new Date(Number.NaN), true, {}].map((expiresAt) =>
        assert.rejects(
          secureMapbox(fakeMapboxgl().mapboxgl, {
            baseUrl: isolation.base,
            getToken: async () => ({ token: 'pk.odd.signature', expiresAt: expiresAt as never }),
          }).ready,
          /expiresAt that is not a date/,
        ),
      ),
    );
  });

  it('keeps the real expiry of a token handed back to a new instance after the device slept', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const cached = tokenExpiringAt(clock.wall + 900_000, '1', clock.wall);
    const options = { baseUrl: isolation.base, onTokenError: () => undefined, getToken: async () => cached };
    const first = secureMapbox(fakeMapboxgl().mapboxgl, options);
    await first.ready;
    clock.wall += 14 * 60_000;
    first.stop();
    const second = secureMapbox(fakeMapboxgl().mapboxgl, options);
    await second.ready;
    clock.wall += 2 * 60_000;
    clock.monotonic += 2 * 60_000;
    assert.ok(second.transformRequest(tileUrl()) instanceof Promise, 'a request after the real expiry waits');
  });

  it('refreshes on becoming visible when the device slept past the refresh point but not the expiry', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { wall: 1_700_000_000_000, monotonic: 5_000 };
    context.mock.method(Date, 'now', () => clock.wall);
    context.mock.method(performance, 'now', () => clock.monotonic);
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
    context.after(() => Reflect.deleteProperty(globalThis, 'document'));
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      getToken: async () => {
        counter.calls += 1;
        return tokenExpiringAt(clock.wall + 900_000, String(counter.calls), clock.wall);
      },
    });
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
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_100 });
    context.mock.method(performance, 'now', () => Date.now());
    const errors: unknown[] = [];
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: (error) => errors.push(error),
      getToken: async () => tokenExpiringAt(Date.now() + 10_000, String(Date.now()), Date.now()),
    });
    await secure.ready;
    context.mock.timers.tick(1_500);
    await secure.refreshToken();
    await sequence(
      Array.from({ length: 60 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.deepEqual(errors, []);
  });

  it("accepts fresh tokens after the issuer's clock steps back, in the same and in new instances", async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const issuer = { aheadMs: 20 * 60_000 };
    const options = {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () =>
        tokenExpiringAt(Date.now() + issuer.aheadMs + 900_000, String(issuer.aheadMs), Date.now() + issuer.aheadMs),
    };
    const first = secureMapbox(fakeMapboxgl().mapboxgl, options);
    await first.ready;
    issuer.aheadMs = 0;
    context.mock.timers.tick(60_000);
    await first.refreshToken();
    first.stop();
    await secureMapbox(fakeMapboxgl().mapboxgl, options).ready;
  });

  it('keeps the real expiry of a token that getToken hands back again', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const cached = tokenExpiringAt(Date.now() + 900_000);
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => cached,
    });
    await secure.ready;
    await sequence(
      Array.from({ length: 896 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(secure.transformRequest(tileUrl()) instanceof Promise, 'a request near the real expiry waits');
  });

  it('stops polling getToken once every waiting request has been abandoned', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    context.mock.method(performance, 'now', () => Date.now());
    const counter = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: isolation.base,
      onTokenError: () => undefined,
      getToken: async () => {
        counter.calls += 1;
        throw new Error('HTTP 401');
      },
    });
    secure.ready.catch(() => undefined);
    const controller = new AbortController();
    const waiting = settled(Promise.resolve(secure.transformRequest(tileUrl(), 'Tile', { signal: controller.signal })));
    await flush();
    controller.abort();
    await flush();
    assert.deepEqual(waiting.value, { url: tileUrl() });
    await sequence(
      Array.from({ length: 600 }, (_, second) => second),
      async () => {
        context.mock.timers.tick(1_000);
        await flush();
      },
    );
    assert.ok(counter.calls <= 3, `getToken was called ${counter.calls} times for a request nobody waits for`);
  });

  it('accepts an optional abort signal that may be undefined', async () => {
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base });
    const maybe: AbortSignal | undefined = undefined;
    assert.ok(await secure.transformRequest(tileUrl(), 'Tile', { signal: maybe }));
  });

  it('refuses options it does not know, so a typo is not silently ignored', () => {
    assert.throws(() => secureMapbox(fakeMapboxgl().mapboxgl, { baseURL: '/x' } as never), /has no option "baseURL"/);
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
      assert.throws(() => secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl }), /baseUrl must be a path/);
    });
  });

  it('refuses GL JS builds it cannot secure, with a clear message', () => {
    const versioned = (version: string) => ({ ...fakeMapboxgl().mapboxgl, version });
    assert.throws(
      () => secureMapbox(versioned('3.25.0'), { baseUrl: isolation.base }),
      /3\.25\.0 is not supported; use 3\.26/,
    );
    assert.throws(() => secureMapbox(versioned('2.15.0'), { baseUrl: isolation.base }), /2\.15\.0 is not supported/);
    assert.throws(
      () => secureMapbox({} as MapboxGlNamespace, { baseUrl: isolation.base }),
      /could not configure Mapbox GL JS/,
    );
    assert.throws(() => secureMapbox(versioned('v3.36.0'), { baseUrl: isolation.base }), /v3\.36\.0 is not supported/);
    assert.throws(
      () =>
        secureMapbox(fakeMapboxgl().mapboxgl, {
          baseUrl: isolation.base,
          staticAssetsOrigin: 'https://cdn.example.com/vendor',
        }),
      /staticAssetsOrigin must be an http\(s\) origin/,
    );
    assert.throws(
      () =>
        secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, staticAssetsOrigin: 'wss://cdn.example.com' }),
      /staticAssetsOrigin must be an http\(s\) origin/,
    );
    assert.throws(
      () => secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, tokenTimeoutMs: 0.5 }),
      /tokenTimeoutMs must be between 1/,
    );
    const frozen = Object.freeze({ version: '3.36.0', accessToken: null, baseApiUrl: 'https://api.mapbox.com' });
    assert.throws(() => secureMapbox(frozen, { baseUrl: isolation.base }), /could not configure Mapbox GL JS/);
    assert.throws(
      () => secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, staticAssetsOrigin: 'cdn.example.com' }),
      /staticAssetsOrigin must be an http\(s\) origin/,
    );
    assert.throws(
      () => secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, getToken: 'x' as never }),
      /getToken must be a function/,
    );
    assert.throws(
      () => secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: isolation.base, onTokenError: 'x' as never }),
      /onTokenError must be a function/,
    );
    const untouched = fakeMapboxgl();
    assert.throws(
      () => secureMapbox(untouched.mapboxgl, { baseUrl: isolation.base, tokenTimeoutMs: 0 }),
      /tokenTimeoutMs must be between 1/,
    );
    assert.equal(untouched.config.apiUrl, 'https://api.mapbox.com', 'GL JS is left alone when the options are wrong');
  });
});
