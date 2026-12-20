# Per-user tokens in depth

How the browser client gets, refreshes and sends per-user tokens, and what happens when your token endpoint is slow or down. The [README](https://github.com/cambeyer/mapbox-secure#per-user-token-mode) has the setup; this page has the details.

## Contents

- [Refresh](#refresh)
- [Outages and slow token endpoints](#outages-and-slow-token-endpoints)
- [What `getToken` may return](#what-gettoken-may-return)
- [Transport: header or URL](#transport-header-or-url)
- [Validation and claims](#validation-and-claims)
- [Switching users](#switching-users)
- [Running several servers](#running-several-servers)

## Refresh

Tokens refresh automatically:

- at 75% of their lifetime;
- for tokens shorter than two minutes, 30 seconds before expiry, but not before half of the lifetime;
- always at least 7 seconds before expiry, so map requests don't wait for a refresh as long as `getToken` answers within a couple of seconds;
- as soon as a tab or device that slept past that point becomes visible again.

Timing and clocks:

- **Tokens with `iat` and `exp` claims**, such as those from `createClientTokens`, are timed by the token's own lifetime (`exp − iat`), counted from when the token arrives. A wrong clock on the user's device doesn't matter.
- The client treats a token it hasn't seen as issued when it arrives, or at most `tokenTimeoutMs` after its `getToken` call started, and never more than 15 seconds after.
- It remembers the expiry of the last 256 tokens it has seen for each `baseUrl`. A token handed back again, even to a new `secureMapbox` after a remount or a device sleep, keeps its real expiry.
- It can't tell how old a token it sees for the first time is, or how long a sleep lasted when a clock change hides it. So `getToken` should return a newly issued token every time (use `cache: 'no-store'`).
- **Other tokens:** `expiresAt` is compared with the device's clock.
- If the device's clock jumps (it is changed, or the device sleeps), map requests wait for a new token instead of trusting the current one, unless the token endpoint is down.
- A `getToken` call the device slept through, or during which its clock was changed (which can hide a sleep), is made again, since its token may have been issued before the sleep.

`refreshToken()` fetches a new token now. If a refresh is already under way, it fetches another once that settles, so the token reflects changes made since.

## Outages and slow token endpoints

If a refresh fails, map requests keep using the current token until it has less than 2 seconds left. Then they wait for the next token, instead of going out with an expired one and leaving holes in the map.

- **Retries.** The client retries after 2 seconds, doubling up to 10 seconds, while a map is waiting or the current token is still valid.
- **Timeouts.** A `getToken` call that hasn't finished after `tokenTimeoutMs` (15 seconds by default) is abandoned through its `signal` and counts as a failure. Pass the `signal` on to `fetch`: a call that ignores it keeps a connection open.
- **Hung calls.** A new call starts only while fewer than 2 calls started in the last 4 timeouts, and never while 4 are still open. Four calls that never finish stop the client calling `getToken` again, so the page can't run out of connections to your origin (browsers allow six per host over HTTP/1.1); map requests then wait until one of those calls answers, or give up as below. A call still running a second after its `signal` aborted logs a one-time warning: ``mapbox-secure: getToken() ignores its `signal`; pass it on to fetch so stuck calls are cancelled``. An attempt made while no call can start waits out its own timeout.
- **First answer wins.** The client takes the first usable token any running call returns, and reports a call that fails at once (such as a `401`) right away.
- **Longest wait.** A request waits at most 5 minutes for a token (or one `tokenTimeoutMs` plus 2 seconds, if that is longer), then goes out without one and gets `401`. That covers every request, with or without an abort signal, including `secure.fetch`.

### Reporting failures

- The first attempt rejects `secure.ready` instead of calling `onTokenError`.
- Every failure of a background refresh goes to `onTokenError` once. Errors it throws are ignored.
- A failed `refreshToken()` call rejects that call.
- Without `onTokenError`, the first failure of each outage is logged with `console.warn`: `mapbox-secure: could not get a token, so map requests wait for one; …`, or `… keep the current one until it expires; …` while the current token is still valid.

### Tokens that are too short or too late

- A token with `iat` and an expiry must live at least 10 seconds (`exp` minus `iat`). Shorter ones count as failures.
- A token handed back again with less than 8 seconds left counts as a failure.
- A token without `iat` that has less than 10 seconds left by the device's clock, or already looks expired, is used for 30 seconds at a time, because the device's clock may be wrong. If its `getToken` call took longer than 15 seconds (or `tokenTimeoutMs`, if shorter), it is refused as late instead.
- A token with no expiry at all (no `exp` claim and no `expiresAt`) is treated as lasting 10 minutes.

## What `getToken` may return

`getToken({ signal })` returns a promise of a token string, or of `{ token, expiresAt? }`. `createClientTokens().issue()` returns exactly that shape.

- `expiresAt` may be epoch milliseconds, a date string with a time zone (`Z` or an offset), or a `Date`. It defaults to the token's `exp` claim.
- With an `iat` claim, only the lifetime `expiresAt − iat` is used, counted from when the token arrives.
- Clear errors are thrown (and reported like any failure) when `getToken` returns:
  - a `Response`: return `await response.json()` or a token string;
  - nothing, or the placeholder token;
  - a Mapbox `sk.` or `tk.` token;
  - a token with characters that can't go in a request header;
  - `expiresAt` in seconds, without a time zone, not a date, or far beyond any date.

## Transport: header or URL

Tokens travel in the `x-mapbox-secure-token` request header (`TOKEN_HEADER`), not the URL. GL JS itself only ever holds the placeholder, so its own links (such as "Improve this map") can't leak them.

The exceptions, where the token goes in the URL as `access_token`:

- **Raster-array tiles.** GL JS replaces all request headers for them.
- **3D models on GL JS 3.26–3.31**, which drop them.

Consequences:

- A custom `.gltf` model that references separate buffer or image files needs GL JS 3.35 or later (or cookie mode). Earlier versions fetch those files without `transformRequest`. `.glb` models, which is what Mapbox serves, are self-contained.
- GL JS keeps a raster-array tile's first URL for its later band requests. A weather map that stays open past the token's lifetime gets `401` when the band changes. Use cookie mode, or a longer `ttlSeconds`, for long-running raster-array animations.
- Raster-array tiles also carry the per-map `sku` in their URL, so the browser cache misses on each new map load.

## Validation and claims

- Tokens are HMAC-SHA256 signed, checked with constant-time comparison, and allow for clock skew (`clockSkewSeconds`, default 30).
- Keep `clockSkewSeconds` at least 15 plus how far your servers' clocks drift apart. The client treats a token as issued when it arrives, up to 15 seconds after its `getToken` call started, and relies on this tolerance to cover the difference.
- Pass `secret` an array to rotate keys: the first signs, all verify. The secret must be 32+ characters and must not be a Mapbox token.
- `ttlSeconds` is 10 to 86400 (a day); the default is 900. The cap catches milliseconds passed by mistake. `issue(claims, { ttlSeconds })` overrides it per token.
- Add extra claims (`tokens.issue({ sub, plan: 'pro' })`) and use them in rules. Keep them small: `issue` refuses tokens longer than 2048 characters.
- `issue` needs a non-empty string `sub`. It sets `typ`, `iat`, `exp` and a random `jti` (so no two tokens are alike), replacing any of your own.
- `issue` returns `{ token, expiresAt }`, with `expiresAt` in epoch milliseconds.
- `verify` returns your claims with `iat` and `exp`, or `null`. It never throws.
- Per-user tokens are bearer tokens until they expire, so keep the TTL short.

## Switching users

When the signed-in user changes, call `secure.reset()`:

```ts
await signIn(credentials);
await secure.reset(); // forgets the old user's token and fetches one for the new user
```

`reset()` forgets the token, aborts `getToken` calls in flight and ignores their answers, then fetches a new token. It returns a promise that settles like `ready` does for the new token (at once in cookie mode). `ready` itself is unchanged. It does nothing after `stop()`.

`stop()` stops refreshing and forgets the token, for logout or unmount. It can't be undone: call `secureMapbox` again. A map keeps the `transformRequest` it was created with, so recreate the map too. Requests still waiting for a token when `stop()` is called are released without one.

If you must replace the `secureMapbox` instance under a live map, send the map's requests through whichever instance is current, and ask again if the instance changed while a request waited:

```ts
let current = secureMapbox(mapboxgl, options); // replace it, and stop() the old one, to switch users
const transformRequest: typeof current.transformRequest = async (url, type, request) => {
  const instance = current;
  const result = await instance.transformRequest(url, type, request);
  return instance === current || request?.signal?.aborted ? result : transformRequest(url, type, request);
};
const map = new mapboxgl.Map({ container: 'map', style: 'mapbox://styles/mapbox/standard', transformRequest });
```

## Running several servers

mapbox-secure keeps no state between requests. In per-user token mode, every instance needs the same `secret`: read it from an environment variable, and never generate it at startup.

Create `createClientTokens` lazily in frameworks that load route modules at build time, such as Next.js: `next build` loads them without the secret.
