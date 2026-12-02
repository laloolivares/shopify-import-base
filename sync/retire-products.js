#!/usr/bin/env node
// Takes products out of circulation without deleting them: finds the store products of a provider that have a given
// status (default UNLISTED), adds their feed ids to data/exclusions.json (so the sync stops touching them and does not
// bring them back) and ARCHIVES them in Shopify (reversible). Writes a manifest so --restore can undo everything.
//
//   node sync/retire-products.js --env .env.prod --provider globalpromoitems                 # dry-run: lists what would happen
//   node sync/retire-products.js --env .env.prod --provider globalpromoitems --apply         # exclude + archive
//   node sync/retire-products.js --env .env.prod --restore data/retired/<manifest>.json --apply   # undo
//   options: --status UNLISTED|DRAFT|ACTIVE (default UNLISTED)
const fs = require('fs');
const path = require('path');
const { PROVIDERS, fetchStoreProducts } = require('./seed-from-shopify');
const exclusions = require('./exclusions');

const STATUSES = ['UNLISTED', 'DRAFT', 'ACTIVE'];

/**
 * Pure planning step.
 * @param store [{ id, handle, status, sku }]   @param feed [{ providerId, handle }]
 * @returns {{ items: {gid, handle, sku, status, providerId|null}[], notInFeed: number }}
 */
function planRetire(provider, status, store, feed) {
  const prefix = `${PROVIDERS[provider]}-`;
  const byHandle = new Map(feed.map((f) => [f.handle, f.providerId]));
  const items = store.filter((p) => p.sku && p.sku.startsWith(prefix) && p.status === status)
    .map((p) => ({ gid: p.id, handle: p.handle, sku: p.sku, status: p.status, providerId: byHandle.get(p.handle) || null }));
  return { items, notInFeed: items.filter((i) => !i.providerId).length };
}

function parseArgs(argv) {
  const o = { env: undefined, provider: null, status: 'UNLISTED', apply: false, restore: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--env') o.env = argv[++i];
    else if (a === '--provider') o.provider = argv[++i];
    else if (a === '--status') o.status = argv[++i];
    else if (a === '--apply') o.apply = true;
    else if (a === '--dry-run') o.apply = false;
    else if (a === '--restore') o.restore = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!o.restore && !PROVIDERS[o.provider]) throw new Error(`--provider must be one of: ${Object.keys(PROVIDERS).join(', ')}`);
  if (!STATUSES.includes(o.status)) throw new Error(`--status must be one of: ${STATUSES.join(', ')}`);
  return o;
}

async function setStatus(client, gid, status) {
  const { PRODUCT_UPDATE_STATUS } = require('./queries');
  const { data } = await client.request(PRODUCT_UPDATE_STATUS, { product: { id: gid, status } });
  if (data.productUpdate.userErrors.length) throw new Error(JSON.stringify(data.productUpdate.userErrors));
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  require('dotenv').config({ path: o.env ? path.resolve(o.env) : undefined });
  const { createShopifyClient } = require('./client');
  const client = createShopifyClient({ maxRetries: 3 });
  console.log(`Store: ${process.env.SHOPIFY_STORE_DOMAIN}   Mode: ${o.apply ? 'APPLY' : 'dry-run (nothing is changed)'}`);

  if (o.restore) {
    const m = JSON.parse(fs.readFileSync(o.restore, 'utf8'));
    console.log(`Restore ${m.items.length} ${m.provider} product(s) to status ${m.status}`);
    if (!o.apply) return console.log('Dry-run. Add --apply to restore.');
    let ok = 0, failed = 0;
    for (const it of m.items) { try { await setStatus(client, it.gid, m.status); ok++; } catch (e) { failed++; console.error(`failed ${it.handle}: ${e.message.slice(0, 200)}`); } }
    exclusions.remove(m.provider, m.items.map((i) => i.providerId).filter(Boolean));
    return console.log(`Restored ${ok}, failed ${failed}. Exclusions removed.`);
  }

  const store = await fetchStoreProducts(client);
  const feed = await require(`./providers/${o.provider}`).load({ refresh: false });
  const { items, notInFeed } = planRetire(o.provider, o.status, store, feed);
  console.log(`${items.length} ${o.provider} product(s) with status ${o.status} in the store (${items.length - notInFeed} are in today's feed and will be excluded from it; ${notInFeed} are not in the feed).`);
  for (const i of items.slice(0, 5)) console.log(`   e.g. ${i.handle}  (${i.sku})`);
  if (!items.length) return console.log('\nNothing to do.');
  if (!o.apply) return console.log('\nDry-run: nothing changed. Add --apply to exclude them from the sync and ARCHIVE them in Shopify (reversible with --restore).');

  fs.mkdirSync('data/retired', { recursive: true });
  const manifest = path.join('data', 'retired', `${o.provider}-${o.status}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(manifest, JSON.stringify({ provider: o.provider, status: o.status, createdAt: new Date().toISOString(), items }, null, 2));
  console.log(`Manifest: ${manifest}`);
  exclusions.add(o.provider, items.map((i) => i.providerId).filter(Boolean), `retired (${o.status}) ${new Date().toISOString().slice(0, 10)}`);
  let ok = 0, failed = 0;
  for (const it of items) {
    try { await setStatus(client, it.gid, 'ARCHIVED'); ok++; } catch (e) { failed++; console.error(`failed ${it.handle}: ${e.message.slice(0, 200)}`); }
  }
  console.log(`Archived ${ok}, failed ${failed}. Undo: node sync/retire-products.js --env ${o.env || '.env'} --restore ${manifest} --apply`);
}

if (require.main === module) main().catch((e) => { console.error(e.message.replace(/shp[a-z]+_[A-Za-z0-9]+/g, '[token]')); process.exit(1); });

module.exports = { planRetire, parseArgs };
