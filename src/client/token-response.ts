import { attempt, failure, isFiniteNumber, isVisibleAscii, PLACEHOLDER_TOKEN, propertyOf } from '../shared.ts';

export type ClientTokenResponse = string | { token: string; expiresAt?: number | string | Date | undefined };

const millisecondsThreshold = 1e12;
const latestPlausibleExpiryMs = 1e14;
const zoned = /(?:Z|[+-]\d\d:?\d\d|GMT|UTC?|[ECMP][SD]T)\s*(?:\([^)]*\))?$/i;

const decodeClaims = (token: string): unknown => {
  const payload = (token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
  return attempt(() => JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, '='))), undefined);
};

const refuse: (problem: string) => never = (problem) => {
  throw failure(`getToken() returned ${problem}`);
};

const toMilliseconds = (value: unknown) => (isFiniteNumber(value) ? value * 1000 : undefined);

export const parseTokenResponse = (response: ClientTokenResponse) => {
  if (typeof propertyOf(response, 'json') === 'function') {
    refuse('a Response; return `await response.json()` or a token string');
  }
  const given = typeof response === 'string' ? response : response?.token;
  const token = typeof given === 'string' ? given.trim() : given;
  if (typeof token !== 'string' || token === '') refuse('no token');
  if (/^[st]k\./i.test(token)) {
    refuse('a Mapbox secret or temporary token; return a per-user token from tokens.issue()');
  }
  if (!isVisibleAscii(token)) {
    refuse('a token with characters that cannot go in a request header');
  }
  const stated: unknown = typeof response === 'string' ? undefined : response.expiresAt;
  if (typeof stated === 'string' && /\d:\d\d/.test(stated) && !zoned.test(stated.trim())) {
    refuse('an expiresAt time without a time zone; add Z or an offset, or use epoch milliseconds');
  }
  const declared =
    stated === undefined || stated === null
      ? undefined
      : stated instanceof Date
        ? stated.getTime()
        : typeof stated === 'string'
          ? Date.parse(stated)
          : stated;
  if (declared !== undefined && !isFiniteNumber(declared)) {
    refuse('an expiresAt that is not a date; use epoch milliseconds');
  }
  if (declared !== undefined && declared < millisecondsThreshold) {
    refuse('expiresAt in seconds; use epoch milliseconds');
  }
  if (token === PLACEHOLDER_TOKEN) {
    refuse('the placeholder token; return a per-user token');
  }
  const claims = decodeClaims(token);
  const expiresAt = declared ?? toMilliseconds(propertyOf(claims, 'exp'));
  if (expiresAt !== undefined && expiresAt >= latestPlausibleExpiryMs) {
    refuse('an expiry far beyond any date; use epoch milliseconds for expiresAt and seconds for exp');
  }
  return { token, issuedAt: toMilliseconds(propertyOf(claims, 'iat')), expiresAt };
};
