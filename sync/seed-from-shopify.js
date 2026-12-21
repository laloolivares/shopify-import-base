#!/usr/bin/env node
// One-off: teaches the sync state which products ALREADY in the Shopify store belong to which feed item, so the first
// real run updates them in place (also when the supplier renamed them, which changes the handle) instead of creating
// duplicates. Matching is by SKU: the first variant SKU of the feed item (e.g. zct-01005000251-00) is looked up in the store.
//
//   node sync/seed-from-shopify.js --env .env.prod                      # dry-run: report only, nothing is written
//   node sync/seed-from-shopify.js --env .env.prod --apply              # write product_sync rows into the database (DATABASE_URL)
//   options: --provider zecat|promoimport|stocksur|globalpromoitems|all (default all)
//            --images keep|resend   keep (default): images are assumed current, they are not re-uploaded on the first run
//                                   resend: the first run re-sends every product's images
//            --exclude-drafts       matched products that are DRAFT in the store are added to data/exclusions.json (with --apply),
//                                   so the sync never publishes them; they are not seeded
//            --include-missing      also track store products with our SKU prefix that are NOT in the feed today
//                                   (they then follow the grace-run archive rules; by default they are left alone)
// Reads Shopify (read-only). The only thing ever written is the sync state. Existing state rows are never changed.
const path = require('path');
const { hashes } = require('./engine');
const exclusions = require('./exclusions');

const PROVIDERS = { zecat: 'zct', promoimport: 'pi', stocksur: 'ssr', globalpromoitems: 'glbl' };

const Q_PRODUCTS = `query seedProducts($c: String) { products(first: 250, after: $c) {
  pageInfo { hasNextPage endCursor }
  nodes { id handle status variants(first: 1) { nodes { sku } } } } }`;

/**
 * Pure planning step.
 * @param provider  adapter name
 * @param feed      [{ providerId, handle, input }]
 * @param store     [{ id, handle, status, sku }]  (sku = first variant's SKU)
 * @param known     Map(providerId -> state row) rows that already exist in the state
 * @returns {{ seed: {providerId, gid, storeHandle, feedHandle, imagesHash, status}[], report: object }}
 */
function planSeed(provider, feed, store, known = new Map(), { includeMissing = false, excluded = new Set(), excludeDrafts = false } = {}) {
  const prefix = `${PROVIDERS[provider]}-`;
  const bySku = new Map();
  for (const p of store) if (p.sku) { if (!bySku.has(p.sku)) bySku.set(p.sku, []); bySku.get(p.sku).push(p); }

  const byHandle = new Map(store.map((p) => [p.handle, p]));
  const report = { feed: feed.length, matched: 0, alreadyTracked: 0, notInStore: 0, handleOnly: [], ambiguous: [], renamed: [], drafts: 0, draftItems: [], excludedDrafts: [], skippedExcluded: 0, archivedInStore: 0, storeNotInFeed: 0, includedNotInFeed: 0 };
  const seed = [];
  const feedSkus = new Set();
  for (const item of feed) {
    const sku = item.input.variants[0].sku;
    feedSkus.add(sku);
    if (known.has(item.providerId)) { report.alreadyTracked++; continue; }
    if (excluded.has(item.providerId)) { report.skippedExcluded++; continue; } // the sync ignores it, so it must not be tracked (tracked + excluded = archived)
    const hits = bySku.get(sku) || [];
    if (!hits.length) {
      // not found by SKU: the product may still exist under the same handle with an older SKU scheme (the sync matches
      // those by handle and replaces their variants), so this is not a plain "new product"
      const same = byHandle.get(item.handle);
      if (same) report.handleOnly.push({ providerId: item.providerId, handle: item.handle, storeSku: same.sku, status: same.status });
      else report.notInStore++;
      continue;
    }
    if (hits.length > 1) { report.ambiguous.push({ providerId: item.providerId, handles: hits.map((h) => h.handle) }); continue; }
    const p = hits[0];
    if (p.status === 'DRAFT') {
      report.draftItems.push({ providerId: item.providerId, handle: p.handle });
      if (excludeDrafts) { report.excludedDrafts.push(item.providerId); continue; }
    }
    report.matched++;
    if (p.handle !== item.handle) report.renamed.push({ providerId: item.providerId, from: p.handle, to: item.handle });
    if (p.status === 'DRAFT') report.drafts++;
    if (p.status === 'ARCHIVED') report.archivedInStore++;
    seed.push({ providerId: item.providerId, gid: p.id, storeHandle: p.handle, feedHandle: item.handle, imagesHash: hashes(item.input).imagesHash, status: p.status === 'ARCHIVED' ? 'archived' : 'synced', fromFeed: true });
  }
  const extras = store.filter((p) => p.sku && p.sku.startsWith(prefix) && !feedSkus.has(p.sku));
  report.storeNotInFeed = extras.length;
  if (includeMissing) {
    for (const p of extras) {
      // providerId is not recoverable from the SKU alone for every provider; take it from the SKU body
      const m = /^[a-z]+-(.+)-\d{2}$/.exec(p.sku);
      if (!m || known.has(m[1])) continue;
      report.includedNotInFeed++;
      seed.push({ providerId: m[1], gid: p.id, storeHandle: p.handle, feedHandle: p.handle, imagesHash: null, status: p.status === 'ARCHIVED' ? 'archived' : 'synced', fromFeed: false });
    }
  }
  return { seed, report };
}

const feedSku = (feed, id) => (feed.find((f) => f.providerId === id) || { input: { variants: [{ sku: '?' }] } }).input.variants[0].sku;

async function fetchStoreProducts(client) {
  const out = []; let cursor = null;
  do {
    const { data } = await client.request(Q_PRODUCTS, { c: cursor });
    for (const p of data.products.nodes) out.push({ id: p.id, handle: p.handle, status: p.status, sku: p.variants.nodes[0] ? p.variants.nodes[0].sku : null });
    cursor = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
  } while (cursor);
  return out;
}

function parseArgs(argv) {
  const o = { env: undefined, apply: false, provider: 'all', images: 'keep', includeMissing: false, excludeDrafts: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--env') o.env = argv[++i];
    else if (a === '--apply') o.apply = true;
    else if (a === '--dry-run') o.apply = false;
    else if (a === '--provider') o.provider = argv[++i];
    else if (a === '--images') o.images = argv[++i];
    else if (a === '--include-missing') o.includeMissing = true;
    else if (a === '--exclude-drafts') o.excludeDrafts = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (o.provider !== 'all' && !PROVIDERS[o.provider]) throw new Error(`--provider must be one of: ${Object.keys(PROVIDERS).join(', ')}, all`);
  if (!['keep', 'resend'].includes(o.images)) throw new Error('--images must be keep or resend');
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  require('dotenv').config({ path: o.env ? path.resolve(o.env) : undefined });
  const { createShopifyClient } = require('./client');
  const { openState } = require('./state');
  const client = createShopifyClient({ maxRetries: 2 });
  const state = openState();
  console.log(`Store: ${process.env.SHOPIFY_STORE_DOMAIN}   Database schema: ${state.db.schema}   Mode: ${o.apply ? 'APPLY (writes local state)' : 'dry-run (nothing is written)'}   Images: ${o.images}`);
  const store = await fetchStoreProducts(client);
  console.log(`Read ${store.length} products from the store.\n`);

  let written = 0, excluded = 0;
  for (const name of o.provider === 'all' ? Object.keys(PROVIDERS) : [o.provider]) {
    const feed = await require(`./providers/${name}`).load({ refresh: false });
    const known = await state.loadProvider(name);
    const { seed, report } = planSeed(name, feed, store, known, { includeMissing: o.includeMissing, excluded: exclusions.load(name), excludeDrafts: o.excludeDrafts });
    console.log(`== ${name}: feed ${report.feed}, matched to a store product ${report.matched}, new, not in store at all ${report.notInStore}, already tracked ${report.alreadyTracked}`);
    if (report.handleOnly.length) {
      const st = {}; for (const h of report.handleOnly) st[h.status] = (st[h.status] || 0) + 1;
      console.log(`   ! ${report.handleOnly.length} feed item(s) have no product with their SKU, but a product with the same HANDLE exists (older SKU scheme, status ${JSON.stringify(st)}). The sync updates them by handle and replaces their variants. Example: ${report.handleOnly[0].handle} (store SKU ${report.handleOnly[0].storeSku}, feed SKU ${feedSku(feed, report.handleOnly[0].providerId)}). They are NOT seeded.`);
    }
    console.log(`   handle will change for ${report.renamed.length} product(s)${report.renamed.length ? ' e.g. ' + report.renamed.slice(0, 2).map((r) => `${r.from} -> ${r.to}`).join(', ') : ''}`);
    if (report.skippedExcluded) console.log(`   ${report.skippedExcluded} feed item(s) are in the exclusions file and were not seeded.`);
    if (report.excludedDrafts.length) {
      console.log(`   ${report.excludedDrafts.length} DRAFT product(s) excluded from the sync (never published): ${report.draftItems.map((d) => d.handle).join(', ')}`);
      if (o.apply) { exclusions.add(name, report.excludedDrafts, `draft in the store, kept out of the sync ${new Date().toISOString().slice(0, 10)}`); excluded += report.excludedDrafts.length; }
    } else if (report.drafts) console.log(`   ! ${report.drafts} matched product(s) are DRAFT in the store; the sync would set them ACTIVE (use --exclude-drafts to keep them out).`);
    if (report.archivedInStore) console.log(`   ${report.archivedInStore} matched product(s) are ARCHIVED in the store; the sync would reactivate them.`);
    if (report.ambiguous.length) console.log(`   ! ${report.ambiguous.length} feed item(s) match several store products and were skipped: ${report.ambiguous.slice(0, 3).map((a) => `${a.providerId} (${a.handles.join(' | ')})`).join('; ')}`);
    console.log(`   store products with our SKU prefix that are not in today's feed: ${report.storeNotInFeed}${o.includeMissing ? ` (${report.includedNotInFeed} will be tracked)` : ' (left alone; use --include-missing to track them)'}`);
    if (o.apply) {
      await state.db.tx(async (tx) => {
        for (const s of seed) {
          // content hash stays empty on purpose: the first run updates every seeded product
          await state.recordSynced(name, s.providerId, { handle: s.storeHandle, gid: s.gid, contentHash: null,
            imagesHash: o.images === 'keep' ? s.imagesHash : null, status: s.status }, tx);
        }
      });
      written += seed.length;
    }
  }
  console.log(o.apply ? `\nWrote ${written} product_sync row(s)${excluded ? ` and added ${excluded} draft(s) to the exclusions file` : ''}.` : '\nDry-run: nothing was written. Re-run with --apply to seed the state.');
  await state.close();
}

if (require.main === module) main().catch((e) => { console.error(e.message.replace(/shp[a-z]+_[A-Za-z0-9]+/g, '[token]')); process.exit(1); });

module.exports = { planSeed, parseArgs, fetchStoreProducts, PROVIDERS };
