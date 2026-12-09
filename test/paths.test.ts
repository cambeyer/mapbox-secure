import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { type MapboxHandlerOptions, rules } from '../src/index.ts';
import { isBlockedPath, isMapSessionPath, isSkuTilePath, parseTarget } from '../src/paths.ts';
import { isRasterArrayPath } from '../src/shared.ts';
import { request, sequence, serveEndpoint, sku, useMockMapbox } from './helpers.ts';

const mock = useMockMapbox();

const statusesFor = async (context: TestContext, options: Partial<MapboxHandlerOptions<unknown>>, paths: string[]) => {
  const served = await serveEndpoint(context, { upstream: mock().url, ...options });
  return sequence(paths, async (path) => (await request(served.url(`/mapbox${path}`))).status);
};

const polylineRoute =
  '/styles/v1/mapbox/streets-v12/static/path-5+f44-0.5(_p~iF~ps%7CU_ulLnnqC%5C%5C_mqNvxq%60%40)/auto/500x300';

describe('encoded separators inside a path segment', () => {
  it('accepts %2F and %5C inside a segment and keeps them encoded', () => {
    assert.deepEqual(
      [
        '/geocoding/v5/mapbox.places/Unit%203%2F45.json',
        '/geocoding/v5/mapbox.places/AC%2fDC.json',
        '/geocoding/v5/mapbox.places/a%2F%2Fb%5C%5Cc.json',
        polylineRoute,
        '/styles/v1/mapbox/streets-v12/static/url-https%3A%2F%2Fexample.com%2Fpin.png(-73.99,40.73)/-73.99,40.73,12/300x200',
        '/autofill/v1/suggest/1%20Main%20St%5C2',
      ].filter((target) => parseTarget(target)?.path !== target),
      [],
    );
  });

  it('refuses segments whose decoded form hides a traversal, an empty segment or a NUL', () => {
    assert.deepEqual(
      [
        '/styles/v1/a/..%2F..%2Ftokens',
        '/styles/v1/a/x%2F..%2F..%2Ftokens',
        '/styles/v1/a/%2E%2E%5Ctokens',
        '/styles/v1/a/..%5C',
        '/styles/v1/a/x%5C.',
        '/styles/v1/a/%252E%252E%252Ftokens',
        '/styles/v1/a/%25252E%25252E',
        '/styles/v1/%2Facme',
        '/styles/v1/%5Cacme',
        '/styles/v1/a/b%00',
        '/styles/v1/a/b%2500',
        '/styles/v1/a/b%25252525252Fc',
        '/styles/v1/a/b%2',
        '/styles/v1/a/b%zz',
        '/styles/v1/a\\b',
        '/styles//v1/x',
      ].filter((target) => parseTarget(target) !== null),
      [],
    );
  });

  it('reads blocked, tile, map-session and raster-array paths through any decoding', () => {
    assert.deepEqual(
      [
        '/tokens%2Fv2/acme',
        '/TOKENS%2fv2',
        '/tokens%252Fv2',
        '/tokens%5Cv2',
        '/%5Ctokens%5Cv2',
        '/styles%2Fv1%2Facme',
        '/styles/v1%2Facme',
        '/styles/v1/acme%2F',
        '/fonts%5Cv1%5C%5Cacme',
        '/styles%2Fv1/acme%252Fsecret',
      ].filter((path) => !isBlockedPath(path)),
      [],
    );
    assert.deepEqual(
      ['/geocoding/v5/mapbox.places/tokens%2Fv2.json', '/styles/v1/mapbox/streets-v12/static/a%2Fb/auto/1x1'].map(
        isBlockedPath,
      ),
      [false, false],
    );
    assert.deepEqual(
      [
        '/v4/acme.x/1/2%2F3.pbf',
        '/v4/acme.x%2F1%2F2%2F3.pbf',
        '/raster%2Fv1/acme.x/1/2/3.webp',
        '/v4/acme.x/1/2%5C3.pbf',
      ].filter((path) => !isSkuTilePath(path)),
      [],
    );
    assert.deepEqual(
      ['/map-sessions%2Fv1', '/map-sessions%252fv1'].filter((path) => !isMapSessionPath(path)),
      [],
    );
    assert.equal(isRasterArrayPath('/rasterarrays%2Fv1/mapbox.gfs-winds/1/1/0.mrt'), true);
  });
});

describe('typed text in path segments', () => {
  it('accepts an address that ends in a separator while it is being typed', () => {
    assert.deepEqual(
      ['/autofill/v1/suggest/3%2F', '/autofill/v1/suggest/AC%2FDC%2F'].map((target) => parseTarget(target)?.path),
      ['/autofill/v1/suggest/3%2F', '/autofill/v1/suggest/AC%2FDC%2F'],
    );
  });

  it('accepts a request target of up to 4,096 characters', () => {
    const target = (length: number) => `/autofill/v1/suggest/${'a'.repeat(length - 21)}`;
    assert.deepEqual(
      [4_096, 4_097].map((length) => parseTarget(target(length))?.path.length),
      [4_096, undefined],
    );
  });
});

describe('encoded separators through the handler', () => {
  it('forwards %2F and %5C to Mapbox still encoded, so real API paths work', async (context) => {
    const paths = ['/geocoding/v5/mapbox.places/Unit%203%2F45.json', polylineRoute];
    const statuses = await statusesFor(
      context,
      { allow: [rules.geocoding(), rules.staticImages('mapbox/streets-v12')] },
      paths,
    );
    assert.deepEqual(statuses, [404, 404], 'the mock answers 404 to everything but rendering paths');
    assert.deepEqual(
      mock().requests.map((recorded) => recorded.url.split('?')[0]),
      paths,
    );
  });

  it('keeps blocked APIs blocked under every decoding, even with no allowlist', async (context) => {
    const statuses = await statusesFor(context, { allow: ['/**'], allowlistMode: 'report' }, [
      '/tokens%2Fv2/acme',
      '/Tokens%2fv2/acme',
      '/tokens%252Fv2/acme',
      '/tokens%5C%5Cv2/acme',
      '/styles%2Fv1%2Facme',
      '/styles%2F%2Fv1%2Facme',
      '/uploads/v1%2Facme',
      '/styles/v1/acme%2F',
      '/styles/v1/a/..%2F..%2Ftokens',
      '/styles/v1/a/%252E%252E%252Ftokens',
    ]);
    assert.deepEqual(statuses, [403, 403, 403, 403, 403, 403, 403, 403, 400, 400]);
    assert.equal(mock().requests.length, 0);
  });

  it('requires a sku on tiles whose coordinates hide behind %2F, and map sessions behind %2F', async (context) => {
    const statuses = await statusesFor(context, { allow: ['/**'] }, [
      '/v4/mapbox.satellite/1/2%2F3.webp',
      '/v4/mapbox.satellite%2F1%2F2%2F3.webp',
      `/v4/mapbox.satellite/1/2%2F3.webp?sku=${sku()}`,
      '/map-sessions%2Fv1',
    ]);
    assert.deepEqual(statuses, [403, 403, 404, 400]);
    assert.equal(mock().requests.length, 1);
  });
});
