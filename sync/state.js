// State store in Postgres (Supabase). Tables: supabase/migrations/.
const { openDb } = require('./pg');

const SQL = {
  all: 'SELECT * FROM product_sync WHERE provider = ?',
  one: 'SELECT * FROM product_sync WHERE provider = ? AND provider_product_id = ?',
  upsert: `
    INSERT INTO product_sync (provider, provider_product_id, handle, shopify_product_gid, content_hash, images_hash, status, missing_count, last_synced_at, last_seen_at, last_error)
    VALUES (@provider, @provider_product_id, @handle, @shopify_product_gid, @content_hash, @images_hash, @status, 0, @now, @now, @last_error)
    ON CONFLICT(provider, provider_product_id) DO UPDATE SET
      handle = excluded.handle,
      shopify_product_gid = COALESCE(excluded.shopify_product_gid, product_sync.shopify_product_gid),
      content_hash = excluded.content_hash,
      images_hash = excluded.images_hash,
      status = excluded.status,
      missing_count = 0,
      last_synced_at = excluded.last_synced_at,
      last_seen_at = excluded.last_seen_at,
      last_error = excluded.last_error`,
  markFailed: `
    INSERT INTO product_sync (provider, provider_product_id, handle, status, last_seen_at, last_error)
    VALUES (@provider, @provider_product_id, @handle, 'failed', @now, @last_error)
    ON CONFLICT(provider, provider_product_id) DO UPDATE SET status = 'failed', last_seen_at = excluded.last_seen_at, last_error = excluded.last_error`,
  touchSeen: 'UPDATE product_sync SET last_seen_at = ?, missing_count = 0 WHERE provider = ? AND provider_product_id = ANY(?::text[])',
  setMissing: 'UPDATE product_sync SET missing_count = ? WHERE provider = ? AND provider_product_id = ?',
  setStatus: 'UPDATE product_sync SET status = ?, last_synced_at = ?, last_error = NULL WHERE provider = ? AND provider_product_id = ?',
  upsertVariants: `
    INSERT INTO variant_sync (provider, sku, product_gid, shopify_variant_gid, inventory_item_gid)
    SELECT ?, v.sku, ?, v.variant_gid, v.item_gid FROM unnest(?::text[], ?::text[], ?::text[]) AS v(sku, variant_gid, item_gid)
    ON CONFLICT(provider, sku) DO UPDATE SET product_gid = excluded.product_gid,
      shopify_variant_gid = excluded.shopify_variant_gid, inventory_item_gid = excluded.inventory_item_gid`,
  startRun: 'INSERT INTO sync_run (run_id, provider, mode, started_at) VALUES (?, ?, ?, ?) ON CONFLICT (run_id) DO NOTHING',
  finishRun: `UPDATE sync_run SET finished_at = @finished_at, created = @created, updated = @updated,
    unchanged = @unchanged, archived = @archived, deleted = @deleted, failed = @failed, note = @note WHERE run_id = @run_id`,
  event: 'INSERT INTO sync_event (run_id, provider_product_id, action, ok, error, cost, ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
  catMap: 'SELECT category_name, label, ignored FROM category_map WHERE provider = ?',
  seenZero: 'UPDATE category_seen SET product_count = 0 WHERE provider = ?',
  // merge mode (partial sources such as file uploads): never lower an existing count
  seenUpsert: (merge) => `
    INSERT INTO category_seen (provider, category_name, product_count, first_seen_at, last_seen_at)
    SELECT ?, v.category_name, v.product_count, ?::timestamptz, ?::timestamptz
    FROM unnest(?::text[], ?::int[]) AS v(category_name, product_count)
    ON CONFLICT(provider, category_name) DO UPDATE SET
      product_count = ${merge ? 'GREATEST(category_seen.product_count, excluded.product_count)' : 'excluded.product_count'},
      last_seen_at = excluded.last_seen_at`,
  getLast: 'SELECT input_json FROM product_last_input WHERE provider = ? AND provider_product_id = ?',
  saveLast: `
    INSERT INTO product_last_input (provider, provider_product_id, input_json, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(provider, provider_product_id) DO UPDATE SET input_json = excluded.input_json, updated_at = excluded.updated_at`,
};

const now = () => new Date().toISOString();

/** @param opts { url, schema } — defaults: DATABASE_URL, DB_SCHEMA or "sync" */
function openState(opts) {
  const db = openDb(opts);
  return {
    db,
    loadProvider: async (provider) => new Map((await db.all(SQL.all, [provider])).map((r) => [r.provider_product_id, r])),
    getProduct: (provider, providerId) => db.get(SQL.one, [provider, providerId]),
    recordSynced: (provider, providerId, { handle, gid, contentHash, imagesHash, status = 'synced' }, tx = db) =>
      tx.run(SQL.upsert, { provider, provider_product_id: providerId, handle, shopify_product_gid: gid || null,
        content_hash: contentHash, images_hash: imagesHash, status, now: now(), last_error: null }),
    recordFailed: (provider, providerId, handle, error) =>
      db.run(SQL.markFailed, { provider, provider_product_id: providerId, handle, now: now(), last_error: String(error).slice(0, 2000) }),
    // one statement for any number of products: the database is remote
    touchSeen: async (provider, providerIds) => {
      const ids = [].concat(providerIds);
      if (ids.length) await db.run(SQL.touchSeen, [now(), provider, ids]);
    },
    setMissing: (provider, providerId, count) => db.run(SQL.setMissing, [count, provider, providerId]),
    setStatus: (provider, providerId, status) => db.run(SQL.setStatus, [status, now(), provider, providerId]),
    recordVariants: async (provider, productGid, variants) => {
      const bySku = [...new Map(variants.map((v) => [v.sku, v])).values()]; // one row per key in a single upsert
      if (!bySku.length) return;
      await db.run(SQL.upsertVariants, [provider, productGid, bySku.map((v) => v.sku), bySku.map((v) => v.id),
        bySku.map((v) => (v.inventoryItem ? v.inventoryItem.id : null))]);
    },
    startRun: (runId, provider, mode) => db.run(SQL.startRun, [runId, provider, mode, now()]),
    finishRun: (runId, totals, note = null) => db.run(SQL.finishRun, { run_id: runId, finished_at: now(), note, ...totals }),
    event: (runId, providerId, action, ok, error = null, cost = null) =>
      db.run(SQL.event, [runId, providerId, action, ok ? 1 : 0, error ? String(error).slice(0, 2000) : null,
        cost == null ? null : Math.round(cost), now()]),
    loadCategoryMap: async (provider) => new Map((await db.all(SQL.catMap, [provider])).map((r) => [r.category_name, { label: r.label, ignored: !!r.ignored }])),
    // counts: Map(categoryName -> number of products).
    // Default: call only with a FULL feed (absent categories are zeroed).
    // { merge: true } for partial sources (file uploads): upsert only, keep the larger count.
    recordCategoriesSeen: (provider, counts, { merge = false } = {}) => db.tx(async (tx) => {
      if (!merge) await tx.run(SQL.seenZero, [provider]);
      if (!counts.size) return;
      const ts = now();
      await tx.run(SQL.seenUpsert(merge), [provider, ts, ts, [...counts.keys()], [...counts.values()]]);
    }),
    getLastInput: async (provider, providerId) => {
      const r = await db.get(SQL.getLast, [provider, providerId]);
      return r ? JSON.parse(r.input_json) : null;
    },
    saveLastInput: (provider, providerId, input) => db.run(SQL.saveLast, [provider, providerId, JSON.stringify(input), now()]),
    close: () => db.close(),
  };
}

module.exports = { openState };
