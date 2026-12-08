import { decodeComponent, invalid } from './shared.ts';
import type { AllowRule, AuthorizedRequestInfo, Awaitable, RuleObject } from './types.ts';

interface CompiledRule<Principal> {
  name: string;
  test: (request: AuthorizedRequestInfo<Principal>) => Awaitable<boolean>;
}

export interface HelperRule extends RuleObject {
  name: string;
  when: (request: AuthorizedRequestInfo) => boolean;
}

const escapePattern = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

const sequence = (chunks: readonly string[], wildcard: string, names: { count: number }): string => {
  const [first = '', ...rest] = chunks;
  const last = rest.pop();
  if (last === undefined) return first;
  const earliest = rest.map((chunk) => {
    names.count += 1;
    return `(?=(?<w${names.count}>${wildcard}*?${chunk}))\\k<w${names.count}>`;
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
    if (helpers.has(rule)) {
      const call = `rules.${rule.name}(${['styles', 'tilesets'].includes(rule.name) ? '…' : ''})`;
      return invalid(`allow[${index}] is rules.${rule.name} itself; call it: ${call}`);
    }
    return { name: rule.name || `allow[${index}]`, test: rule };
  }
  if (typeof rule === 'string' || rule instanceof RegExp) {
    const matches = pathMatcher(rule);
    return { name: String(rule), test: (request) => matches(request.path) };
  }
  const fields: RuleObject<Principal> =
    typeof rule === 'object' && rule !== null
      ? Object.fromEntries(Object.entries(rule).filter(([, value]) => value !== null && value !== undefined))
      : {};
  if (fields.path === undefined && fields.when === undefined)
    return invalid(`allow[${index}] needs a path and/or when`);
  const unknown = Object.keys(fields).filter((key) => !['name', 'path', 'when'].includes(key));
  if (unknown.length > 0) invalid(`allow[${index}] has no field ${unknown.map((key) => `"${key}"`).join(', ')}`);
  if (fields.when !== undefined && typeof fields.when !== 'function')
    invalid(`allow[${index}].when must be a function`);
  if (fields.name !== undefined && typeof fields.name !== 'string') invalid(`allow[${index}].name must be a string`);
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

const identifier = (value: string, kind: string, names: { count: number }, allowDot = false): string =>
  typeof value === 'string' && (allowDot ? /^[\w.*-]+$/ : /^[\w*-]+$/).test(value)
    ? sequence(value.split('*').map(escapePattern), allowDot ? '[\\w.-]' : '[\\w-]', names)
    : invalid(`invalid ${kind} "${value}"`);

const alternatives = (values: string[], kind: string, allowDot = false) => {
  const names = { count: 0 };
  return values.map((value) => identifier(value, kind, names, allowDot)).join('|');
};

const pathRule = (name: string, pattern: RegExp): HelperRule => ({
  name,
  when: (request) => pattern.test(request.path),
});

const ownersOrMapbox = (owners: string[]) => (owners.length ? owners : ['mapbox']);

const styles = (...ids: string[]): HelperRule => {
  if (ids.length === 0) invalid('rules.styles() needs at least one "owner/styleId"');
  const names = { count: 0 };
  const style = `/styles/v1/(?:${ids
    .map((id) => (typeof id === 'string' ? id.split('/') : invalid('rules.styles() takes "owner/styleId" strings')))
    .map((parts) =>
      parts.length === 2
        ? `${identifier(parts[0] ?? '', 'style owner', names)}/${identifier(parts[1] ?? '', 'style id', names)}`
        : invalid(`style ids look like "owner/styleId" (got "${parts.join('/')}")`),
    )
    .join('|')})`;
  return pathRule(
    `styles(${ids.join(', ')})`,
    new RegExp(`^${style}(?:(?:/(?!draft(?:/|$))[\\w-]+)?/(?:sprite(?:@[\\d.]+x)?\\.(?:json|png)|iconset\\.pbf))?$`),
  );
};

const tilesets = (...ids: string[]): HelperRule => {
  if (ids.length === 0) invalid('rules.tilesets() needs at least one tileset id');
  const member = new RegExp(`^(?:${alternatives(ids, 'tileset id', true)})$`);
  const shape =
    /^\/(?:v4\/([^/]+)(?:\.json|\/\d+\/\d+\/\d+(?:@[\d.]+x)?\.[\w.]+)|raster\/v1\/([^/]+)\/\d+\/\d+\/\d+(?:@[\d.]+x)?\.[\w.]+|rasterarrays\/v1\/([^/]+)\/\d+\/\d+\/\d+\.[\w.]+|3dtiles\/v1\/([^/]+)(?:\/[\w.@-]+)+)$/;
  return {
    name: `tilesets(${ids.join(', ')})`,
    when: (request) => {
      const segment = shape.exec(request.path)?.slice(1).find(Boolean);
      const decoded = segment === undefined ? undefined : decodeComponent(segment);
      return decoded?.split(',').every((id) => member.test(id)) === true;
    },
  };
};

const fonts = (...owners: string[]): HelperRule => {
  const list = ownersOrMapbox(owners);
  return pathRule(
    `fonts(${list.join(', ')})`,
    new RegExp(`^/fonts/v1/(?:${alternatives(list, 'font owner')})/[^/]+/\\d+-\\d+\\.pbf$`),
  );
};

const models = (...owners: string[]): HelperRule => {
  const list = ownersOrMapbox(owners);
  return pathRule(
    `models(${list.join(', ')})`,
    new RegExp(`^/models/v1/(?:${alternatives(list, 'model owner')})(?:/[\\w.@-]+)+$`),
  );
};

const mapRendering = (): HelperRule => {
  const parts = [styles('*/*'), tilesets('*'), fonts('*'), models('*')];
  return { name: 'mapRendering', when: (request) => parts.some((part) => part.when(request)) };
};

const geocodingPath = /^\/(?:geocoding\/v5\/mapbox\.places\/[^/]+\.json|search\/geocode\/v6\/(?:forward|reverse))$/;

const geocoding = (): HelperRule => ({
  name: 'geocoding',
  when: (request) =>
    geocodingPath.test(request.path) &&
    [...request.query].every(([name, value]) => name.toLowerCase() !== 'permanent' || value === 'false'),
});

const searchBox = (): HelperRule =>
  pathRule(
    'searchBox',
    /^\/search\/searchbox\/v1\/(?:suggest|forward|reverse|list\/category|(?:retrieve|category)\/[^/]+)$/,
  );

const directions = (...profiles: string[]): HelperRule => {
  const list = profiles.length ? profiles : ['driving', 'driving-traffic', 'walking', 'cycling'];
  return pathRule(
    `directions(${list.join(', ')})`,
    new RegExp(`^/directions/v5/mapbox/(?:${alternatives(list, 'directions profile')})/[^/]+$`),
  );
};

export const rules = { styles, tilesets, fonts, models, mapRendering, geocoding, searchBox, directions };

const helpers: ReadonlySet<unknown> = new Set(Object.values(rules));
