import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { attempt, invalid, isFiniteNumber, isObject, optionsOf, propertyOf } from './shared.ts';

export interface ClientTokenClaims {
  sub: string;
  [claim: string]: unknown;
}

export interface VerifiedClientToken extends ClientTokenClaims {
  iat: number;
  exp: number;
}

export interface IssuedClientToken {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface ClientTokensOptions {
  /** HMAC secret(s), 32+ characters. The first signs; all verify (for rotation). Not your Mapbox token. */
  secret: string | readonly string[];
  /** Default 900 (15 minutes). From 10 to 86400 (a day). */
  ttlSeconds?: number | undefined;
  /** Default 30. */
  clockSkewSeconds?: number | undefined;
}

export interface ClientTokens {
  issue: <Claims extends { sub: string }>(
    claims: Claims,
    options?: { ttlSeconds?: number | undefined },
  ) => IssuedClientToken;
  verify: (token: string | null | undefined) => VerifiedClientToken | null;
}

const tokenType = 'mbs1';
const identifierBytes = 9;
const maximumIssuedLength = 2048;

const sign = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest();

const minimumLifetimeSeconds = 10;
const maximumLifetimeSeconds = 86_400;
const lifetimeMessage = `\`ttlSeconds\` must be a number of seconds from ${minimumLifetimeSeconds} to ${maximumLifetimeSeconds} (a day)`;
const validLifetime = (value: unknown): number =>
  isFiniteNumber(value) && value >= minimumLifetimeSeconds && value <= maximumLifetimeSeconds
    ? value
    : invalid(lifetimeMessage);

const serialized = (claims: object) =>
  attempt(() => JSON.stringify(claims), undefined) ??
  invalid('tokens.issue() claims must be JSON values (no BigInt or circular references)');

const parseClaims = (payload: string) => {
  const claims: unknown = attempt(() => JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), null);
  return isObject(claims) ? claims : null;
};

export const createClientTokens = (options: ClientTokensOptions): ClientTokens => {
  const weakSecretMessage =
    'createClientTokens() needs a `secret` of at least 32 characters (e.g. `openssl rand -base64 48`)';
  const {
    secret,
    ttlSeconds = 900,
    clockSkewSeconds = 30,
  } = optionsOf(
    options ?? invalid(weakSecretMessage),
    { secret: true, ttlSeconds: true, clockSkewSeconds: true },
    'createClientTokens()',
  );
  const secrets: readonly string[] =
    typeof secret === 'string' ? [secret] : Array.isArray(secret) ? secret : invalid(weakSecretMessage);
  const signingSecret = secrets[0] ?? invalid(weakSecretMessage);
  if (secrets.some((candidate) => typeof candidate !== 'string' || candidate.length < 32)) invalid(weakSecretMessage);
  if (secrets.some((candidate) => /^[pst]k\.[\w-]+\.[\w-]+$/.test(candidate))) {
    invalid('the client-token secret looks like a Mapbox token; use a separate random secret');
  }
  validLifetime(ttlSeconds);
  if (!(isFiniteNumber(clockSkewSeconds) && clockSkewSeconds >= 0)) {
    invalid('`clockSkewSeconds` must be a number of seconds, 0 or more');
  }

  return {
    issue: (claims, options) => {
      const given: unknown = isObject(claims) ? JSON.parse(serialized(claims)) : undefined;
      const subject = propertyOf(given, 'sub');
      if (!isObject(given) || typeof subject !== 'string' || subject === '') {
        return invalid('tokens.issue() needs a non-empty string `sub`');
      }
      const lifetime = validLifetime(
        optionsOf(options, { ttlSeconds: true }, 'tokens.issue()').ttlSeconds ?? ttlSeconds,
      );
      const issuedAt = Math.floor(Date.now() / 1000);
      const expiresAt = issuedAt + Math.ceil(lifetime);
      const payload = {
        ...given,
        typ: tokenType,
        iat: issuedAt,
        exp: expiresAt,
        jti: randomBytes(identifierBytes).toString('base64url'),
      };
      const unsigned = `pk.${Buffer.from(serialized(payload)).toString('base64url')}`;
      const token = `${unsigned}.${sign(signingSecret, unsigned).toString('base64url')}`;
      if (token.length > maximumIssuedLength) {
        invalid(
          `tokens.issue() made a ${token.length}-character token; keep claims small (at most ${maximumIssuedLength})`,
        );
      }
      return { token, expiresAt: expiresAt * 1000 };
    },
    verify: (token) => {
      const [prefix, payload = '', signature = '', ...rest] =
        typeof token === 'string' && token.length <= 4096 ? token.split('.') : [];
      if (prefix !== 'pk' || rest.length > 0) return null;
      const given = Buffer.from(signature, 'base64url');
      const genuine =
        given.toString('base64url') === signature &&
        secrets.some((candidate) => {
          const expected = sign(candidate, `pk.${payload}`);
          return expected.length === given.length && timingSafeEqual(expected, given);
        });
      const claims = genuine ? parseClaims(payload) : null;
      const now = Date.now() / 1000;
      if (
        claims?.typ !== tokenType ||
        typeof claims.sub !== 'string' ||
        typeof claims.iat !== 'number' ||
        typeof claims.exp !== 'number' ||
        claims.exp + clockSkewSeconds <= now ||
        claims.iat - clockSkewSeconds > now
      ) {
        return null;
      }
      const { typ: _type, jti: _identifier, ...verified } = claims;
      return { ...verified, sub: claims.sub, iat: claims.iat, exp: claims.exp };
    },
  };
};
