import { attempt, invalid, isObject, PLACEHOLDER_TOKEN, propertyOf } from '../shared.ts';

/** The `mapbox-gl` default export (`import mapboxgl from 'mapbox-gl'`, or the `mapboxgl` script-tag global). */
export interface MapboxGlProperties {
  version?: string;
  accessToken: string | null | undefined;
  baseApiUrl: string | null | undefined;
  dracoUrl?: string;
  meshoptUrl?: string;
  buildingGenUrl?: string;
}

/** The `mapbox-gl/esm` module (`import * as mapboxgl from 'mapbox-gl/esm'`). */
export interface MapboxGlFunctions {
  version?: string;
  setAccessToken: (token: string) => void;
  setBaseApiUrl: (url: string) => void;
  getDracoUrl?: () => string;
  setDracoUrl?: (url: string) => void;
  getMeshoptUrl?: () => string;
  setMeshoptUrl?: (url: string) => void;
  getBuildingGenUrl?: () => string;
  setBuildingGenUrl?: (url: string) => void;
}

export type MapboxGlNamespace = MapboxGlProperties | MapboxGlFunctions | { default: MapboxGlProperties };

const minimumVersion = { major: 3, minor: 26 };
const modelHeadersMinor = 32;

const assetAccessors = {
  dracoUrl: ['getDracoUrl', 'setDracoUrl'],
  meshoptUrl: ['getMeshoptUrl', 'setMeshoptUrl'],
  buildingGenUrl: ['getBuildingGenUrl', 'setBuildingGenUrl'],
} as const;

export const parseUrl = (value: string, base?: string): URL | undefined =>
  attempt(() => new URL(value, base), undefined);

const unconfigurable: () => never = () =>
  invalid("could not configure Mapbox GL JS; pass the 'mapbox-gl' default export or the 'mapbox-gl/esm' module");

export const configure = (namespace: MapboxGlNamespace) => {
  const unwrapped = propertyOf(namespace, 'default');
  const holder = isObject(unwrapped) ? unwrapped : isObject(namespace) ? namespace : {};
  const gl = holder as Partial<MapboxGlProperties & MapboxGlFunctions & { config: unknown }>;
  if (typeof gl.version !== 'string') unconfigurable();
  const [major = 0, minor = 0] = /^\d+\.\d+/.test(gl.version) ? gl.version.split('.').map(Number) : [];
  if (major < minimumVersion.major || (major === minimumVersion.major && minor < minimumVersion.minor)) {
    invalid(`Mapbox GL JS ${gl.version} is not supported; use 3.26 or later`);
  }
  const setters = typeof gl.setBaseApiUrl === 'function' && typeof gl.setAccessToken === 'function';
  const assign = (baseUrl: string) =>
    attempt(() => {
      if (setters) {
        gl.setBaseApiUrl?.(baseUrl);
        gl.setAccessToken?.(PLACEHOLDER_TOKEN);
        return true;
      }
      gl.baseApiUrl = baseUrl;
      gl.accessToken = PLACEHOLDER_TOKEN;
      return gl.baseApiUrl === baseUrl && gl.accessToken === PLACEHOLDER_TOKEN;
    }, false);
  const entry = (holder: Partial<Record<string, unknown>>, key: string) => ({
    get: () => holder[key],
    set: (url: string) => {
      holder[key] = url;
    },
  });
  const assets = () => {
    const config = isObject(gl.config) ? gl.config : {};
    const providers = isObject(config.TILE_PROVIDER_URLS) ? config.TILE_PROVIDER_URLS : {};
    return [
      ...Object.entries(assetAccessors).map(([key, [getter, setter]]) =>
        setters ? { get: () => gl[getter]?.(), set: (url: string) => gl[setter]?.(url) } : entry(holder, key),
      ),
      entry(config, 'RTL_TEXT_URL'),
      ...Object.keys(providers).map((name) => entry(providers, name)),
    ];
  };
  return {
    modelHeaders: major > minimumVersion.major || minor >= modelHeadersMinor,
    point: (baseUrl: string) => {
      if (!assign(baseUrl)) unconfigurable();
    },
    rehome: (endpointOrigin: string, assetsOrigin: string) => {
      assets().forEach(({ get, set }) => {
        attempt(() => {
          const current = parseUrl(String(get()), endpointOrigin);
          if (current?.origin === endpointOrigin && current.pathname.startsWith('/mapbox-gl-js/')) {
            set(`${assetsOrigin}${current.pathname}`);
          }
        }, undefined);
      });
    },
  };
};
