import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { rules } from '../src/index.ts';
import { compileRules, suggestRule } from '../src/rules.ts';
import type { AuthorizedRequestInfo, RuleObject } from '../src/types.ts';
import { timed } from './helpers.ts';

const recorded: Record<string, string[]> = JSON.parse(
  readFileSync(new URL('./fixtures/gl-js-requests.json', import.meta.url), 'utf8'),
);

const info = (path: string, principal: unknown = true, query = ''): AuthorizedRequestInfo => ({
  method: 'GET',
  path,
  query: new URLSearchParams(query),
  headers: new Headers(),
  clientToken: undefined,
  sku: undefined,
  ip: undefined,
  context: undefined,
  signal: new AbortController().signal,
  principal,
});

const allowed = async (rule: RuleObject, paths: string[]) =>
  Promise.all(paths.map(async (path) => [path, Boolean(await rule.when?.(info(path)))] as const));

const allowedPaths = async (rule: RuleObject, paths: string[]) =>
  (await allowed(rule, paths)).filter(([, isAllowed]) => isAllowed).map(([path]) => path);

describe('rules against real Mapbox GL JS traffic', () => {
  Object.entries(recorded).forEach(([style, paths]) => {
    it(`mapRendering() allows every request GL JS made for mapbox/${style}`, async () => {
      const denied = (await allowed(rules.mapRendering(), paths)).filter(([, isAllowed]) => !isAllowed);
      assert.deepEqual(denied, []);
    });
  });

  [
    ['streets-v12', [rules.styles('mapbox/streets-v12'), rules.tilesets('mapbox.*'), rules.fonts()]],
    ['standard', [rules.styles('mapbox/standard'), rules.tilesets('mapbox.*'), rules.fonts(), rules.models()]],
  ].forEach(([style, allowlist]) => {
    it(`the narrow allowlist documented for mapbox/${style} covers all of its requests`, async () => {
      const narrow = compileRules(allowlist as RuleObject[]);
      const outcomes = await Promise.all(
        (recorded[style as string] ?? []).map(async (path) => [
          path,
          (await Promise.all(narrow.map((rule) => rule.test(info(path))))).some(Boolean),
        ]),
      );
      assert.ok(outcomes.length > 10);
      assert.deepEqual(
        outcomes.filter(([, isAllowed]) => !isAllowed),
        [],
      );
    });
  });

  it('mapRendering() refuses billable non-rendering APIs', async () => {
    const leaked = await allowedPaths(rules.mapRendering(), [
      '/geocoding/v5/mapbox.places/x.json',
      '/search/searchbox/v1/suggest',
      '/directions/v5/mapbox/driving/1,2;3,4',
      '/styles/v1/mapbox/streets-v12/static/0,0,1/300x200',
      '/styles/v1/mapbox/streets-v12/tiles/256/1/2/3',
      '/isochrone/v1/mapbox/driving/1,2',
    ]);
    assert.deepEqual(leaked, []);
  });
});

describe('rule helpers', () => {
  it('styles() matches published style documents, sprites and icon sets of only the listed styles', async () => {
    const rule = rules.styles('mapbox/streets-v12', 'acme/*');
    assert.deepEqual(
      await allowed(rule, [
        '/styles/v1/mapbox/streets-v12',
        '/styles/v1/mapbox/streets-v12/sprite@2x.json',
        '/styles/v1/acme/clx1abc/8x9y0zabc/sprite.png',
        '/styles/v1/acme/clx1abc/iconset.pbf',
        '/styles/v1/mapbox/outdoors-v12',
        '/styles/v1/mapbox/streets-v12/static/0,0,2/300x200',
        '/styles/v1/acme/clx1abc/draft/sprite.json',
        '/styles/v1/mapbox/streets-v12/draft/iconset.pbf',
        '/styles/v1/mapbox/streets-v12/Draft/sprite.json',
      ]).then((results) => results.map(([, isAllowed]) => isAllowed)),
      [true, true, true, true, false, false, false, false, false],
    );
  });

  it('tilesets() requires every member of a composite request to be allowed', async () => {
    const rule = rules.tilesets('mapbox.mapbox-streets-v8', 'acme.*');
    assert.deepEqual(
      await allowed(rule, [
        '/v4/mapbox.mapbox-streets-v8,acme.parcels.json',
        '/v4/mapbox.mapbox-streets-v8%2Cacme.parcels/3/1/2.vector.pbf',
        '/raster/v1/acme.imagery/3/1/2@2x.webp',
        '/3dtiles/v1/acme.buildings/14/4825/6158.glb',
        '/v4/mapbox.mapbox-streets-v8,mapbox.satellite.json',
        '/v4/mapbox.satellite/1/2/3.webp',
      ]).then((results) => results.map(([, isAllowed]) => isAllowed)),
      [true, true, true, true, false, false],
    );
  });

  it('API helpers allow only their endpoints', async () => {
    assert.deepEqual(
      await allowedPaths(rules.geocoding(), [
        '/geocoding/v5/mapbox.places-permanent/x.json',
        '/search/geocode/v6/batch',
      ]),
      [],
    );
    const geocoding = rules.geocoding();
    const permanence = await Promise.all(
      ['', 'permanent=false', 'permanent=true', 'Permanent=TRUE', 'permanent=1', 'perm%61nent=true'].map((query) =>
        geocoding.when(info('/search/geocode/v6/forward', true, query)),
      ),
    );
    assert.deepEqual(permanence, [true, true, false, false, false, false], 'permanent geocoding has no free tier');
    assert.deepEqual(await allowedPaths(rules.directions('walking'), ['/directions/v5/mapbox/driving/1,2;3,4']), []);
    assert.equal((await allowed(rules.searchBox(), ['/search/searchbox/v1/retrieve/abc']))[0]?.[1], true);
  });

  it('anchors every alternative of a RegExp rule at the start of the path', () => {
    const [rule] = compileRules([/^\/fonts\/v1\/acme\/|\/v4\/acme\./]);
    const allows = (path: string) => rule?.test(info(path));
    assert.deepEqual(
      ['/fonts/v1/acme/Sans/0-255.pbf', '/v4/acme.roads.json', '/geocoding/v5/mapbox.places/v4/acme.json'].map(allows),
      [true, true, false],
    );
  });

  it('matches globs with several ** quickly, even on long paths', async () => {
    const [rule] = compileRules(['/a/**/b/**/c/**/d/**.json']);
    const allows = (path: string) => rule?.test(info(path));
    assert.deepEqual(
      [
        '/a/1/b/2/c/3/d/4.json',
        '/a/x/b/b/c/y/c/d/d/z.json',
        '/a/b/c/d/x.json',
        '/a/1/d/2/c/3/b/4.json',
        '/a/1/b/2/c/3/d/4.png',
      ].map(allows),
      [true, true, false, false, false],
    );
    const elapsed = await timed(() => assert.equal(allows(`/a/${'b/c/d/'.repeat(340)}x`), false));
    assert.ok(elapsed < 500, `a 2 KB path took ${Math.round(elapsed)} ms`);
  });

  it('matches globs and helper patterns with several * in one segment quickly, even on long paths', async () => {
    const [segments] = compileRules(['/v4/*.*.*']);
    const styles = rules.styles('*/*-*-*');
    assert.deepEqual(
      ['/v4/a.b.c', '/v4/a.b', '/v4/a.b.c/d'].map((path) => segments?.test(info(path))),
      [true, false, false],
    );
    assert.deepEqual(
      ['/styles/v1/x/a-b-c', '/styles/v1/x/a-b'].map((path) => styles.when(info(path))),
      [true, false],
    );
    const elapsed = await timed(() => {
      assert.equal(segments?.test(info(`/v4/${'.'.repeat(4_000)}/x`)), false);
      assert.equal(styles.when(info(`/styles/v1/a/${'-'.repeat(2_000)}!`)), false);
    });
    assert.ok(elapsed < 500, `long paths took ${Math.round(elapsed)} ms`);
  });

  it('custom rules: globs, anchored regexes (even /g ones), functions and principal-aware objects', async () => {
    const compiled = compileRules<{ plan: string }>([
      '/styles/v1/mapbox/*',
      /^\/fonts\/v1\/mapbox\//g,
      function premiumImagery(request) {
        return request.principal.plan === 'pro' && request.path.startsWith('/v4/mapbox.satellite');
      },
      { name: 'one-result-geocoding', path: '/geocoding/v5/**', when: (request) => request.query.get('limit') === '1' },
    ]);
    const match = async (path: string, plan = 'free', query = '') =>
      (
        await Promise.all(
          compiled.map(async (rule) =>
            (await rule.test(info(path, { plan }, query) as AuthorizedRequestInfo<{ plan: string }>))
              ? rule.name
              : null,
          ),
        )
      ).find(Boolean) ?? null;
    assert.deepEqual(
      await Promise.all([
        match('/styles/v1/mapbox/streets-v12'),
        match('/styles/v1/mapbox/streets-v12/sprite.png'),
        match('/fonts/v1/mapbox/x/0-255.pbf'),
        match('/fonts/v1/mapbox/x/256-511.pbf'),
        match('/v4/mapbox.satellite.json'),
        match('/v4/mapbox.satellite.json', 'pro'),
        match('/geocoding/v5/mapbox.places/x.json', 'free', 'limit=5'),
        match('/geocoding/v5/mapbox.places/x.json', 'free', 'limit=1'),
      ]),
      [
        '/styles/v1/mapbox/*',
        null,
        '/^\\/fonts\\/v1\\/mapbox\\//g',
        '/^\\/fonts\\/v1\\/mapbox\\//g',
        null,
        'premiumImagery',
        null,
        'one-result-geocoding',
      ],
    );
  });
});

const apiPaths = {
  staticImages: '/styles/v1/mapbox/streets-v12/static/2.35,48.85,12/300x200',
  staticImagesOverlay: '/styles/v1/mapbox/light-v11/static/pin-s+f00(2.35,48.85)/2.35,48.85,10/200x150@2x',
  staticTiles: '/styles/v1/mapbox/streets-v12/tiles/256/1/0/0',
  tilequery: '/v4/mapbox.mapbox-streets-v8/tilequery/2.35,48.85.json',
  matrix: '/directions-matrix/v1/mapbox/driving/2.35,48.85;2.29,48.86',
  isochrone: '/isochrone/v1/mapbox/walking/2.35,48.85',
  mapMatching: '/matching/v5/mapbox/driving/2.35,48.85;2.351,48.851',
  optimization: '/optimized-trips/v1/mapbox/driving/2.35,48.85;2.29,48.86',
  directions: '/directions/v5/mapbox/driving-traffic/2.35%2C48.85%3B2.2945%2C48.8584.json',
  autofill: '/autofill/v1/suggest/1%20Main%20St',
  searchBoxSuggest: '/search/searchbox/v1/suggest',
  searchBoxRetrieve: '/search/searchbox/v1/retrieve/dXJuOm1ieHBvaTpmMzRhMDkxOC1kZTRjLTQyNDktODkwNi00ODMxNmUxODMzMzY',
  searchBoxCategory: '/search/searchbox/v1/category/cafe',
  geocoding: "/geocoding/v5/mapbox.places/Mus%C3%A9e%20d'Orsay.json",
};

describe('per-request API helpers', () => {
  it('allow exactly their own recorded endpoints, and mapRendering() allows none of them', async () => {
    const helpers: [string, RuleObject][] = [
      ['staticImages', rules.staticImages('mapbox/*')],
      ['staticTiles', rules.staticTiles('mapbox/streets-v12')],
      ['tilequery', rules.tilequery('mapbox.mapbox-streets-v8')],
      ['matrix', rules.matrix()],
      ['isochrone', rules.isochrone()],
      ['mapMatching', rules.mapMatching()],
      ['optimization', rules.optimization()],
      ['directions', rules.directions()],
      ['autofill', rules.autofill()],
      ['searchBox', rules.searchBox()],
      ['geocoding', rules.geocoding()],
      ['mapRendering', rules.mapRendering()],
    ];
    const allowedBy = await Promise.all(
      helpers.map(async ([name, rule]) => [name, await allowedPaths(rule, Object.values(apiPaths))] as const),
    );
    assert.deepEqual(Object.fromEntries(allowedBy), {
      staticImages: [apiPaths.staticImages, apiPaths.staticImagesOverlay],
      staticTiles: [apiPaths.staticTiles],
      tilequery: [apiPaths.tilequery],
      matrix: [apiPaths.matrix],
      isochrone: [apiPaths.isochrone],
      mapMatching: [apiPaths.mapMatching],
      optimization: [apiPaths.optimization],
      directions: [apiPaths.directions],
      autofill: [apiPaths.autofill],
      searchBox: [apiPaths.searchBoxSuggest, apiPaths.searchBoxRetrieve, apiPaths.searchBoxCategory],
      geocoding: [apiPaths.geocoding],
      mapRendering: [],
    });
  });

  it('keeps staticImages from drawing a tileset of its own through addlayer', () => {
    const rule = rules.staticImages('mapbox/streets-v12');
    const layer = (source: unknown) =>
      `addlayer=${encodeURIComponent(JSON.stringify({ id: 'x', type: 'symbol', source, 'source-layer': 'a' }))}`;
    assert.deepEqual(
      [
        '',
        layer('composite'),
        layer({ type: 'vector', url: 'mapbox://acme.private' }),
        'addLayer=%7B%7D',
        'addlayer=nope',
        `addlayer=${encodeURIComponent('{"source":{"type":"vector","url":"mapbox://acme.private"},"sour\\u0063e":"composite"}')}`,
      ].map((query) => rule.when(info(apiPaths.staticImages, true, query))),
      [true, true, false, false, false, false],
    );
  });

  it('narrow by style, tileset and profile, and searchBox({ sessionOnly }) leaves out per-request endpoints', async () => {
    assert.deepEqual(
      await allowedPaths(rules.staticImages('mapbox/streets-v12'), [
        apiPaths.staticImages,
        apiPaths.staticImagesOverlay,
        '/styles/v1/mapbox/streets-v12/draft/static/auto/1x1',
        '/styles/v1/mapbox/streets-v12/static/path-5+f44(a%5Cb%5C%5Cc)/auto/500x300',
        '/styles/v1/mapbox/streets-v12/static/url-https%3A%2F%2Fexample.com%2Fpin.png(1,2)/auto/500x300',
      ]),
      [
        apiPaths.staticImages,
        '/styles/v1/mapbox/streets-v12/static/path-5+f44(a%5Cb%5C%5Cc)/auto/500x300',
        '/styles/v1/mapbox/streets-v12/static/url-https%3A%2F%2Fexample.com%2Fpin.png(1,2)/auto/500x300',
      ],
    );
    assert.deepEqual(
      await allowedPaths(rules.tilequery('mapbox.mapbox-streets-v8'), [
        '/v4/mapbox.mapbox-streets-v8,mapbox.mapbox-terrain-v2/tilequery/1,2.json',
        '/v4/mapbox.mapbox-streets-v8/1/2/3.vector.pbf',
      ]),
      [],
    );
    assert.deepEqual(await allowedPaths(rules.isochrone('driving'), [apiPaths.isochrone]), []);
    assert.deepEqual(
      await allowedPaths(rules.searchBox({ sessionOnly: true }), [
        apiPaths.searchBoxSuggest,
        apiPaths.searchBoxRetrieve,
        apiPaths.searchBoxCategory,
        '/search/searchbox/v1/forward',
        '/search/searchbox/v1/reverse',
      ]),
      [apiPaths.searchBoxSuggest, apiPaths.searchBoxRetrieve],
    );
    assert.equal(rules.searchBox({ sessionOnly: true }).name, 'searchBox(sessionOnly)');
    assert.throws(
      () => rules.searchBox({ sessiononly: true } as never),
      /rules\.searchBox\(\) has no option `sessiononly`/,
    );
  });

  it('never let an encoded separator stand in for an id character', async () => {
    const paths = [
      '/v4/mapbox.satellite%2F1%2F2%2F3.json',
      '/v4/mapbox.satellite%2C..%2Facme.secret.json',
      '/styles/v1/mapbox/streets-v12%2Fstatic%2F0,0,1%2F1x1',
      '/fonts/v1/acme%2Fx/Sans/0-255.pbf',
      '/directions/v5/mapbox/driving%2F..%2Fx/1,2;3,4',
    ];
    assert.deepEqual(await allowedPaths(rules.mapRendering(), paths), []);
    assert.deepEqual(await allowedPaths(rules.directions(), paths), []);
  });

  it('refuse tileset ids without an owner, which could never match', () => {
    assert.throws(() => rules.tilesets('mapbox-streets-v8'), /tileset ids look like "owner\.tileset"/);
    assert.throws(() => rules.tilequery('mapbox.a', 'streets'), /tileset ids look like "owner\.tileset"/);
    assert.doesNotThrow(() => [rules.tilesets('*'), rules.tilesets('mapbox*'), rules.tilesets('mapbox.*')]);
    assert.throws(() => rules.staticTiles(), /rules\.staticTiles\(\) needs at least one "owner\/styleId"/);
  });

  it('point at the arguments in the hint when a helper is passed uncalled', () => {
    const hints: [unknown, string][] = [
      [rules.staticImages, 'rules.staticImages(…)'],
      [rules.tilequery, 'rules.tilequery(…)'],
      [rules.isochrone, 'rules.isochrone()'],
      [rules.autofill, 'rules.autofill()'],
    ];
    hints.forEach(([helper, call]) => {
      assert.throws(() => compileRules([helper as never]), {
        message: `mapbox-secure: \`allow[0]\` is ${call.split('(')[0]} itself; call it: ${call}`,
      });
    });
  });
});

describe('suggestRule()', () => {
  const evaluate = (call: string) => vm.runInNewContext(call, { rules }) as RuleObject;

  it('names the narrowest helper for real requests', () => {
    assert.deepEqual(
      [
        '/styles/v1/mapbox/standard/32wwqtroth2ib2rg0kqzvdrpp/iconset.pbf',
        '/v4/mapbox.mapbox-streets-v8,mapbox.mapbox-terrain-v2,mapbox.mapbox-bathymetry-v2/3/5/3.vector.pbf',
        '/fonts/v1/mapbox/DIN%20Pro%20Bold/0-255.pbf',
        '/models/v1/mapbox/oak1-v4-lod3.glb',
        ...Object.values(apiPaths),
      ].map((path) => suggestRule(path)),
      [
        "rules.styles('mapbox/standard')",
        "rules.tilesets('mapbox.mapbox-streets-v8', 'mapbox.mapbox-terrain-v2', 'mapbox.mapbox-bathymetry-v2')",
        "rules.fonts('mapbox')",
        "rules.models('mapbox')",
        "rules.staticImages('mapbox/streets-v12')",
        "rules.staticImages('mapbox/light-v11')",
        "rules.staticTiles('mapbox/streets-v12')",
        "rules.tilequery('mapbox.mapbox-streets-v8')",
        "rules.matrix('driving')",
        "rules.isochrone('walking')",
        "rules.mapMatching('driving')",
        "rules.optimization('driving')",
        "rules.directions('driving-traffic')",
        'rules.autofill()',
        'rules.searchBox({ sessionOnly: true })',
        'rules.searchBox({ sessionOnly: true })',
        'rules.searchBox()',
        'rules.geocoding()',
      ],
    );
  });

  it('suggests a call that allows the path, for every request GL JS made', async () => {
    const paths = [...new Set([...Object.values(recorded).flat(), ...Object.values(apiPaths)])];
    const outcomes = await Promise.all(
      paths.map(async (path) => {
        const call = suggestRule(path);
        return [path, call !== undefined && (await evaluate(call).when?.(info(path))) === true] as const;
      }),
    );
    assert.ok(outcomes.length > 50);
    assert.deepEqual(
      outcomes.filter(([, works]) => !works),
      [],
    );
  });

  it('returns undefined when no helper fits', () => {
    assert.deepEqual(
      [
        '/map-sessions/v1',
        '/tokens/v2/acme',
        '/styles/v1/mapbox/streets-v12/draft/sprite.json',
        "/v4/acme.it's.json",
        '/geocoding/v5/mapbox.places-permanent/x.json',
        '/events/v2',
      ].filter((path) => suggestRule(path) !== undefined),
      [],
    );
    assert.equal(
      suggestRule('/geocoding/v5/mapbox.places/x.json', new URLSearchParams('permanent=true')),
      undefined,
      'rules.geocoding() refuses permanent geocoding, so it must not be suggested for it',
    );
  });
});
