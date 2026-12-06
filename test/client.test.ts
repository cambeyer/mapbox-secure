import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import {
  secureMapbox as createSecureMapbox,
  type MapboxGlNamespace,
  PLACEHOLDER_TOKEN,
  type SecureMapbox,
} from '../src/client/index.ts';
import { sequence } from './helpers.ts';

const created: SecureMapbox[] = [];
const secureMapbox = (...options: Parameters<typeof createSecureMapbox>) => {
  const secure = createSecureMapbox(...options);
  created.push(secure);
  return secure;
};

beforeEach(() => mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 })));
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

const base = 'https://app.example.com/mapbox';
const flush = () => new Promise(setImmediate);

describe('secureMapbox in cookie mode', () => {
  it('points GL JS at the endpoint with the placeholder token and keeps decoders on the CDN', async () => {
    const { mapboxgl, config } = fakeMapboxgl();
    mapboxgl.accessToken = 'pk.left-over-real-token';
    const secure = secureMapbox(mapboxgl, { baseUrl: `${base}/` });
    await secure.ready;
    assert.deepEqual([secure.baseUrl, config.apiUrl, config.accessToken], [base, base, PLACEHOLDER_TOKEN]);
    assert.equal(mapboxgl.dracoUrl, 'https://api.mapbox.com/mapbox-gl-js/draco_decoder_gltf_v1.5.6.wasm');
    assert.equal(mapboxgl.buildingGenUrl, 'https://api.mapbox.com/mapbox-gl-js/building-gen/building_gen_v1.2.6.wasm');
  });

  it('leaves self-hosted decoders alone and can keep them on your origin', () => {
    const custom = fakeMapboxgl();
    custom.mapboxgl.dracoUrl = 'https://cdn.example.com/draco.wasm';
    secureMapbox(custom.mapboxgl, { baseUrl: base });
    assert.equal(custom.mapboxgl.dracoUrl, 'https://cdn.example.com/draco.wasm');
    const sameOrigin = fakeMapboxgl();
    secureMapbox(sameOrigin.mapboxgl, { baseUrl: base, staticAssetsOrigin: false });
    assert.equal(sameOrigin.mapboxgl.dracoUrl, 'https://app.example.com/mapbox-gl-js/draco_decoder_gltf_v1.5.6.wasm');
  });

  it('moves sku and token out of endpoint URLs only, so tile URLs stay cacheable', () => {
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: base });
    assert.deepEqual(
      [
        `${base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?language=en&sku=101abcdefghij&access_token=${PLACEHOLDER_TOKEN}`,
        `${base}/styles/v1/mapbox/streets-v12?access_token=${PLACEHOLDER_TOKEN}`,
        'https://tiles.example.com/1/2/3.png?access_token=keep&sku=keep',
        'https://app.example.com/mapboxlookalike/x?sku=1',
      ].map((url) => secure.transformRequest(url)),
      [
        {
          url: `${base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?language=en`,
          headers: { 'x-mapbox-secure-sku': '101abcdefghij' },
        },
        { url: `${base}/styles/v1/mapbox/streets-v12`, headers: {} },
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
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: base });
    assert.deepEqual(secure.transformRequest(`${base}/styles/v1/mapbox/streets-v12`), {
      url: `${base}/styles/v1/mapbox/streets-v12`,
      headers: {},
    });
  });

  it('configures the mapbox-gl/esm module through its setters', () => {
    const calls: string[] = [];
    const draco = { url: 'https://app.example.com/mapbox-gl-js/draco.wasm' };
    secureMapbox(
      {
        setAccessToken: (token: string) => calls.push(token === PLACEHOLDER_TOKEN ? 'placeholder token' : token),
        setBaseApiUrl: (url: string) => calls.push(url),
        getDracoUrl: () => draco.url,
        setDracoUrl: (url: string) => {
          draco.url = url;
        },
      },
      { baseUrl: base },
    );
    assert.deepEqual(calls, [base, 'placeholder token']);
    assert.equal(draco.url, 'https://api.mapbox.com/mapbox-gl-js/draco.wasm');
  });

  it("unwraps a module's default export, and refuses an object it cannot configure", () => {
    const { mapboxgl, config } = fakeMapboxgl();
    secureMapbox({ default: mapboxgl }, { baseUrl: base });
    assert.deepEqual([config.apiUrl, config.accessToken], [base, PLACEHOLDER_TOKEN]);
    const inert = {
      get accessToken() {
        return null;
      },
      set accessToken(_value) {},
      get baseApiUrl() {
        return 'https://api.mapbox.com';
      },
      set baseApiUrl(_value) {},
    };
    assert.throws(() => secureMapbox(inert, { baseUrl: base }), /could not configure Mapbox GL JS/);
  });
});

describe('secureMapbox edge cases', () => {
  it('leaves raster-array URLs intact, because GL JS replaces their headers with a Range header', () => {
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: base });
    const url = `${base}/rasterarrays/v1/mapbox.gfs-winds/1/2/3.mrt?sku=101abcdefghij&access_token=${PLACEHOLDER_TOKEN}`;
    assert.deepEqual(secure.transformRequest(url), { url });
  });

  it('explains itself when run outside the browser', () => {
    assert.throws(() => secureMapbox(fakeMapboxgl().mapboxgl), /must run in the browser/);
  });

  it('holds tile requests during a token outage and releases them all with the next token', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const state = { calls: 0, failing: true };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: base,
      getToken: async () => {
        state.calls += 1;
        if (state.failing) throw new Error('offline');
        return 'pk.recovered.signature';
      },
    });
    await assert.rejects(secure.ready);
    const pending = Promise.all(
      Array.from({ length: 20 }, () =>
        secure.transformRequest(`${base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`),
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
    const state = { calls: 0, failing: false };
    secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: base,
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
  it('reports each GL JS map session once, retrying only after server errors', async (context) => {
    const reports: string[] = [];
    const statuses = [503, 200, 403];
    context.mock.method(globalThis, 'fetch', async (url: string) => {
      reports.push(url);
      return new Response(null, { status: statuses.shift() ?? 200 });
    });
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: base });
    const tile = (sessionSku: string, column: number) =>
      `${base}/v4/mapbox.mapbox-streets-v8/1/${column}/3.vector.pbf?sku=${sessionSku}&access_token=${PLACEHOLDER_TOKEN}`;
    const load = async (sessionSku: string, columns: number[]) => {
      await Promise.all(columns.map((column) => secure.transformRequest(tile(sessionSku, column))));
      await flush();
    };
    await load('101aaaaaaaaaa', [1]);
    await load('101aaaaaaaaaa', [2, 3, 4]);
    await load('101bbbbbbbbbb', [1, 2]);
    await load('101bbbbbbbbbb', [3]);
    assert.deepEqual(reports, [
      `${base}/map-sessions/v1?sku=101aaaaaaaaaa`,
      `${base}/map-sessions/v1?sku=101aaaaaaaaaa`,
      `${base}/map-sessions/v1?sku=101bbbbbbbbbb`,
    ]);
  });
});

describe('secureMapbox in token mode', () => {
  it('fetches a token before maps are created and sends it as a header', async () => {
    const { mapboxgl, config } = fakeMapboxgl();
    const token = tokenExpiringAt(Date.now() + 900_000);
    const secure = secureMapbox(mapboxgl, {
      baseUrl: base,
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
        secure.transformRequest(`${base}/styles/v1/mapbox/streets-v12?access_token=${PLACEHOLDER_TOKEN}`),
        secure.transformRequest(
          `${base}/rasterarrays/v1/mapbox.gfs-winds/1/2/3.mrt?sku=101abcdefghij&access_token=${PLACEHOLDER_TOKEN}`,
        ),
      ],
      [
        { url: `${base}/styles/v1/mapbox/streets-v12`, headers: { 'x-mapbox-secure-token': token } },
        { url: `${base}/rasterarrays/v1/mapbox.gfs-winds/1/2/3.mrt?sku=101abcdefghij&access_token=${token}` },
      ],
    );
    secure.stop();
    assert.deepEqual(secure.transformRequest(`${base}/styles/v1/mapbox/streets-v12`), {
      url: `${base}/styles/v1/mapbox/streets-v12`,
      headers: {},
    });
  });

  it('sends the token only to the endpoint itself, however a URL is spelled', async () => {
    const token = 'pk.user.signature';
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: base, getToken: async () => token });
    await secure.ready;
    const elsewhere = [
      `${base}/../redirect?to=https://evil.example.com`,
      `${base}/%2e%2e/redirect`,
      `${base}/.%2E/redirect`,
      'https://app.example.com/mapboxlookalike/styles',
      'https://app.example.com.evil.example.com/mapbox/styles/v1/mapbox/streets-v12',
      'http://app.example.com/mapbox/styles/v1/mapbox/streets-v12',
    ];
    assert.deepEqual(
      elsewhere.map((url) => secure.transformRequest(url)),
      elsewhere.map((url) => ({ url })),
    );
    assert.deepEqual(secure.transformRequest(`${base}/styles/v1/mapbox/../mapbox/streets-v12`), {
      url: `${base}/styles/v1/mapbox/streets-v12`,
      headers: { 'x-mapbox-secure-token': token },
    });
  });

  it('refreshes short-lived tokens at most once every half lifetime', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: base,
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
      baseUrl: base,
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
    const { mapboxgl } = fakeMapboxgl();
    const state = { calls: 0, failing: false, errors: 0 };
    const secure = secureMapbox(mapboxgl, {
      baseUrl: base,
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
    const style = await secure.transformRequest(`${base}/styles/v1/mapbox/streets-v12`);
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
      baseUrl: base,
      getToken: async () => {
        counter.issued += 1;
        return { token: `pk.token${counter.issued}.signature`, expiresAt: Date.now() + 60_000 };
      },
    });
    await secure.ready;
    context.mock.timers.tick(120_000);
    const pending = secure.transformRequest(`${base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`);
    assert.ok(pending instanceof Promise);
    assert.equal((await pending).headers?.['x-mapbox-secure-token'], 'pk.token2.signature');
    secure.stop();
  });

  it('accepts expiresAt as an ISO date for tokens it cannot read', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: base,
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
    const serverAhead = 3_600_000;
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: base,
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
      baseUrl: base,
      getToken: async () => {
        if (state.failing) throw new Error('offline');
        state.issued = tokenExpiringAt(Date.now() + 600_000);
        return state.issued;
      },
    });
    await assert.rejects(secure.ready);
    const tile = `${base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`;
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
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
    context.after(() => Reflect.deleteProperty(globalThis, 'document'));
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: base,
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
    const reports: string[] = [];
    context.mock.method(globalThis, 'fetch', async (url: string) => {
      reports.push(url);
      return new Response(null, { status: 200 });
    });
    const state = { failing: false };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: base,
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
    const tile = `${base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`;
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
      baseUrl: base,
      getToken: async () => {
        throw new Error('not signed in');
      },
    });
    const secret = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: base, getToken: async () => 'sk.nope' });
    await assert.rejects(failing.ready, /not signed in/);
    await assert.rejects(secret.ready, /secret token/);
    failing.stop();
    secret.stop();
  });
});
