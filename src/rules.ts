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

const globToRegExp = (glob: string): RegExp =>
  glob.startsWith('/')
    ? new RegExp(
        `^${glob
          .split('**')
          .map((part) => part.split('*').map(escapePattern).join('[^/]*'))
          .join('.*')}$`,
      )
    : invalid(`path globs must start with "/" (got "${glob}")`);

const pathMatcher = (path: string | RegExp): ((candidate: string) => boolean) => {
  const pattern =
    typeof path === 'string'
      ? globToRegExp(path)
      : path.source.startsWith('^')
        ? new RegExp(path.source, path.flags.replace(/[gy]/g, ''))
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
  if (rule?.path === undefined && rule?.when === undefined) return invalid(`allow[${index}] needs a path and/or when`);
  const matches = rule.path === undefined ? () => true : pathMatcher(rule.path);
  const when = rule.when ?? (() => true);
  return {
    name: rule.name ?? String(rule.path ?? `allow[${index}]`),
    test: (request) => matches(request.path) && when(request),
  };
};

export const compileRules = <Principal>(rules: readonly AllowRule<Principal>[]): CompiledRule<Principal>[] =>
  Array.isArray(rules) && rules.length > 0
    ? rules.map(compileRule)
    : invalid('`allow` must be a non-empty array of rules (start with `rules.mapRendering()`)');

const identifier = (value: string, kind: string, allowDot = false): string =>
  (allowDot ? /^[\w.*-]+$/ : /^[\w*-]+$/).test(value)
    ? value
        .split('*')
        .map(escapePattern)
        .join(allowDot ? '[\\w.-]*' : '[\\w-]*')
    : invalid(`invalid ${kind} "${value}"`);

const alternatives = (values: string[], kind: string, allowDot = false) =>
  values.map((value) => identifier(value, kind, allowDot)).join('|');

const pathRule = (name: string, pattern: RegExp): HelperRule => ({
  name,
  when: (request) => pattern.test(request.path),
});

const ownersOrMapbox = (owners: string[]) => (owners.length ? owners : ['mapbox']);

const styles = (...ids: string[]): HelperRule => {
  if (ids.length === 0) invalid('rules.styles() needs at least one "owner/styleId"');
  const style = `/styles/v1/(?:${ids
    .map((id) => id.split('/'))
    .map((parts) =>
      parts.length === 2
        ? `${identifier(parts[0] ?? '', 'style owner')}/${identifier(parts[1] ?? '', 'style id')}`
        : invalid(`style ids look like "owner/styleId" (got "${parts.join('/')}")`),
    )
    .join('|')})`;
  return pathRule(
    `styles(${ids.join(', ')})`,
    new RegExp(`^${style}(?:(?:/[\\w-]+)?/(?:sprite(?:@[\\d.]+x)?\\.(?:json|png)|iconset\\.pbf))?$`),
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

const geocoding = (): HelperRule =>
  pathRule('geocoding', /^\/(?:geocoding\/v5\/mapbox\.places\/[^/]+\.json|search\/geocode\/v6\/(?:forward|reverse))$/);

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
