import { createHandlers, type MapboxHandler } from './adapters.ts';
import { createCore } from './handler.ts';
import { resolveSettings } from './options.ts';
import type { MapboxHandlerOptions } from './types.ts';

export const createMapboxHandler = <Principal>(options: MapboxHandlerOptions<Principal>): MapboxHandler => {
  const settings = resolveSettings(options);
  return createHandlers(createCore(settings), settings.basePath);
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
  ReportedRequestInfo,
  RuleObject,
} from './types.ts';
