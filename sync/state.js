// SQLite state store. New DB file: data/databases/sync.sqlite3 (shared.sqlite3 is left untouched).
const Database = require('better-sqlite3');
const path = require('path');
const { ensureDir } = require('./utils');

function openState(file = path.join('data', 'databases', 'sync.sqlite3')) {
  ensureDir(path.dirname(file));
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_sync (
      provider TEXT NOT NULL,
      provider_product_id TEXT NOT NULL,
      handle TEXT NOT NULL,
      shopify_product_gid TEXT,
      content_hash TEXT,
      images_hash TEXT,
      status TEXT NOT NULL DEFAULT 'pending',   -- pending | synced | failed | archived | deleted
      missing_count INTEGER NOT NULL DEFAULT 0,
      last_synced_at TEXT,
      last_seen_at TEXT,
      last_error TEXT,
      PRIMARY KEY (provider, provider_product_id)
    );
    CREATE TABLE IF NOT EXISTS variant_sync (
      provider TEXT NOT NULL,
      sku TEXT NOT NULL,
      product_gid TEXT,
      shopify_variant_gid TEXT,
      inventory_item_gid TEXT,
      PRIMARY KEY (provider, sku)
    );
    CREATE TABLE IF NOT EXISTS sync_run (
      run_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      mode TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      created INTEGER DEFAULT 0, updated INTEGER DEFAULT 0, unchanged INTEGER DEFAULT 0,
      archived INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, failed INTEGER DEFAULT 0,
      note TEXT
    );
    CREATE TABLE IF NOT EXISTS sync_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      provider_product_id TEXT,
      action TEXT NOT NULL,
      ok INTEGER NOT NULL,
      error TEXT,
      cost INTEGER,
      ts TEXT NOT NULL
    );
    -- Global provider-category -> Shopify tag mapping, edited from the dashboard.
    -- ignored = 1: category is deliberately not turned into a tag.
    CREATE TABLE IF NOT EXISTS category_map (
      provider TEXT NOT NULL,
      category_name TEXT NOT NULL,
      label TEXT,
      ignored INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, category_name)
    );
    -- Every raw category seen in a full feed, with how many products carry it.
    CREATE TABLE IF NOT EXISTS category_seen (
      provider TEXT NOT NULL,
      category_name TEXT NOT NULL,
      product_count INTEGER NOT NULL DEFAULT 0,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY (provider, category_name)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_event_run ON sync_event (run_id, ok);
    CREATE INDEX IF NOT EXISTS idx_sync_run_provider ON sync_run (provider, started_at);
  `);

  const q = {
    all: db.prepare('SELECT * FROM product_sync WHERE provider = ?'),
    upsert: db.prepare(`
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
        last_error = excluded.last_error`),
    markFailed: db.prepare(`
      INSERT INTO product_sync (provider, provider_product_id, handle, status, last_seen_at, last_error)
      VALUES (@provider, @provider_product_id, @handle, 'failed', @now, @last_error)
      ON CONFLICT(provider, provider_product_id) DO UPDATE SET status = 'failed', last_seen_at = @now, last_error = @last_error`),
    touchSeen: db.prepare('UPDATE product_sync SET last_seen_at = ?, missing_count = 0 WHERE provider = ? AND provider_product_id = ?'),
    setMissing: db.prepare('UPDATE product_sync SET missing_count = ? WHERE provider = ? AND provider_product_id = ?'),
    setStatus: db.prepare('UPDATE product_sync SET status = ?, last_synced_at = ?, last_error = NULL WHERE provider = ? AND provider_product_id = ?'),
    upsertVariant: db.prepare(`
      INSERT INTO variant_sync (provider, sku, product_gid, shopify_variant_gid, inventory_item_gid)
      VALUES (@provider, @sku, @product_gid, @shopify_variant_gid, @inventory_item_gid)
      ON CONFLICT(provider, sku) DO UPDATE SET product_gid = excluded.product_gid,
        shopify_variant_gid = excluded.shopify_variant_gid, inventory_item_gid = excluded.inventory_item_gid`),
    startRun: db.prepare('INSERT INTO sync_run (run_id, provider, mode, started_at) VALUES (?, ?, ?, ?)'),
    finishRun: db.prepare(`UPDATE sync_run SET finished_at = @finished_at, created = @created, updated = @updated,
      unchanged = @unchanged, archived = @archived, deleted = @deleted, failed = @failed, note = @note WHERE run_id = @run_id`),
    event: db.prepare('INSERT INTO sync_event (run_id, provider_product_id, action, ok, error, cost, ts) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    catMap: db.prepare('SELECT category_name, label, ignored FROM category_map WHERE provider = ?'),
    seenZero: db.prepare('UPDATE category_seen SET product_count = 0 WHERE provider = ?'),
    seenUpsert: db.prepare(`
      INSERT INTO category_seen (provider, category_name, product_count, first_seen_at, last_seen_at)
      VALUES (@provider, @category_name, @product_count, @now, @now)
      ON CONFLICT(provider, category_name) DO UPDATE SET product_count = excluded.product_count, last_seen_at = excluded.last_seen_at`),
  };

  const now = () => new Date().toISOString();

  return {
    db,
    loadProvider: (provider) => new Map(q.all.all(provider).map((r) => [r.provider_product_id, r])),
    recordSynced: (provider, providerId, { handle, gid, contentHash, imagesHash, status = 'synced' }) =>
      q.upsert.run({ provider, provider_product_id: providerId, handle, shopify_product_gid: gid || null,
        content_hash: contentHash, images_hash: imagesHash, status, now: now(), last_error: null }),
    recordFailed: (provider, providerId, handle, error) =>
      q.markFailed.run({ provider, provider_product_id: providerId, handle, now: now(), last_error: String(error).slice(0, 2000) }),
    touchSeen: (provider, providerId) => q.touchSeen.run(now(), provider, providerId),
    setMissing: (provider, providerId, count) => q.setMissing.run(count, provider, providerId),
    setStatus: (provider, providerId, status) => q.setStatus.run(status, now(), provider, providerId),
    recordVariants: (provider, productGid, variants) => db.transaction(() => {
      for (const v of variants) {
        q.upsertVariant.run({ provider, sku: v.sku, product_gid: productGid,
          shopify_variant_gid: v.id, inventory_item_gid: v.inventoryItem ? v.inventoryItem.id : null });
      }
    })(),
    startRun: (runId, provider, mode) => q.startRun.run(runId, provider, mode, now()),
    finishRun: (runId, totals, note = null) => q.finishRun.run({ run_id: runId, finished_at: now(), note, ...totals }),
    event: (runId, providerId, action, ok, error = null, cost = null) =>
      q.event.run(runId, providerId, action, ok ? 1 : 0, error ? String(error).slice(0, 2000) : null, cost, now()),
    loadCategoryMap: (provider) => new Map(q.catMap.all(provider).map((r) => [r.category_name, { label: r.label, ignored: !!r.ignored }])),
    // counts: Map(categoryName -> number of products). Call only with a FULL feed.
    recordCategoriesSeen: (provider, counts) => db.transaction(() => {
      q.seenZero.run(provider);
      const ts = now();
      for (const [category_name, product_count] of counts) q.seenUpsert.run({ provider, category_name, product_count, now: ts });
    })(),
    close: () => db.close(),
  };
}

module.exports = { openState };
