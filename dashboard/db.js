// Read-only access to the sync state DB. The dashboard never writes.
const Database = require('better-sqlite3');
const path = require('path');

const DB_FILE = process.env.SYNC_DB || path.join(__dirname, '..', 'data', 'databases', 'sync.sqlite3');

let db;
let q;
function open() {
  if (db) return;
  db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
  q = {
    providers: db.prepare('SELECT DISTINCT provider FROM sync_run ORDER BY provider'),
    lastRun: db.prepare('SELECT * FROM sync_run WHERE provider = ? ORDER BY started_at DESC LIMIT 1'),
    lastApplied: db.prepare("SELECT * FROM sync_run WHERE provider = ? AND mode = 'apply' ORDER BY started_at DESC LIMIT 1"),
    trend: db.prepare("SELECT * FROM (SELECT * FROM sync_run WHERE mode = 'apply' ORDER BY started_at DESC LIMIT 30) ORDER BY started_at"),
    run: db.prepare('SELECT * FROM sync_run WHERE run_id = ?'),
    statusCounts: db.prepare('SELECT provider, status, COUNT(*) AS n FROM product_sync GROUP BY provider, status'),
  };
}

const PAGE_SIZE = 50;
const toPage = (p) => Math.max(1, parseInt(p, 10) || 1);

function overview() {
  open();
  return q.providers.all().map(({ provider }) => ({
    provider,
    last: q.lastRun.get(provider) || null,
    lastApplied: q.lastApplied.get(provider) || null,
  }));
}

function trend() {
  open();
  return q.trend.all();
}

function runs({ provider, mode, page }) {
  open();
  const where = [];
  const args = [];
  if (provider) { where.push('provider = ?'); args.push(provider); }
  if (mode) { where.push('mode = ?'); args.push(mode); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const p = toPage(page);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM sync_run ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT * FROM sync_run ${w} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
    .all(...args, PAGE_SIZE, (p - 1) * PAGE_SIZE);
  return { rows, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

function run(runId) {
  open();
  return q.run.get(runId) || null;
}

function events(runId, { failedOnly, action, page }) {
  open();
  const where = ['run_id = ?'];
  const args = [runId];
  if (failedOnly) where.push('ok = 0');
  if (action) { where.push('action = ?'); args.push(action); }
  const w = `WHERE ${where.join(' AND ')}`;
  const p = toPage(page);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM sync_event ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT * FROM sync_event ${w} ORDER BY id LIMIT ? OFFSET ?`)
    .all(...args, PAGE_SIZE, (p - 1) * PAGE_SIZE);
  const actions = db.prepare('SELECT DISTINCT action FROM sync_event WHERE run_id = ? ORDER BY action').all(runId).map((r) => r.action);
  return { rows, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), actions };
}

function products({ provider, status, search, page }) {
  open();
  const where = [];
  const args = [];
  if (provider) { where.push('provider = ?'); args.push(provider); }
  if (status) { where.push('status = ?'); args.push(status); }
  if (search) {
    where.push("(handle LIKE ? ESCAPE '\\' OR provider_product_id LIKE ? ESCAPE '\\')");
    const like = `%${String(search).replace(/[\\%_]/g, '\\$&')}%`;
    args.push(like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const p = toPage(page);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM product_sync ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT provider, provider_product_id, handle, shopify_product_gid, status, missing_count,
      last_synced_at, last_seen_at, last_error FROM product_sync ${w}
      ORDER BY (status = 'failed') DESC, last_seen_at DESC LIMIT ? OFFSET ?`)
    .all(...args, PAGE_SIZE, (p - 1) * PAGE_SIZE);
  return { rows, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

function statusCounts() {
  open();
  return q.statusCounts.all();
}

// Provider categories joined with their mapping. show: unmapped | mapped | ignored | all
const CATEGORY_BASE = `
  FROM (SELECT provider, category_name FROM category_seen UNION SELECT provider, category_name FROM category_map) k
  LEFT JOIN category_seen s ON s.provider = k.provider AND s.category_name = k.category_name
  LEFT JOIN category_map m ON m.provider = k.provider AND m.category_name = k.category_name`;

function categories({ provider, show, search, page }) {
  open();
  const where = ['k.provider = ?'];
  const args = [provider];
  if (show === 'unmapped') where.push('m.category_name IS NULL AND COALESCE(s.product_count, 0) > 0');
  else if (show === 'mapped') where.push('m.label IS NOT NULL');
  else if (show === 'ignored') where.push('m.ignored = 1');
  if (search) {
    where.push("k.category_name LIKE ? ESCAPE '\\'");
    args.push(`%${String(search).replace(/[\\%_]/g, '\\$&')}%`);
  }
  const w = `WHERE ${where.join(' AND ')}`;
  const p = toPage(page);
  const total = db.prepare(`SELECT COUNT(*) AS n ${CATEGORY_BASE} ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT k.category_name, COALESCE(s.product_count, 0) AS product_count,
      m.label, COALESCE(m.ignored, 0) AS ignored, (m.category_name IS NOT NULL) AS handled
      ${CATEGORY_BASE} ${w}
      ORDER BY handled ASC, product_count DESC, k.category_name LIMIT ? OFFSET ?`)
    .all(...args, PAGE_SIZE, (p - 1) * PAGE_SIZE);
  return { rows, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

// Per provider: how many categories still have no decision (and how many products they hold).
function unmappedCounts() {
  open();
  return db.prepare(`SELECT k.provider, COUNT(*) AS categories, SUM(COALESCE(s.product_count, 0)) AS products
    ${CATEGORY_BASE} WHERE m.category_name IS NULL AND COALESCE(s.product_count, 0) > 0 GROUP BY k.provider`).all();
}

function categoryProviders() {
  open();
  return db.prepare('SELECT provider FROM (SELECT provider FROM category_seen UNION SELECT provider FROM category_map) ORDER BY provider')
    .all().map((r) => r.provider);
}

// Labels in use = the tag values to use in Shopify smart-collection conditions.
function labels() {
  open();
  return db.prepare(`SELECT m.label, COUNT(*) AS categories, SUM(COALESCE(s.product_count, 0)) AS products
    FROM category_map m LEFT JOIN category_seen s ON s.provider = m.provider AND s.category_name = m.category_name
    WHERE m.label IS NOT NULL GROUP BY m.label ORDER BY m.label COLLATE NOCASE`).all();
}

module.exports = { overview, trend, runs, run, events, products, statusCounts, categories, unmappedCounts, categoryProviders, labels };
