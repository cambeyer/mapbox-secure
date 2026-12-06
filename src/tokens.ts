import { createHmac, timingSafeEqual } from 'node:crypto';
import { invalid } from './shared.ts';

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
  /** Default 900 (15 minutes). */
  ttlSeconds?: number;
  /** Default 30. */
  clockSkewSeconds?: number;
}

export interface ClientTokens {
  issue: (claims: ClientTokenClaims, options?: { ttlSeconds?: number }) => IssuedClientToken;
  verify: (token: string | null | undefined) => VerifiedClientToken | null;
}

const tokenType = 'mbs1';

const sign = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest();

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const parseClaims = (payload: string): Record<string, unknown> | null => {
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof claims === 'object' && claims !== null ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

export const createClientTokens = ({
  secret,
  ttlSeconds = 900,
  clockSkewSeconds = 30,
}: ClientTokensOptions): ClientTokens => {
  const secrets: readonly string[] = typeof secret === 'string' ? [secret] : secret;
  const weakSecretMessage =
    'createClientTokens needs a secret of at least 32 characters (e.g. `openssl rand -base64 48`)';
  const signingSecret = secrets[0] ?? invalid(weakSecretMessage);
  if (secrets.some((candidate) => typeof candidate !== 'string' || candidate.length < 32)) invalid(weakSecretMessage);
  if (secrets.some((candidate) => /^[pst]k\.[\w-]+\.[\w-]+$/.test(candidate))) {
    invalid('the client-token secret looks like a Mapbox token; use a separate random secret');
  }
  if (!(isFiniteNumber(ttlSeconds) && ttlSeconds > 0)) invalid('ttlSeconds must be a positive number');
  if (!(isFiniteNumber(clockSkewSeconds) && clockSkewSeconds >= 0)) {
    invalid('clockSkewSeconds must be a number of seconds, 0 or more');
  }

  return {
    issue: (claims, options) => {
      if (typeof claims?.sub !== 'string' || claims.sub === '') {
        invalid('tokens.issue() needs a non-empty string `sub`');
      }
      const lifetime = options?.ttlSeconds ?? ttlSeconds;
      if (!(isFiniteNumber(lifetime) && lifetime > 0)) invalid('ttlSeconds must be a positive number');
      const issuedAt = Math.floor(Date.now() / 1000);
      const expiresAt = issuedAt + Math.ceil(lifetime);
      const unsigned = `pk.${Buffer.from(JSON.stringify({ ...claims, typ: tokenType, iat: issuedAt, exp: expiresAt })).toString('base64url')}`;
      return {
        token: `${unsigned}.${sign(signingSecret, unsigned).toString('base64url')}`,
        expiresAt: expiresAt * 1000,
      };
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
      const { typ: _type, ...verified } = claims;
      return verified as VerifiedClientToken;
    },
  };
};
