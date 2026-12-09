import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClientTokens } from '../src/index.ts';

const secret = 'test-secret-that-is-definitely-long-enough-0123456789';

describe('client tokens', () => {
  it('issues tokens GL JS accepts and verifies their claims', () => {
    const tokens = createClientTokens({ secret, ttlSeconds: 600 });
    const { token, expiresAt } = tokens.issue({ sub: 'user-42', org: 'acme' });
    assert.match(token, /^pk\.[\w-]+\.[\w-]+$/);
    assert.ok(Math.abs(expiresAt - (Date.now() + 600_000)) < 2000);
    assert.deepEqual(
      { ...tokens.verify(token), iat: 0 },
      { sub: 'user-42', org: 'acme', iat: 0, exp: expiresAt / 1000 },
    );
  });

  it('issues tokens for claims declared as an interface', () => {
    interface SessionUser {
      sub: string;
      plan: string;
    }
    const user: SessionUser = { sub: 'user-1', plan: 'pro' };
    const tokens = createClientTokens({ secret });
    assert.equal(tokens.verify(tokens.issue(user).token)?.plan, 'pro');
  });

  it('issues a different token every time, even for the same claims in the same second', (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const tokens = createClientTokens({ secret });
    const [first, second] = [tokens.issue({ sub: 'user-42' }), tokens.issue({ sub: 'user-42' })];
    assert.notEqual(first.token, second.token);
    assert.deepEqual(tokens.verify(first.token), tokens.verify(second.token));
  });

  it('rejects forged, tampered, foreign and malformed tokens', () => {
    const tokens = createClientTokens({ secret });
    const { token } = tokens.issue({ sub: 'user-42' });
    const [, payload = '', signature = ''] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'admin', typ: 'mbs1', iat: 1, exp: 9_999_999_999 })).toString(
      'base64url',
    );
    const candidates = [
      `pk.${forged}.${signature}`,
      `pk.${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`,
      `sk.${payload}.${signature}`,
      `${token}.extra`,
      '',
      undefined,
      createClientTokens({ secret: `${secret}-other` }).issue({ sub: 'user-42' }).token,
    ];
    assert.deepEqual(
      candidates.map((candidate) => tokens.verify(candidate)),
      candidates.map(() => null),
    );
  });

  it('accepts only the canonical spelling of a signature', () => {
    const tokens = createClientTokens({ secret });
    const { token } = tokens.issue({ sub: 'user' });
    const [prefix, payload, signature = ''] = token.split('.');
    const respelled = [
      `${signature}=`,
      signature.replaceAll('-', '+').replaceAll('_', '/'),
      `${signature.slice(0, -1)}${signature.at(-1) === 'A' ? 'B' : 'A'}`,
    ].filter(
      (variant) =>
        variant !== signature && Buffer.from(variant, 'base64url').equals(Buffer.from(signature, 'base64url')),
    );
    assert.deepEqual(
      respelled.map((variant) => tokens.verify(`${prefix}.${payload}.${variant}`)),
      respelled.map(() => null),
    );
    assert.ok(tokens.verify(token));
  });

  it('expires tokens, allowing for clock skew', (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const tokens = createClientTokens({ secret, ttlSeconds: 60, clockSkewSeconds: 5 });
    const { token } = tokens.issue({ sub: 'user' });
    context.mock.timers.tick(64_000);
    assert.ok(tokens.verify(token));
    context.mock.timers.tick(2_000);
    assert.equal(tokens.verify(token), null);
  });

  it('refuses tokens issued further in the future than the clock skew allows', (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: 1_700_000_060_000 });
    const tokens = createClientTokens({ secret, ttlSeconds: 600, clockSkewSeconds: 5 });
    const { token } = tokens.issue({ sub: 'user' });
    context.mock.timers.setTime(1_700_000_055_000);
    assert.ok(tokens.verify(token));
    context.mock.timers.setTime(1_700_000_054_000);
    assert.equal(tokens.verify(token), null);
  });

  it('rotates secrets: new tokens use the first secret, old ones still verify', () => {
    const previous = createClientTokens({ secret });
    const rotated = createClientTokens({ secret: [`${secret}-new`, secret] });
    assert.ok(rotated.verify(previous.issue({ sub: 'user' }).token));
    assert.equal(previous.verify(rotated.issue({ sub: 'user' }).token), null);
  });

  it('refuses lifetimes and clock skews that would let tokens live forever, or for days (milliseconds by mistake)', () => {
    assert.doesNotThrow(() => createClientTokens({ secret }).issue({ sub: 'user' }, { ttlSeconds: 86_400 }));
    [Number.NaN, Number.POSITIVE_INFINITY, -1, '30' as never].forEach((clockSkewSeconds) => {
      assert.throws(() => createClientTokens({ secret, clockSkewSeconds }), /clockSkewSeconds/);
    });
    [Number.NaN, Number.POSITIVE_INFINITY, 0, 9, 900_000, '900' as never].forEach((ttlSeconds) => {
      assert.throws(() => createClientTokens({ secret, ttlSeconds }), /ttlSeconds/);
      assert.throws(() => createClientTokens({ secret }).issue({ sub: 'user' }, { ttlSeconds }), /ttlSeconds/);
    });
  });

  it('refuses to issue a token too long to verify or send', () => {
    const tokens = createClientTokens({ secret });
    assert.throws(() => tokens.issue({ sub: 'user', profile: 'x'.repeat(3_000) }), /keep claims small/);
    assert.ok(tokens.verify(tokens.issue({ sub: 'user', profile: 'x'.repeat(1_000) }).token));
  });

  it('refuses weak secrets and Mapbox tokens as secrets', () => {
    assert.throws(() => createClientTokens({ secret: 'short' }), /at least 32/);
    assert.throws(() => createClientTokens({} as never), /at least 32/);
    assert.throws(() => createClientTokens({ secret, ttl: 60 } as never), /has no option `ttl`/);
    assert.throws(() => createClientTokens({ secret }).issue({ sub: 'user', id: 1n } as never), /JSON values/);
    assert.throws(
      () => createClientTokens({ secret }).issue({ sub: 'user' }, { ttl: 60 } as never),
      /has no option `ttl`/,
    );
    const sneaky = { sub: 'user', toJSON: () => ({ sub: 'user', exp: 9_999_999_999 }) };
    const { token, expiresAt } = createClientTokens({ secret }).issue(sneaky);
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { exp: number };
    assert.equal(payload.exp * 1000, expiresAt);
    [
      Object.create({ sub: 'inherited' }),
      new (class {
        get sub() {
          return 'getter';
        }
      })(),
      { sub: 'user', toJSON: () => ({ plan: 'pro' }) },
      { sub: 'user', toJSON: () => ['user'] },
    ].forEach((claims) => {
      assert.throws(
        () => createClientTokens({ secret }).issue(claims),
        /non-empty string `sub`/,
        'a `sub` the signed claims would lose is refused, not issued into a token verify() refuses',
      );
    });
    assert.throws(() => createClientTokens(undefined as never), /at least 32/);
    assert.throws(() => createClientTokens({ secret: 42 as never }), /at least 32/);
    assert.throws(
      () => createClientTokens({ secret: 'pk.eyJ1IjoiYWNtZSIsImEiOiJjbHgxMjMifQ.abcdefghijklmnopqrstuv' }),
      /looks like a Mapbox token/,
    );
  });
});
