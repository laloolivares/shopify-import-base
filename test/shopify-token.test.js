const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createTokenProvider, tokenMode } = require('../sync/shopify-token');
const { createShopifyClient } = require('../sync/client');
const { tmpDir } = require('./helpers');

const ENV = { SHOPIFY_STORE_DOMAIN: 's.myshopify.com', SHOPIFY_API_VERSION: '2026-10', SHOPIFY_CLIENT_ID: 'id1', SHOPIFY_CLIENT_SECRET: 'sec1' };
const HOUR = 3600 * 1000;

/** Fake token endpoint: hands out tok1, tok2, ... each valid for `expires_in` seconds. */
function fakeEndpoint(expiresIn = 86399) {
  const f = async () => { f.calls++; return { ok: true, status: 200, json: async () => ({ access_token: `tok${f.calls}`, scope: 'write_products', expires_in: expiresIn }) }; };
  f.calls = 0;
  return f;
}
const provider = (over = {}) => {
  const clock = { t: 1_000_000 };
  const fetchImpl = over.fetchImpl || fakeEndpoint();
  const p = createTokenProvider({ env: ENV, fetchImpl, now: () => clock.t, cacheFile: path.join(tmpDir('tok-'), 'token.json'), warn: () => {}, ...over });
  return { p, clock, fetchImpl };
};

test('mode: managed needs client id+secret, static only a token, otherwise an error', () => {
  assert.strictEqual(tokenMode(ENV), 'managed');
  assert.strictEqual(tokenMode({ SHOPIFY_STORE_TOKEN: 'x' }), 'static');
  assert.strictEqual(tokenMode({}), null);
  assert.throws(() => createTokenProvider({ env: {} }), /Missing Shopify credentials/);
});

test('static mode returns the token untouched and never calls Shopify', async () => {
  const f = fakeEndpoint();
  const p = createTokenProvider({ env: { SHOPIFY_STORE_TOKEN: 'shpat_static' }, fetchImpl: f });
  assert.strictEqual(await p.get(), 'shpat_static');
  assert.strictEqual(f.calls, 0);
});

test('managed: one exchange is reused until it is about to expire, then renewed', async () => {
  const { p, clock, fetchImpl } = provider();
  assert.strictEqual(await p.get(), 'tok1');
  assert.strictEqual(await p.get(), 'tok1');
  assert.strictEqual(fetchImpl.calls, 1);
  clock.t += 23 * HOUR;                    // still > 10 min left (token lasts ~24 h)
  assert.strictEqual(await p.get(), 'tok1');
  clock.t += 55 * 60 * 1000;               // < 10 min left
  assert.strictEqual(await p.get(), 'tok2');
});

test('managed: concurrent callers share one exchange', async () => {
  const { p, fetchImpl } = provider();
  const tokens = await Promise.all([p.get(), p.get(), p.get()]);
  assert.deepStrictEqual(tokens, ['tok1', 'tok1', 'tok1']);
  assert.strictEqual(fetchImpl.calls, 1);
});

test('managed: a second process reuses the token cached on disk (no new exchange)', async () => {
  const cacheFile = path.join(tmpDir('tok-'), 'token.json');
  const f1 = fakeEndpoint(); const f2 = fakeEndpoint();
  const a = createTokenProvider({ env: ENV, fetchImpl: f1, cacheFile });
  const b = createTokenProvider({ env: ENV, fetchImpl: f2, cacheFile });
  assert.strictEqual(await a.get(), 'tok1');
  assert.strictEqual(await b.get(), 'tok1');
  assert.strictEqual(f2.calls, 0);
  assert.strictEqual(fs.statSync(cacheFile).mode & 0o777, 0o600, 'cache is private to the user');
});

test('cache from another store or app is ignored', async () => {
  const cacheFile = path.join(tmpDir('tok-'), 'token.json');
  await createTokenProvider({ env: ENV, fetchImpl: fakeEndpoint(), cacheFile }).get();
  const other = fakeEndpoint();
  await createTokenProvider({ env: { ...ENV, SHOPIFY_STORE_DOMAIN: 'other.myshopify.com' }, fetchImpl: other, cacheFile }).get();
  assert.strictEqual(other.calls, 1);
});

test('invalidate forces a new exchange', async () => {
  const { p, fetchImpl } = provider();
  await p.get(); p.invalidate();
  assert.strictEqual(await p.get(), 'tok2');
  assert.strictEqual(fetchImpl.calls, 2);
});

test('a failed renewal falls back to SHOPIFY_STORE_TOKEN with a warning, or throws without one', async () => {
  const bad = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_client' }) });
  const warnings = [];
  const withFallback = createTokenProvider({ env: { ...ENV, SHOPIFY_STORE_TOKEN: 'shpat_old' }, fetchImpl: bad, cacheFile: path.join(tmpDir('tok-'), 't.json'), warn: (m) => warnings.push(m) });
  assert.strictEqual(await withFallback.get(), 'shpat_old');
  await withFallback.get();
  assert.strictEqual(warnings.length, 1);
  assert.ok(!warnings[0].includes('sec1') && !warnings[0].includes('shpat_old'), 'no secrets in warnings');
  const noFallback = createTokenProvider({ env: ENV, fetchImpl: bad, cacheFile: path.join(tmpDir('tok-'), 't.json') });
  await assert.rejects(noFallback.get(), /invalid_client/);
});

test('an unwritable cache location does not break anything', async () => {
  const f = fakeEndpoint();
  const p = createTokenProvider({ env: ENV, fetchImpl: f, cacheFile: '/dev/null/nope/token.json' });
  assert.strictEqual(await p.get(), 'tok1');
});

test('client: a 401 renews the token once and retries; a fresh token reaches the Shopify client', async () => {
  const seen = [];
  const createAdmin = ({ accessToken }) => ({ async request() {
    seen.push(accessToken);
    return accessToken === 'tok1' ? { errors: { networkStatusCode: 401, message: 'Unauthorized' } } : { data: { ok: true }, extensions: {} };
  } });
  Object.assign(process.env, { SHOPIFY_STORE_DOMAIN: ENV.SHOPIFY_STORE_DOMAIN, SHOPIFY_API_VERSION: ENV.SHOPIFY_API_VERSION });
  const { p } = provider();
  const client = createShopifyClient({ tokens: p, createAdmin, maxRetries: 0 });
  const r = await client.request('query { x }');
  assert.deepStrictEqual(r.data, { ok: true });
  assert.deepStrictEqual(seen, ['tok1', 'tok2']);
});

test('client: a persistent 401 is reported (no endless loop) and static tokens are never "renewed"', async () => {
  const createAdmin = () => ({ async request() { return { errors: { networkStatusCode: 401, message: 'Unauthorized' } }; } });
  const { p } = provider();
  await assert.rejects(createShopifyClient({ tokens: p, createAdmin, maxRetries: 0 }).request('query { x }'), /Unauthorized/);
  let calls = 0;
  const counting = () => ({ async request() { calls++; return { errors: { networkStatusCode: 401, message: 'Unauthorized' } }; } });
  const staticTokens = createTokenProvider({ env: { SHOPIFY_STORE_TOKEN: 'x' } });
  await assert.rejects(createShopifyClient({ tokens: staticTokens, createAdmin: counting, maxRetries: 0 }).request('query { x }'), /Unauthorized/);
  assert.strictEqual(calls, 1);
});
