import { createHandlers, type MapboxHandler } from './adapters.ts';
import { normalizeBasePath, pathOf } from './paths.ts';
import { allowedMethods, jsonResponse, methodRefusal } from './respond.ts';
import { invalid, isWebUrl, optionsOf, plainWebUrl, trimTrailingSlashes } from './shared.ts';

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
    { cdn: true, basePath: true },
    'mapboxGlAssets()',
  );
  const parsed = typeof cdn === 'string' ? URL.parse(cdn) : null;
  const origin =
    isWebUrl(parsed) && !/[?#]/.test(parsed.href)
      ? trimTrailingSlashes(parsed.href)
      : invalid(`\`cdn\` ${plainWebUrl}`);
  return createHandlers(
    async ({ method, target }) => {
      const path = pathOf(target);
      if (!allowedMethods.includes(method.toUpperCase())) return jsonResponse(...methodRefusal);
      if (!assetPath.test(path)) return jsonResponse(404, 'Not found');
      return {
        status: 302,
        headers: new Headers({ location: `${origin}${path}`, 'cache-control': 'public, max-age=86400' }),
        body: null,
      };
    },
    normalizeBasePath(basePath),
    false,
  );
};
