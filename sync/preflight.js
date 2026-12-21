#!/usr/bin/env node
// Read-only check that the Shopify store in your env file is ready for the importers.
//   node sync/preflight.js                     # uses .env
//   node sync/preflight.js --env .env.dev
//   node sync/preflight.js --require-dev       # fail (not just warn) if the store is not a development store
// Never prints the token. Makes only read queries; nothing is created or changed.
const path = require('path');
const { tokenMode, exchangeToken } = require('./shopify-token');

const REQUIRED_SCOPES = ['write_products', 'write_inventory'];
// write_files is only needed to upload image *files* (the ZIP of the dashboard's file import). Provider syncs send image URLs
// inside productSet, which works with write_products alone (the legacy importers did exactly that).
const OPTIONAL_SCOPES = { write_files: 'the dashboard file import can not upload a ZIP of images (image URLs still work)' };
const IMPL = { read_products: 'write_products', read_inventory: 'write_inventory', read_files: 'write_files' }; // write implies read

const Q_SHOP = `query preflightShop { shop { name myshopifyDomain currencyCode plan { displayName partnerDevelopment } } }`;
const Q_VERSIONS = `query preflightVersions { publicApiVersions { handle supported } }`;
const Q_SCOPES = `query preflightScopes { currentAppInstallation { accessScopes { handle } } }`;
const Q_LOCATION = `query preflightLocation($id: ID!) { location(id: $id) { id name isActive } }`;
const Q_METAFIELD = `query preflightMetafield { metafieldDefinitions(first: 50, ownerType: PRODUCT, namespace: "custom") { nodes { key name type { name } } } }`;

const ok = (name, detail) => ({ name, status: 'ok', detail });
const warn = (name, detail) => ({ name, status: 'warn', detail });
const fail = (name, detail) => ({ name, status: 'fail', detail });

/** Runs one check; a thrown error (GraphQL error, network, permission) becomes a failed line, never a crash. */
async function check(name, fn) {
  try { return await fn(); } catch (e) { return fail(name, e.message.replace(/shp[a-z]+_[A-Za-z0-9]+/g, '[token]')); }
}

/**
 * @param client  { request(query, variables) -> { data } }  (sync/client.js)
 * @param env     { SHOPIFY_STORE_DOMAIN, SHOPIFY_LOCATION_ID, SHOPIFY_API_VERSION }
 * @returns {Promise<Array<{name, status:'ok'|'warn'|'fail', detail}>>}
 */
async function runPreflight(client, env, { requireDev = false, exchange = exchangeToken } = {}) {
  const results = [];

  results.push(await check('Store', async () => {
    const { data } = await client.request(Q_SHOP);
    const s = data.shop;
    const lines = [];
    const sameStore = s.myshopifyDomain === env.SHOPIFY_STORE_DOMAIN;
    lines.push(sameStore ? ok('Store', `${s.name} (${s.myshopifyDomain})`)
      : fail('Store', `connected to ${s.myshopifyDomain}, but SHOPIFY_STORE_DOMAIN is ${env.SHOPIFY_STORE_DOMAIN}`));
    return lines[0].status === 'ok' ? { ...lines[0], extra: s } : lines[0];
  }));
  const shop = results[0].extra;
  if (shop) {
    results.push(shop.currencyCode === 'CLP' ? ok('Currency', 'CLP')
      : warn('Currency', `${shop.currencyCode}. The importers send whole-peso prices; production uses CLP, so results may differ.`));
    const dev = shop.plan && shop.plan.partnerDevelopment;
    if (dev === true) results.push(ok('Store type', `development store (${shop.plan.displayName})`));
    else if (dev === false) results.push((requireDev ? fail : warn)('Store type', `NOT a development store (${shop.plan.displayName}). Writes here are real.`));
    else results.push(warn('Store type', 'could not tell whether this is a development store.'));
  }

  const mode = tokenMode(env);
  const staticWarn = (why) => warn('Token', `${why} Using the static SHOPIFY_STORE_TOKEN, which is not renewed: if it is a Dev Dashboard token it expires after ~24 h; a custom-app token (shpat_) does not expire.`);
  if (mode === 'managed') {
    // really try the renewal: having the credentials set does not mean Shopify allows the grant for this store
    results.push(await check('Token', async () => {
      try {
        await exchange(env.SHOPIFY_STORE_DOMAIN, env.SHOPIFY_CLIENT_ID, env.SHOPIFY_CLIENT_SECRET);
        return ok('Token', 'renewed automatically from SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET');
      } catch (e) {
        const why = `Automatic renewal was refused (${e.message.replace(/^Shopify did not return a token: /, '')}).`;
        return env.SHOPIFY_STORE_TOKEN ? staticWarn(why) : fail('Token', `${why} Set SHOPIFY_STORE_TOKEN or fix the client credentials.`);
      }
    }));
  } else if (mode === 'static') {
    results.push(warn('Token', 'static SHOPIFY_STORE_TOKEN: it will not be renewed. Dev Dashboard tokens expire after ~24 h; set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET for automatic renewal.'));
  } else {
    results.push(fail('Token', 'no credentials: set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET.'));
  }

  results.push(await check('API version', async () => {
    const v = env.SHOPIFY_API_VERSION;
    if (!v) return fail('API version', 'SHOPIFY_API_VERSION is not set.');
    const { data } = await client.request(Q_VERSIONS);
    const list = data.publicApiVersions;
    const supported = list.filter((x) => x.supported && /^\d{4}-\d{2}$/.test(x.handle)).map((x) => x.handle).sort();
    const latest = supported[supported.length - 1];
    const found = list.find((x) => x.handle === v);
    if (!found || !found.supported) return fail('API version', `${v} is not supported by Shopify any more (Shopify silently uses an older one). Supported: ${supported.join(', ')}. Set SHOPIFY_API_VERSION to e.g. ${latest}.`);
    return ok('API version', `${v} (supported; newest stable is ${latest})`);
  }));

  results.push(await check('Scopes', async () => {
    const { data } = await client.request(Q_SCOPES);
    const have = new Set(data.currentAppInstallation.accessScopes.map((s) => s.handle));
    for (const [read, write] of Object.entries(IMPL)) if (have.has(write)) have.add(read);
    const missing = REQUIRED_SCOPES.filter((s) => !have.has(s));
    if (missing.length) return fail('Scopes', `missing ${missing.join(', ')}. Add them to the app, release a new version and reinstall.`);
    const lacking = Object.keys(OPTIONAL_SCOPES).filter((k) => !have.has(k));
    const list = [...have].filter((h) => !h.startsWith('read_')).sort().join(', ');
    return lacking.length ? warn('Scopes', `${list}. Without ${lacking.join(', ')}: ${lacking.map((k) => OPTIONAL_SCOPES[k]).join('; ')}.`) : ok('Scopes', list);
  }));

  results.push(await check('Location', async () => {
    if (!env.SHOPIFY_LOCATION_ID) return fail('Location', 'SHOPIFY_LOCATION_ID is not set.');
    if (!/^\d+$/.test(env.SHOPIFY_LOCATION_ID)) return fail('Location', 'SHOPIFY_LOCATION_ID must be the plain number (no "gid://…").');
    const { data } = await client.request(Q_LOCATION, { id: `gid://shopify/Location/${env.SHOPIFY_LOCATION_ID}` });
    if (!data.location) return fail('Location', `no location with id ${env.SHOPIFY_LOCATION_ID} in this store. Check Settings → Locations.`);
    return data.location.isActive ? ok('Location', `${data.location.name} (${env.SHOPIFY_LOCATION_ID})`)
      : fail('Location', `"${data.location.name}" is deactivated; stock cannot be set on it.`);
  }));

  results.push(await check('Metafield definition', async () => {
    const { data } = await client.request(Q_METAFIELD);
    const def = data.metafieldDefinitions.nodes.find((n) => n.key === 'product_category');
    if (!def) return fail('Metafield definition', 'custom.product_category does not exist. Create it in Settings → Custom data → Products (type: list of single line text).');
    return def.type.name === 'list.single_line_text_field' ? ok('Metafield definition', 'custom.product_category (list of single line text)')
      : warn('Metafield definition', `custom.product_category exists but its type is ${def.type.name}; expected list.single_line_text_field.`);
  }));

  return results.map(({ extra, ...r }) => r);
}

/** Database schema and login service (the sync needs the first, the dashboard both). */
async function checkSupabase(env) {
  const results = [];
  let db;
  try {
    db = require('./pg').openDb({ url: env.DATABASE_URL, schema: env.DB_SCHEMA || 'sync' });
    const { n } = await db.get('SELECT COUNT(*) AS n FROM product_sync');
    results.push({ status: 'ok', name: 'Database', detail: `reachable, ${n} tracked product(s)` });
  } catch (e) {
    results.push({ status: 'fail', name: 'Database', detail: e.message });
  } finally {
    if (db) await db.close();
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    return [...results, { status: 'fail', name: 'Login service', detail: 'SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY is not set.' }];
  }
  try {
    const res = await fetch(`${env.SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const settings = await res.json();
    results.push(settings.disable_signup ? { status: 'ok', name: 'Login service', detail: 'reachable, public sign-up is off' }
      : { status: 'fail', name: 'Login service', detail: 'public sign-up is ON: anyone could create a dashboard account. Turn it off (deploy/supabase.md).' });
  } catch (e) {
    results.push({ status: 'fail', name: 'Login service', detail: `not reachable: ${e.message}` });
  }
  return results;
}

function parseArgs(argv) {
  const o = { env: undefined, requireDev: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--env') o.env = argv[++i];
    else if (argv[i] === '--require-dev') o.requireDev = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  require('dotenv').config({ path: o.env ? path.resolve(o.env) : undefined });
  const { createShopifyClient } = require('./client');
  const client = createShopifyClient({ maxRetries: 1 }); // throws a clear message if env vars are missing
  const results = [...await runPreflight(client, process.env, { requireDev: o.requireDev }), ...await checkSupabase(process.env)];
  const icon = { ok: '✓', warn: '!', fail: '✗' };
  console.log(`Preflight for ${process.env.SHOPIFY_STORE_DOMAIN} (${o.env || '.env'})\n`);
  for (const r of results) console.log(`  ${icon[r.status]} ${r.name}: ${r.detail}`);
  const bad = results.filter((r) => r.status === 'fail').length;
  const warns = results.filter((r) => r.status === 'warn').length;
  console.log(`\n${bad ? `${bad} problem(s) to fix before importing.` : 'Ready to import.'}${warns ? ` (${warns} warning(s))` : ''}`);
  process.exit(bad ? 1 : 0);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { runPreflight, checkSupabase, parseArgs, REQUIRED_SCOPES, OPTIONAL_SCOPES };
