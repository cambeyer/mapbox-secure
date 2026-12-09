import { attempt, decodeComponent, invalid, isObject, optional, optionsOf } from './shared.ts';
import type { AllowRule, AuthorizedRequestInfo, Awaitable, MapboxRequestInfo, RuleObject } from './types.ts';

export interface CompiledRule<Principal> {
  name: string;
  test: (request: AuthorizedRequestInfo<Principal>) => Awaitable<boolean>;
}

export interface HelperRule extends RuleObject {
  name: string;
  when: (request: Pick<MapboxRequestInfo, 'path' | 'query'>) => boolean;
}

const escapePattern = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

const sequence = (chunks: readonly string[], wildcard: string, names: { count: number }): string => {
  const [first = '', ...rest] = chunks;
  const last = rest.pop();
  if (last === undefined) return first;
  const previous = names.count;
  names.count += rest.length;
  const earliest = rest.map((chunk, offset) => {
    const name = `w${previous + offset + 1}`;
    return `(?=(?<${name}>${wildcard}*?${chunk}))\\k<${name}>`;
  });
  return `${first}${earliest.join('')}${wildcard}*?${last}`;
};

const globToRegExp = (glob: string): RegExp => {
  if (!glob.startsWith('/')) invalid(`path globs must start with "/" (got "${glob}")`);
  const names = { count: 0 };
  const parts = glob.split('**').map((part) => sequence(part.split('*').map(escapePattern), '[^/]', names));
  return new RegExp(`^${sequence(parts, '.', names)}$`);
};

const pathMatcher = (path: string | RegExp): ((candidate: string) => boolean) => {
  if (typeof path !== 'string' && !(path instanceof RegExp)) invalid('rule paths must be a glob string or a RegExp');
  const pattern =
    typeof path === 'string'
      ? globToRegExp(path)
      : path.source.startsWith('^')
        ? new RegExp(`^(?:${path.source})`, path.flags.replace(/[gy]/g, ''))
        : invalid(`RegExp ${String(path)} must be anchored with "^"`);
  return (candidate) => pattern.test(candidate);
};

const compileRule = <Principal>(rule: AllowRule<Principal>, index: number): CompiledRule<Principal> => {
  if (typeof rule === 'function') {
    const helper = helperNames.get(rule);
    if (helper !== undefined) {
      const call = `rules.${helper}(${catalog[helper]?.example ? '…' : ''})`;
      return invalid(`\`allow[${index}]\` is rules.${helper} itself; call it: ${call}`);
    }
    return { name: rule.name || `allow[${index}]`, test: rule };
  }
  if (typeof rule === 'string' || rule instanceof RegExp) {
    const matches = pathMatcher(rule);
    return { name: String(rule), test: (request) => matches(request.path) };
  }
  const fields = isObject(rule)
    ? optionsOf<RuleObject<Principal>>(rule, { name: true, path: true, when: true }, `\`allow[${index}]\``)
    : {};
  if (fields.path === undefined && fields.when === undefined) {
    return invalid(`\`allow[${index}]\` needs a \`path\` and/or \`when\``);
  }
  optional(fields.when, 'function', `\`allow[${index}].when\``);
  optional(fields.name, 'string', `\`allow[${index}].name\``);
  const matches = fields.path === undefined ? () => true : pathMatcher(fields.path);
  const when = fields.when ?? (() => true);
  return {
    name: fields.name ?? String(fields.path ?? `allow[${index}]`),
    test: (request) => matches(request.path) && when(request),
  };
};

export const compileRules = <Principal>(rules: readonly AllowRule<Principal>[]): CompiledRule<Principal>[] =>
  Array.isArray(rules) && rules.length > 0
    ? rules.map(compileRule)
    : invalid('`allow` must be a non-empty array of rules (start with `rules.mapRendering()`)');

type Names = { count: number };

interface Api {
  shape: RegExp;
  id?: (id: string, names: Names) => string;
  members?: (captured: string) => string[] | undefined;
  defaults?: readonly string[];
  example?: string;
  call?: string;
  query?: (query: URLSearchParams) => boolean;
}

type Requested = Pick<AuthorizedRequestInfo, 'path' | 'query'>;

const identifier = (value: string, kind: string, names: Names, allowDot = false): string => {
  const characters = allowDot ? String.raw`\w.-` : String.raw`\w-`;
  return typeof value === 'string' && new RegExp(`^[*${characters}]+$`).test(value)
    ? sequence(value.split('*').map(escapePattern), `[${characters}]`, names)
    : invalid(`invalid ${kind} "${value}"`);
};

const named = (kind: string) => (id: string, names: Names) => identifier(id, kind, names);

const styleId = (id: string, names: Names) => {
  const [owner, style, ...rest] = typeof id === 'string' ? id.split('/') : [];
  return owner !== undefined && style !== undefined && rest.length === 0
    ? `${identifier(owner, 'style owner', names)}/${identifier(style, 'style id', names)}`
    : invalid(`style ids must be "owner/styleId" strings (got "${String(id)}")`);
};

const tilesetId = (id: string, names: Names) => {
  const pattern = identifier(id, 'tileset id', names, true);
  return /[.*]/.test(id)
    ? pattern
    : invalid(`tileset ids look like "owner.tileset", such as "mapbox.mapbox-streets-v8" (got "${id}")`);
};

const sourceKeys = (layer: string) =>
  layer
    .replace(/\\u([\da-f]{4})/gi, (_escape, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .match(/"source"\s*:/g)?.length ?? 0;

const usesStyleSource = (layer: string) =>
  sourceKeys(layer) === 1 &&
  attempt(() => typeof (JSON.parse(layer) as { source?: unknown } | null)?.source === 'string', false);

const styleApi = (tail: string): Api => ({
  shape: new RegExp(`^/styles/v1/([^/]+/[^/]+)${tail}$`),
  id: styleId,
  example: '"owner/styleId"',
});

const tilesetApi = (shape: RegExp): Api => ({
  shape,
  id: tilesetId,
  members: (segment) => decodeComponent(segment)?.split(','),
  example: '"owner.tileset" id',
});

const ownerApi = (shape: RegExp, kind: string): Api => ({ shape, id: named(kind), defaults: ['mapbox'] });

const profileApi = (prefix: string): Api => ({
  shape: new RegExp(`^/${prefix}/mapbox/([^/]+)/[^/]+$`),
  id: named('routing profile'),
  defaults: ['driving', 'driving-traffic', 'walking', 'cycling'],
});

const apis = {
  styles: styleApi(
    String.raw`(?:(?:/(?![dD][rR][aA][fF][tT](?:/|$))[\w-]+)?/(?:sprite(?:@[\d.]+x)?\.(?:json|png)|iconset\.pbf))?`,
  ),
  staticImages: {
    ...styleApi(String.raw`/static(?:/[^/]+){1,2}/\d+x\d+(?:@2x)?`),
    query: (query) => [...query].every(([name, value]) => name.toLowerCase() !== 'addlayer' || usesStyleSource(value)),
  },
  staticTiles: styleApi(String.raw`/tiles(?:/(?:256|512))?/\d+/\d+/\d+(?:@2x)?(?:\.\w+)?`),
  tilesets: tilesetApi(
    /^\/(?:v4\/([^/]+)(?:\.json|\/\d+\/\d+\/\d+(?:@[\d.]+x)?\.[\w.]+)|raster\/v1\/([^/]+)\/\d+\/\d+\/\d+(?:@[\d.]+x)?\.[\w.]+|rasterarrays\/v1\/([^/]+)\/\d+\/\d+\/\d+\.[\w.]+|3dtiles\/v1\/([^/]+)(?:\/[\w.@-]+)+)$/,
  ),
  tilequery: tilesetApi(/^\/v4\/([^/]+)\/tilequery\/[^/]+\.json$/),
  fonts: ownerApi(/^\/fonts\/v1\/([^/]+)\/[^/]+\/\d+-\d+\.pbf$/, 'font owner'),
  models: ownerApi(/^\/models\/v1\/([^/]+)(?:\/[\w.@-]+)+$/, 'model owner'),
  geocoding: {
    shape: /^\/(?:geocoding\/v5\/mapbox\.places\/[^/]+\.json|search\/geocode\/v6\/(?:forward|reverse))$/,
    query: (query) => [...query].every(([name, value]) => name.toLowerCase() !== 'permanent' || value === 'false'),
  },
  searchBoxSessions: {
    shape: /^\/search\/searchbox\/v1\/(?:suggest|retrieve\/[^/]+)$/,
    call: 'searchBox({ sessionOnly: true })',
  },
  searchBox: {
    shape: /^\/search\/searchbox\/v1\/(?:suggest|forward|reverse|list\/category|(?:retrieve|category)\/[^/]+)$/,
  },
  autofill: { shape: /^\/autofill\/v1\/(?:suggest|retrieve)\/[^/]+$/ },
  directions: profileApi('directions/v5'),
  matrix: profileApi('directions-matrix/v1'),
  isochrone: profileApi('isochrone/v1'),
  mapMatching: profileApi('matching/v5'),
  optimization: profileApi('optimized-trips/v1'),
} satisfies Record<string, Api>;

type ApiName = keyof typeof apis;

const catalog: Readonly<Record<string, Api>> = apis;

const captured = ({ shape, members = (value) => [value] }: Api, path: string) => {
  const match = shape.exec(path);
  return match ? members(match.slice(1).find((group) => group !== undefined) ?? '') : undefined;
};

const requestTest = (api: Api, ids: readonly string[]): ((request: Requested) => boolean) => {
  const names = { count: 0 };
  const { id } = api;
  const member = id && new RegExp(`^(?:${ids.map((value) => id(value, names)).join('|')})$`);
  return ({ path, query }) =>
    captured(api, path)?.every((value) => member?.test(value) ?? true) === true && (api.query?.(query) ?? true);
};

const helperRule = (name: string, when: (request: Requested) => boolean): HelperRule => ({ name, when });

const listed =
  (name: ApiName) =>
  (...ids: string[]): HelperRule => {
    const api: Api = apis[name];
    const list = ids.length > 0 ? ids : (api.defaults ?? invalid(`rules.${name}() needs at least one ${api.example}`));
    return helperRule(`${name}(${list.join(', ')})`, requestTest(api, list));
  };

const styles: (...styleIds: string[]) => HelperRule = listed('styles');
const staticImages: (...styleIds: string[]) => HelperRule = listed('staticImages');
const staticTiles: (...styleIds: string[]) => HelperRule = listed('staticTiles');
const tilesets: (...tilesetIds: string[]) => HelperRule = listed('tilesets');
const tilequery: (...tilesetIds: string[]) => HelperRule = listed('tilequery');
const fonts: (...owners: string[]) => HelperRule = listed('fonts');
const models: (...owners: string[]) => HelperRule = listed('models');
const directions: (...profiles: string[]) => HelperRule = listed('directions');
const matrix: (...profiles: string[]) => HelperRule = listed('matrix');
const isochrone: (...profiles: string[]) => HelperRule = listed('isochrone');
const mapMatching: (...profiles: string[]) => HelperRule = listed('mapMatching');
const optimization: (...profiles: string[]) => HelperRule = listed('optimization');

const mapRendering = (): HelperRule => {
  const parts = [styles('*/*'), tilesets('*'), fonts('*'), models('*')];
  return { name: 'mapRendering', when: (request) => parts.some((part) => part.when(request)) };
};

const fixed = (name: ApiName, label: string = name): HelperRule => helperRule(label, requestTest(apis[name], []));

const geocoding = (): HelperRule => fixed('geocoding');

const searchBox = (options?: {
  /** Allow only the session-billed `suggest` and `retrieve` endpoints, not the per-request `forward`, `category` and `reverse`. */
  sessionOnly?: boolean | undefined;
}): HelperRule => {
  const { sessionOnly } = optionsOf(options, { sessionOnly: true }, 'rules.searchBox()');
  optional(sessionOnly, 'boolean', '`sessionOnly`');
  return sessionOnly ? fixed('searchBoxSessions', 'searchBox(sessionOnly)') : fixed('searchBox');
};

const autofill = (): HelperRule => fixed('autofill');

export const rules = {
  /** Style documents, sprites and icon sets of the listed "owner/styleId" styles (`*` matches any run of characters). */
  styles,
  /** Vector, raster, raster-array and 3D tiles and TileJSON of the listed "owner.tileset" tilesets. */
  tilesets,
  /** Font glyphs of the listed owners (default "mapbox"). */
  fonts,
  /** 3D models of the listed owners (default "mapbox"). */
  models,
  /** Everything Mapbox GL JS loads to draw a map: any style, tileset, font and model. */
  mapRendering,
  /** Temporary Geocoding v5 and v6 forward and reverse lookups. */
  geocoding,
  /** Search Box API; `{ sessionOnly: true }` keeps it to session-billed suggest and retrieve. */
  searchBox,
  /** Address Autofill suggest and retrieve. */
  autofill,
  /** Directions API for the listed profiles (default driving, driving-traffic, walking, cycling). */
  directions,
  /** Matrix API for the listed profiles. */
  matrix,
  /** Isochrone API for the listed profiles. */
  isochrone,
  /** Map Matching API for the listed profiles. */
  mapMatching,
  /** Optimization API v1 for the listed profiles. */
  optimization,
  /** Static Images API renders of the listed "owner/styleId" styles. */
  staticImages,
  /** Static Tiles API raster tiles of the listed "owner/styleId" styles. */
  staticTiles,
  /** Tilequery API on the listed "owner.tileset" tilesets. */
  tilequery,
};

const helperNames: ReadonlyMap<unknown, string> = new Map(
  Object.entries(rules).map(([name, helper]) => [helper, name]),
);

const suggestion = (name: string, api: Api, request: Requested): string | undefined => {
  const values = captured(api, request.path);
  const ids = api.id && values ? [...new Set(values)] : [];
  const call = api.call ?? `${name}(${ids.map((value) => `'${value}'`).join(', ')})`;
  return attempt(() => (values && requestTest(api, ids)(request) ? `rules.${call}` : undefined), undefined);
};

export const suggestRule = (path: string, query = new URLSearchParams()): string | undefined =>
  Object.entries(catalog)
    .map(([name, api]) => suggestion(name, api, { path, query }))
    .find((call) => call !== undefined);
