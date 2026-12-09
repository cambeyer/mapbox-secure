import { failure } from './shared.ts';

const unavailable = (): never => {
  throw failure(
    "this is the server entry, which needs Node.js; Edge runtimes are not supported, so use the Node.js runtime. In browser code, import { secureMapbox } from 'mapbox-secure/client'.",
  );
};

export const {
  createClientTokens,
  createMapboxHandler,
  DEFAULT_BASE_PATH,
  mapboxGlAssets,
  OversizedBodyError,
  PLACEHOLDER_TOKEN,
  rules,
  SKU_HEADER,
  TOKEN_HEADER,
  TokenInBodyError,
  TrailingDataError,
  UnproductiveBodyError,
} = new Proxy<Record<string, typeof unavailable>>({}, { get: () => unavailable });

unavailable();
