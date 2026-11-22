import { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { compress } from 'hono/compress';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import chat from './routes/chat';
import shop from './routes/shop';
import admin, { ADMIN_ENABLED } from './routes/admin';
import { clientKey, hit } from './ratelimit';
import { ensureSchema } from './db';

const app = new Hono();

const CORS_ORIGIN = (process.env.CORS_ORIGIN || '').trim();
const MAX_BODY = 12 * 1024 * 1024; // multipart: images and audio
const MAX_JSON = 256 * 1024; // chat payloads are text

// ── Compression ─────────────────────────────────────────────────────
// Only for API responses, which are small JSON bodies. The two HTML pages are
// handled below: streaming a 414 KB gzipped page through `compress()` on a
// small container was measured at ~5 KB/s, so those are compressed once at boot
// with the native zlib binding instead.
app.use(compress());

// ── Static HTML, read and compressed once ───────────────────────────
// The two pages never change while the process runs. `serveStatic` set neither
// ETag nor Cache-Control, so every visit re-downloaded all 633 KB of index.html
// (the artwork is inlined as base64 data URLs). Now each page carries a strong
// ETag per encoding and a pre-built gzip body.
type Page = { html: Buffer; gzip: Uint8Array; etag: string; etagGzip: string };

function loadPage(rel: string): Page {
  const html = readFileSync(new URL(rel, import.meta.url));
  const hash = createHash('sha1').update(html).digest('base64url');
  return {
    html,
    gzip: Bun.gzipSync(html),
    etag: '"' + hash + '"',
    etagGzip: '"' + hash + '-gz"',
  };
}
const PAGE_INDEX = loadPage('../index.html');
const PAGE_ADMIN = loadPage('../admin/index.html');

function servePage(c: any, page: Page) {
  const acceptsGzip = (c.req.header('accept-encoding') || '').includes('gzip');
  const etag = acceptsGzip ? page.etagGzip : page.etag;
  const inm = c.req.header('if-none-match') || '';

  c.header('ETag', etag);
  c.header('Content-Type', 'text/html; charset=UTF-8');
  c.header('Cache-Control', 'public, max-age=0, must-revalidate');
  // The body varies with Accept-Encoding; without this a shared cache can hand
  // the gzipped body to a client that never asked for it.
  c.header('Vary', 'Accept-Encoding');
  if (inm.split(',').some((tag: string) => tag.trim() === etag)) {
    return c.body(null, 304);
  }
  if (acceptsGzip) {
    c.header('Content-Encoding', 'gzip');
    return c.body(page.gzip);
  }
  return c.body(page.html);
}


// ── Security headers ────────────────────────────────────────────────
// No CSP: both pages rely on inline event handlers and the Tailwind CDN, so a
// policy permissive enough to run them ('unsafe-inline') would not stop the
// injection it is meant to stop. Escaping at the render site is the real fix.
app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  // The Space embeds this app in an iframe on huggingface.co, so framing must be
  // allowed for that one host — DENY blanks the Space with a broken-page icon.
  c.header('X-Frame-Options', 'SAMEORIGIN');
  c.header('Content-Security-Policy', "frame-ancestors 'self' https://huggingface.co https://*.huggingface.co");
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Permissions-Policy', 'geolocation=(), camera=(self), microphone=(self)');
  await next();
});

// ── CORS ────────────────────────────────────────────────────────────
// Same-origin by default. Set CORS_ORIGIN to a comma-separated allowlist when
// the frontend is served from another host; `*` is accepted but never combined
// with credentials.
app.use('/api/*', async (c, next) => {
  const origin = c.req.header('origin');
  if (CORS_ORIGIN && origin) {
    const allowed = CORS_ORIGIN.split(',').map((o) => o.trim());
    if (allowed.includes('*') || allowed.includes(origin)) {
      c.header('Access-Control-Allow-Origin', allowed.includes('*') ? '*' : origin);
      c.header('Vary', 'Origin');
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      c.header('Access-Control-Max-Age', '600');
    }
  }
  if (c.req.method === 'OPTIONS') return c.body(null, 204);
  await next();
});

// ── Body size ───────────────────────────────────────────────────────
app.use('/api/*', async (c, next) => {
  const length = Number(c.req.header('content-length') || 0);
  const isJson = (c.req.header('content-type') || '').includes('application/json');
  const limit = isJson ? MAX_JSON : MAX_BODY;
  if (length > limit) {
    return c.json({ error: `Payload too large (max ${Math.round(limit / 1024)} KB)` }, 413);
  }
  await next();
});

// ── Rate limits ─────────────────────────────────────────────────────
// Chat calls cost money and seconds; login is the only credential check.
app.use('/api/chat', async (c, next) => {
  const wait = hit(`chat:${clientKey(c)}`, 20, 60_000);
  if (wait) return c.json({ error: `Too many requests, retry in ${wait}s` }, 429);
  await next();
});
app.use('/api/chat/*', async (c, next) => {
  const wait = hit(`chat:${clientKey(c)}`, 20, 60_000);
  if (wait) return c.json({ error: `Too many requests, retry in ${wait}s` }, 429);
  await next();
});
app.use('/api/admin/login', async (c, next) => {
  const wait = hit(`login:${clientKey(c)}`, 5, 60_000);
  if (wait) return c.json({ error: `Too many attempts, retry in ${wait}s` }, 429);
  await next();
});
app.use('/api/shop-info', async (c, next) => {
  const wait = hit(`shop:${clientKey(c)}`, 30, 60_000);
  if (wait) return c.json({ error: `Too many requests, retry in ${wait}s` }, 429);
  await next();
});

// ── Admin gate ──────────────────────────────────────────────────────
// Checked here rather than inside the router: the mount path is explicit, and a
// disabled panel fails closed for every /api/admin route at once.
app.use('/api/admin/*', async (c, next) => {
  if (!ADMIN_ENABLED) {
    return c.json({ error: 'Admin is disabled: ADMIN_PASSWORD is not configured' }, 503);
  }
  await next();
});

app.route('/api', chat);
app.route('/api', shop);
app.route('/api', admin);

// ── Static files ────────────────────────────────────────────────────
// Explicit allowlist. A catch-all `serveStatic({ root: '.' })` served .env,
// .git/config, src/ and the SQL files to anyone who asked.
app.get('/', (c) => servePage(c, PAGE_INDEX));
app.get('/index.html', (c) => servePage(c, PAGE_INDEX));
const adminPage = (c: any) => (ADMIN_ENABLED ? servePage(c, PAGE_ADMIN) : c.text('Not found', 404));
app.get('/admin', adminPage);
app.get('/admin/', adminPage);
app.get('/admin/index.html', adminPage);

// Uploads are content-addressed by timestamp and never edited in place.
app.use('/uploads/*', async (c, next) => {
  c.header('Cache-Control', 'public, max-age=3600');
  await next();
});
app.use('/uploads/*', serveStatic({ root: './' }));

app.notFound((c) => {
  if (c.req.path.startsWith('/api/')) return c.json({ error: 'Not found' }, 404);
  return c.text('Not found', 404);
});

app.onError((err, c) => {
  // Malformed JSON is a client error, not a server fault.
  if (err instanceof SyntaxError) return c.json({ error: 'Invalid JSON body' }, 400);
  console.error(`[ERROR] ${c.req.method} ${c.req.path}:`, err);
  return c.json({ error: 'Internal server error' }, 500);
});

await ensureSchema().catch((err) => console.error('[DB] schema check failed:', err));

const port = parseInt(process.env.PORT || process.env.APP_PORT || '7860');
console.log(`🚀 LORE-AI listening on http://localhost:${port}`);

export default {
  port,
  fetch: app.fetch,
};
