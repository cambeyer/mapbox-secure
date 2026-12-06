import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import {
  secureMapbox as createSecureMapbox,
  type MapboxGlNamespace,
  PLACEHOLDER_TOKEN,
  type SecureMapbox,
} from '../src/client/index.ts';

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

describe('secureMapbox edge cases', () => {
  it('leaves raster-array URLs intact, because GL JS replaces their headers with a Range header', () => {
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, { baseUrl: base });
    const url = `${base}/rasterarrays/v1/mapbox.gfs-winds/1/2/3.mrt?sku=101abcdefghij&access_token=${PLACEHOLDER_TOKEN}`;
    assert.deepEqual(secure.transformRequest(url), { url });
  });

  it('explains itself when run outside the browser', () => {
    assert.throws(() => secureMapbox(fakeMapboxgl().mapboxgl), /must run in the browser/);
  });

  it('does not hammer the token endpoint while it is failing', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const state = { calls: 0 };
    const secure = secureMapbox(fakeMapboxgl().mapboxgl, {
      baseUrl: base,
      getToken: async () => {
        state.calls += 1;
        throw new Error('offline');
      },
    });
    await assert.rejects(secure.ready);
    await Promise.all(
      Array.from({ length: 20 }, () =>
        secure.transformRequest(`${base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`),
      ),
    );
    assert.equal(state.calls, 1, 'tile requests wait for the backoff instead of each retrying');
    secure.stop();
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
    assert.equal(config.accessToken, PLACEHOLDER_TOKEN);
    await secure.ready;
    assert.equal(config.accessToken, token);
    assert.deepEqual(secure.transformRequest(`${base}/styles/v1/mapbox/streets-v12?access_token=${token}`), {
      url: `${base}/styles/v1/mapbox/streets-v12`,
      headers: { 'x-mapbox-secure-token': token },
    });
    secure.stop();
  });

  it('refreshes before expiry, backs off on failure and stops cleanly', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const { mapboxgl, config } = fakeMapboxgl();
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
    assert.deepEqual([state.calls, config.accessToken?.endsWith('signature2')], [2, true]);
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
    await secure.transformRequest(tile);
    await flush();
    assert.deepEqual(reports, []);
    state.failing = false;
    await secure.refreshToken();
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
    secure.stop();
    context.mock.timers.tick(120_000);
    state.failing = true;
    await secure.transformRequest(`${base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`);
    await flush();
    assert.deepEqual(reports, []);
    state.failing = false;
    await secure.refreshToken();
    await secure.transformRequest(`${base}/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf?sku=101abcdefghij`);
    await flush();
    assert.equal(reports.length, 1);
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
    await assert.rejects(secret.ready, /starting with "s"/);
    failing.stop();
    secret.stop();
  });
});
