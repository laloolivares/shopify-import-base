// Admin API access tokens for Dev Dashboard apps.
//  - managed mode: SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET are set -> the token is requested with the client
//    credentials grant, cached on disk (so the sync scripts and the dashboard share it) and renewed before it expires
//    (these tokens last ~24 h).
//  - static mode: only SHOPIFY_STORE_TOKEN is set (legacy permanent token) -> used as is.
// The token is never logged or put in an error message.
const fs = require('fs');
const path = require('path');

// Credentials are only ever sent to a real <name>.myshopify.com host.
const DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const REFRESH_MARGIN_MS = 10 * 60 * 1000;   // renew when less than this is left
const DEFAULT_LIFETIME_S = 60 * 60;          // if Shopify does not say how long a token lives, assume 1 h

/** @returns {Promise<{ token: string, scopes: string[], expiresIn: number|null }>} */
async function exchangeToken(domain, clientId, clientSecret, fetchImpl = fetch) {
  if (!DOMAIN_RE.test(domain)) throw new Error(`SHOPIFY_STORE_DOMAIN must look like <store>.myshopify.com (got "${domain}").`);
  const res = await fetchImpl(`https://${domain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
    signal: AbortSignal.timeout(15000),
  });
  let body = null;
  try { body = await res.json(); } catch (_) { /* not JSON */ }
  if (!res.ok || !body || typeof body.access_token !== 'string') {
    // only Shopify's own error fields are shown; never the request (it holds the secret)
    const why = body && (body.error_description || body.error) ? `${body.error || ''} ${body.error_description || ''}`.trim() : `HTTP ${res.status}`;
    throw new Error(`Shopify did not return a token: ${why}`);
  }
  return {
    token: body.access_token,
    scopes: String(body.scope || '').split(',').map((s) => s.trim()).filter(Boolean),
    expiresIn: typeof body.expires_in === 'number' ? body.expires_in : null,
  };
}

const tokenMode = (env = process.env) => (env.SHOPIFY_CLIENT_ID && env.SHOPIFY_CLIENT_SECRET ? 'managed' : env.SHOPIFY_STORE_TOKEN ? 'static' : null);

function readCache(file, domain, clientId) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (c && c.domain === domain && c.clientId === clientId && typeof c.token === 'string' && typeof c.expiresAt === 'number') return c;
  } catch (_) { /* missing or unreadable: treated as no cache */ }
  return null;
}

function writeCache(file, entry) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
    fs.renameSync(tmp, file); // atomic: another process never reads a half-written file
  } catch (_) { /* cache is only an optimisation (e.g. read-only data dir): keep working from memory */ }
}

/**
 * @returns {{ mode: 'managed'|'static', get(): Promise<string>, invalidate(): void }}
 * opts: env, fetchImpl, now (ms clock), cacheFile, warn(msg)
 */
function createTokenProvider({ env = process.env, fetchImpl = fetch, now = Date.now, cacheFile, warn = (m) => console.error(m) } = {}) {
  const mode = tokenMode(env);
  if (!mode) throw new Error('Missing Shopify credentials: set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET (recommended) or SHOPIFY_STORE_TOKEN.');
  if (mode === 'static') return { mode, get: async () => env.SHOPIFY_STORE_TOKEN, invalidate() {} };

  const domain = env.SHOPIFY_STORE_DOMAIN;
  const clientId = env.SHOPIFY_CLIENT_ID;
  const file = cacheFile || env.SHOPIFY_TOKEN_CACHE || path.join('data', 'shopify-token.json');
  let current = null;   // { token, expiresAt }
  let inflight = null;
  let warned = false;

  const fresh = (c) => c && c.expiresAt - now() > REFRESH_MARGIN_MS;

  async function renew() {
    try {
      const { token, expiresIn } = await exchangeToken(domain, clientId, env.SHOPIFY_CLIENT_SECRET, fetchImpl);
      const entry = { domain, clientId, token, expiresAt: now() + (expiresIn || DEFAULT_LIFETIME_S) * 1000 };
      writeCache(file, entry);
      return entry;
    } catch (err) {
      if (env.SHOPIFY_STORE_TOKEN) { // legacy setups: keep working with the static token, but say so
        if (!warned) { warned = true; warn(`[shopify] could not renew the token (${err.message}); using SHOPIFY_STORE_TOKEN`); }
        return { token: env.SHOPIFY_STORE_TOKEN, expiresAt: now() + REFRESH_MARGIN_MS + 60 * 1000 };
      }
      throw err;
    }
  }

  async function get() {
    if (fresh(current)) return current.token;
    if (!inflight) {
      inflight = (async () => {
        const cached = readCache(file, domain, clientId);   // another process may have renewed it already
        current = fresh(cached) ? cached : await renew();
        return current.token;
      })().finally(() => { inflight = null; });
    }
    return inflight;
  }

  // The API said the token is invalid (revoked, app reinstalled...): drop it everywhere so the next get() renews.
  function invalidate() {
    current = null;
    try { fs.rmSync(file, { force: true }); } catch (_) { /* ignore */ }
  }

  return { mode, get, invalidate };
}

module.exports = { DOMAIN_RE, exchangeToken, createTokenProvider, tokenMode, REFRESH_MARGIN_MS };
