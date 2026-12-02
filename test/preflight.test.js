const { test } = require('node:test');
const assert = require('node:assert');
const { runPreflight, parseArgs } = require('../sync/preflight');

const ENV = { SHOPIFY_CLIENT_ID: 'id', SHOPIFY_CLIENT_SECRET: 's', SHOPIFY_STORE_DOMAIN: 'dev.myshopify.com', SHOPIFY_LOCATION_ID: '123', SHOPIFY_API_VERSION: '2026-01' };

/** A fake Shopify that answers each preflight query; `over` replaces individual answers or makes them throw. */
function fake(over = {}) {
  const answers = {
    preflightShop: { shop: { name: 'Dev', myshopifyDomain: 'dev.myshopify.com', currencyCode: 'CLP', plan: { displayName: 'Development', partnerDevelopment: true } } },
    preflightVersions: { publicApiVersions: [{ handle: '2025-04', supported: false }, { handle: '2026-01', supported: true }, { handle: '2026-10', supported: true }, { handle: 'unstable', supported: false }] },
    preflightScopes: { currentAppInstallation: { accessScopes: [{ handle: 'write_products' }, { handle: 'write_inventory' }, { handle: 'write_files' }] } },
    preflightLocation: { location: { id: 'gid://shopify/Location/123', name: 'Bodega', isActive: true } },
    preflightMetafield: { metafieldDefinitions: { nodes: [{ key: 'product_category', name: 'x', type: { name: 'list.single_line_text_field' } }] } },
    ...over,
  };
  return { async request(query) {
    const name = /query (\w+)/.exec(query)[1];
    if (answers[name] instanceof Error) throw answers[name];
    return { data: answers[name] };
  } };
}
const granted = async () => ({ token: 't', scopes: [], expiresIn: 86399 });
const refused = async () => { throw new Error('Shopify did not return a token: shop_not_permitted Client credentials cannot be performed on this shop.'); };
const run = (c, e, o = {}) => runPreflight(c, e, { exchange: granted, ...o }); // never touches the network
const byName = (results) => Object.fromEntries(results.map((r) => [r.name, r]));

test('a correctly prepared development store passes every check', async () => {
  const r = await run(fake(), ENV);
  assert.deepStrictEqual(r.map((x) => x.status), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
  assert.ok(r.every((x) => !('extra' in x)), 'internal fields are not leaked');
});

test('missing scopes, location and metafield definition are each reported (and independently)', async () => {
  const r = byName(await run(fake({
    preflightScopes: { currentAppInstallation: { accessScopes: [{ handle: 'write_products' }] } },
    preflightLocation: { location: null },
    preflightMetafield: { metafieldDefinitions: { nodes: [] } },
  }), ENV));
  assert.strictEqual(r.Scopes.status, 'fail');
  assert.match(r.Scopes.detail, /missing write_inventory/);
  assert.strictEqual(r.Location.status, 'fail');
  assert.match(r.Location.detail, /no location with id 123/);
  assert.strictEqual(r['Metafield definition'].status, 'fail');
  assert.strictEqual(r.Store.status, 'ok');
});

test('a failing query becomes a failed line, never a crash, and never shows a token', async () => {
  const r = byName(await run(fake({ preflightLocation: new Error('Access denied for location field. token shpat_SECRET123') }), ENV));
  assert.strictEqual(r.Location.status, 'fail');
  assert.ok(!r.Location.detail.includes('SECRET123'));
});

test('a store that is not a development store is flagged (warn by default, fail with --require-dev)', async () => {
  const live = { preflightShop: { shop: { name: 'Real', myshopifyDomain: 'dev.myshopify.com', currencyCode: 'CLP', plan: { displayName: 'Basic', partnerDevelopment: false } } } };
  assert.strictEqual(byName(await run(fake(live), ENV))['Store type'].status, 'warn');
  assert.strictEqual(byName(await run(fake(live), ENV, { requireDev: true }))['Store type'].status, 'fail');
});

test('connected to a different store than SHOPIFY_STORE_DOMAIN is a failure', async () => {
  const r = byName(await run(fake(), { ...ENV, SHOPIFY_STORE_DOMAIN: 'other.myshopify.com' }));
  assert.strictEqual(r.Store.status, 'fail');
  assert.match(r.Store.detail, /dev\.myshopify\.com.*other\.myshopify\.com/);
});

test('non-CLP currency and a wrong location format are called out', async () => {
  const usd = fake({ preflightShop: { shop: { name: 'D', myshopifyDomain: 'dev.myshopify.com', currencyCode: 'USD', plan: { displayName: 'Dev', partnerDevelopment: true } } } });
  assert.strictEqual(byName(await run(usd, ENV)).Currency.status, 'warn');
  const gid = byName(await run(fake(), { ...ENV, SHOPIFY_LOCATION_ID: 'gid://shopify/Location/123' }));
  assert.match(gid.Location.detail, /plain number/);
});

test('an unsupported API version fails and names the supported ones', async () => {
  const r = byName(await run(fake(), { ...ENV, SHOPIFY_API_VERSION: '2025-04' }));
  assert.strictEqual(r['API version'].status, 'fail');
  assert.match(r['API version'].detail, /2026-01, 2026-10/);
  assert.strictEqual(byName(await run(fake(), { ...ENV, SHOPIFY_API_VERSION: 'nope' }))['API version'].status, 'fail');
  assert.strictEqual(byName(await run(fake(), ENV))['API version'].status, 'ok');
});

test('write_files is optional: without it only a warning is shown (URL images need write_products only)', async () => {
  const noFiles = fake({ preflightScopes: { currentAppInstallation: { accessScopes: [{ handle: 'write_products' }, { handle: 'write_inventory' }] } } });
  const r = byName(await run(noFiles, ENV));
  assert.strictEqual(r.Scopes.status, 'warn');
  assert.match(r.Scopes.detail, /file import/);
});

test('a static token is flagged as not renewable', async () => {
  const { SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET, ...rest } = ENV;
  const r = byName(await run(fake(), { ...rest, SHOPIFY_STORE_TOKEN: 'shpat_x' }));
  assert.strictEqual(r.Token.status, 'warn');
  assert.strictEqual(byName(await run(fake(), rest)).Token.status, 'fail');
});

test('credentials that Shopify refuses to renew are not reported as "renewed automatically"', async () => {
  const withStatic = byName(await run(fake(), { ...ENV, SHOPIFY_STORE_TOKEN: 'shpat_x' }, { exchange: refused }));
  assert.strictEqual(withStatic.Token.status, 'warn');
  assert.match(withStatic.Token.detail, /shop_not_permitted/);
  assert.ok(!withStatic.Token.detail.includes('shpat_x'));
  assert.strictEqual(byName(await run(fake(), ENV, { exchange: refused })).Token.status, 'fail');
  assert.strictEqual(byName(await run(fake(), ENV)).Token.status, 'ok');
});

test('parseArgs', () => {
  assert.deepStrictEqual(parseArgs(['--env', '.env.dev', '--require-dev']), { env: '.env.dev', requireDev: true });
  assert.throws(() => parseArgs(['--nope']), /Unknown argument/);
});
