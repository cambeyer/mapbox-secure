import { createHandlers, type MapboxHandler } from './adapters.ts';
import { createCore } from './handler.ts';
import { normalizeBasePath } from './paths.ts';
import { DEFAULT_BASE_PATH, optionsOf } from './shared.ts';
import type { MapboxHandlerOptions } from './types.ts';

const handlerOptionNames = [
  'accessToken',
  'authorize',
  'allow',
  'basePath',
  'allowlistMode',
  'requireSku',
  'allowedFetchSites',
  'upstream',
  'referer',
  'timeoutMs',
  'http2',
  'agent',
  'onEvent',
] as const;

export const createMapboxHandler = <Principal>(options: MapboxHandlerOptions<Principal>): MapboxHandler => {
  const settings = optionsOf(options, handlerOptionNames, 'createMapboxHandler()');
  return createHandlers(createCore(settings), normalizeBasePath(settings.basePath ?? DEFAULT_BASE_PATH));
};

export type { HandlerExtras, MapboxHandler, NodeMiddleware } from './adapters.ts';
export { type MapboxGlAssetsOptions, mapboxGlAssets } from './assets.ts';
export { OversizedBodyError, TokenInBodyError, TrailingDataError, UnproductiveBodyError } from './redact.ts';
export { type HelperRule, rules } from './rules.ts';
export { DEFAULT_BASE_PATH, PLACEHOLDER_TOKEN, SKU_HEADER, TOKEN_HEADER } from './shared.ts';
export {
  type ClientTokenClaims,
  type ClientTokens,
  type ClientTokensOptions,
  createClientTokens,
  type IssuedClientToken,
  type VerifiedClientToken,
} from './tokens.ts';
export type {
  AllowRule,
  AuthorizedRequestInfo,
  AuthorizeFunction,
  Awaitable,
  CancelStage,
  DenyReason,
  FetchSite,
  MapboxEvent,
  MapboxHandlerOptions,
  MapboxRequestInfo,
  RuleObject,
} from './types.ts';
