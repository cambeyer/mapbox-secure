import { createHandlers, type MapboxHandler } from './adapters.ts';
import { jsonResponse } from './handler.ts';
import { normalizeBasePath } from './paths.ts';
import { invalid, optionsOf, trimTrailingSlashes } from './shared.ts';

export interface MapboxGlAssetsOptions {
  /** Default `https://api.mapbox.com/mapbox-gl-js`. */
  cdn?: string | undefined;
  /** Default `/mapbox-gl-js`. */
  basePath?: string | undefined;
}

const assetPath = /^(?:\/[\w-][\w.-]*)+\.(?:wasm|js)$/;

export const mapboxGlAssets = (options: MapboxGlAssetsOptions = {}): MapboxHandler => {
  const { cdn = 'https://api.mapbox.com/mapbox-gl-js', basePath = '/mapbox-gl-js' } = optionsOf(
    options,
    ['cdn', 'basePath'],
    'mapboxGlAssets()',
  );
  const parsed = typeof cdn === 'string' ? URL.parse(cdn) : null;
  const origin =
    parsed && ['http:', 'https:'].includes(parsed.protocol) && !/[?#]/.test(parsed.href)
      ? trimTrailingSlashes(parsed.href)
      : invalid('`cdn` must be an http(s) URL without a query or hash');
  return createHandlers(async ({ method, target }) => {
    const path = target.split('?')[0] ?? '';
    if (!['GET', 'HEAD'].includes(method.toUpperCase())) {
      return jsonResponse(405, 'Method not allowed', { allow: 'GET, HEAD' });
    }
    if (!assetPath.test(path)) return jsonResponse(404, 'Not found');
    return {
      status: 302,
      headers: new Headers({ location: `${origin}${path}`, 'cache-control': 'public, max-age=86400' }),
      body: null,
    };
  }, normalizeBasePath(basePath));
};
