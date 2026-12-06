import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import express from 'express';
import { createClientTokens, createMapboxHandler, mapboxGlAssets, rules } from 'mapbox-secure';

const accessToken = process.env.MAPBOX_ACCESS_TOKEN;
if (!accessToken) {
  console.error('Set MAPBOX_ACCESS_TOKEN to a Mapbox public token: MAPBOX_ACCESS_TOKEN=pk.… npm run example');
  process.exit(1);
}

const require = createRequire(import.meta.url);
const port = Number(process.env.PORT ?? 3000);
const sessions = new Map();
const tokens = createClientTokens({
  secret: process.env.MAPBOX_SECURE_SIGNING_SECRET ?? randomBytes(48).toString('base64'),
});
const sessionId = (request) => /(?:^|;\s*)sid=([^;]+)/.exec(request.headers.cookie ?? '')?.[1];
const currentUser = (request) => sessions.get(sessionId(request));

const mapbox = createMapboxHandler({
  accessToken,
  authorize: ({ clientToken, context }) => tokens.verify(clientToken) ?? currentUser(context) ?? false,
  allow: [rules.styles('mapbox/standard'), rules.tilesets('mapbox.*'), rules.fonts(), rules.models()],
  onEvent: (event) => {
    const user = event.request?.principal?.sub ?? event.request?.principal?.id ?? '-';
    const detail =
      {
        denied: () => event.reason,
        cancelled: () => `while ${event.stage}, ${event.bytes} bytes sent`,
      }[event.type]?.() ?? event.status;
    console.info(`${event.type.padEnd(9)} ${String(user).padEnd(10)} ${detail} ${event.request?.path ?? ''}`);
  },
});

const app = express();
app.use(express.urlencoded({ extended: false }));
const backToPage = (referer) => {
  const page = URL.parse(referer ?? '');
  return page && ['http:', 'https:'].includes(page.protocol)
    ? `${page.pathname.replace(/^\/+/, '/')}${page.search}`
    : '/';
};
app.post('/login', (request, response) => {
  const id = randomUUID();
  sessions.set(id, { id: String(request.body.name || 'guest').slice(0, 32) });
  response.setHeader('set-cookie', `sid=${id}; Path=/; HttpOnly; SameSite=Lax`);
  response.redirect(303, backToPage(request.get('referer')));
});
app.post('/logout', (request, response) => {
  sessions.delete(sessionId(request));
  response.setHeader('set-cookie', 'sid=; Path=/; Max-Age=0');
  response.redirect(303, backToPage(request.get('referer')));
});
app.get('/api/me', (request, response) => {
  response.json(currentUser(request) ?? null);
});
app.get('/api/mapbox-token', (request, response) => {
  const user = currentUser(request);
  if (user) response.json(tokens.issue({ sub: user.id }));
  else response.status(401).json({ message: 'Sign in first' });
});
app.use('/mapbox', mapbox.middleware);
app.use('/mapbox-gl-js', mapboxGlAssets().middleware);
app.use('/vendor/mapbox-gl', express.static(path.dirname(require.resolve('mapbox-gl/dist/mapbox-gl.js'))));
app.use(
  '/vendor/mapbox-secure',
  express.static(path.resolve(path.dirname(require.resolve('mapbox-secure/client')), '..')),
);
app.get('/', (_request, response) => {
  response.sendFile(path.join(import.meta.dirname, 'index.html'));
});

app.listen(port, () => console.info(`mapbox-secure example running at http://localhost:${port}`));
