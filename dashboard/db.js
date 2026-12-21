// The dashboard's queries. It only reads here; its writes are in mapping.js and the file imports.
const mapping = require('./mapping');

const q = {
  providers: 'SELECT DISTINCT provider FROM sync_run ORDER BY provider',
  lastRun: 'SELECT * FROM sync_run WHERE provider = ? ORDER BY started_at DESC LIMIT 1',
  lastApplied: "SELECT * FROM sync_run WHERE provider = ? AND mode = 'apply' ORDER BY started_at DESC LIMIT 1",
  trend: "SELECT * FROM (SELECT * FROM sync_run WHERE mode = 'apply' ORDER BY started_at DESC LIMIT 30) t ORDER BY started_at",
  run: 'SELECT * FROM sync_run WHERE run_id = ?',
  statusCounts: 'SELECT provider, status, COUNT(*) AS n FROM product_sync GROUP BY provider, status',
};
const db = () => mapping.handle();

const PAGE_SIZE = 50;
const toPage = (p) => Math.max(1, parseInt(p, 10) || 1);

async function overview() {
  const providers = await db().all(q.providers);
  return Promise.all(providers.map(async ({ provider }) => ({
    provider,
    last: (await db().get(q.lastRun, [provider])) || null,
    lastApplied: (await db().get(q.lastApplied, [provider])) || null,
  })));
}

const trend = () => db().all(q.trend);

async function runs({ provider, mode, page }) {
  const where = [];
  const args = [];
  if (provider) { where.push('provider = ?'); args.push(provider); }
  if (mode) { where.push('mode = ?'); args.push(mode); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const p = toPage(page);
  const total = (await db().get(`SELECT COUNT(*) AS n FROM sync_run ${w}`, args)).n;
  const rows = await db().all(`SELECT * FROM sync_run ${w} ORDER BY started_at DESC LIMIT ? OFFSET ?`, [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE]);
  return { rows, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

const run = async (runId) => (await db().get(q.run, [runId])) || null;

async function events(runId, { failedOnly, action, page }) {
  const where = ['run_id = ?'];
  const args = [runId];
  if (failedOnly) where.push('ok = 0');
  if (action) { where.push('action = ?'); args.push(action); }
  const w = `WHERE ${where.join(' AND ')}`;
  const p = toPage(page);
  const total = (await db().get(`SELECT COUNT(*) AS n FROM sync_event ${w}`, args)).n;
  const rows = await db().all(`SELECT * FROM sync_event ${w} ORDER BY id LIMIT ? OFFSET ?`, [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE]);
  const actions = (await db().all('SELECT DISTINCT action FROM sync_event WHERE run_id = ? ORDER BY action', [runId])).map((r) => r.action);
  return { rows, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), actions };
}

async function products({ provider, status, search, page }) {
  const where = [];
  const args = [];
  if (provider) { where.push('provider = ?'); args.push(provider); }
  if (status) { where.push('status = ?'); args.push(status); }
  if (search) {
    where.push("(handle ILIKE ? OR provider_product_id ILIKE ?)");
    const like = `%${String(search).replace(/[\\%_]/g, '\\$&')}%`;
    args.push(like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const p = toPage(page);
  const total = (await db().get(`SELECT COUNT(*) AS n FROM product_sync ${w}`, args)).n;
  const rows = await db().all(`SELECT provider, provider_product_id, handle, shopify_product_gid, status, missing_count,
      last_synced_at, last_seen_at, last_error FROM product_sync ${w}
      ORDER BY (status = 'failed') DESC, last_seen_at DESC NULLS LAST LIMIT ? OFFSET ?`, [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE]);
  return { rows, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

const statusCounts = () => db().all(q.statusCounts);

// Provider categories joined with their mapping. show: unmapped | mapped | ignored | all
const CATEGORY_BASE = `
  FROM (SELECT provider, category_name FROM category_seen UNION SELECT provider, category_name FROM category_map) k
  LEFT JOIN category_seen s ON s.provider = k.provider AND s.category_name = k.category_name
  LEFT JOIN category_map m ON m.provider = k.provider AND m.category_name = k.category_name`;

async function categories({ provider, show, search, page }) {
  const where = ['k.provider = ?'];
  const args = [provider];
  if (show === 'unmapped') where.push('m.category_name IS NULL AND COALESCE(s.product_count, 0) > 0');
  else if (show === 'mapped') where.push('m.label IS NOT NULL');
  else if (show === 'ignored') where.push('m.ignored = 1');
  if (search) {
    where.push('k.category_name ILIKE ?');
    args.push(`%${String(search).replace(/[\\%_]/g, '\\$&')}%`);
  }
  const w = `WHERE ${where.join(' AND ')}`;
  const p = toPage(page);
  const total = (await db().get(`SELECT COUNT(*) AS n ${CATEGORY_BASE} ${w}`, args)).n;
  const rows = await db().all(`SELECT k.category_name, COALESCE(s.product_count, 0) AS product_count,
      m.label, COALESCE(m.ignored, 0) AS ignored, (m.category_name IS NOT NULL)::int AS handled
      ${CATEGORY_BASE} ${w}
      ORDER BY handled ASC, product_count DESC, k.category_name LIMIT ? OFFSET ?`, [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE]);
  return { rows, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

// Per provider: how many categories still have no decision (and how many products they hold).
const unmappedCounts = () => db().all(`SELECT k.provider, COUNT(*) AS categories, SUM(COALESCE(s.product_count, 0)) AS products
  ${CATEGORY_BASE} WHERE m.category_name IS NULL AND COALESCE(s.product_count, 0) > 0 GROUP BY k.provider`);

async function categoryProviders() {
  return (await db().all('SELECT provider FROM (SELECT provider FROM category_seen UNION SELECT provider FROM category_map) t ORDER BY provider'))
    .map((r) => r.provider);
}

// Labels in use = the tag values to use in Shopify smart-collection conditions.
const labels = () => db().all(`SELECT m.label, COUNT(*) AS categories, SUM(COALESCE(s.product_count, 0)) AS products
  FROM category_map m LEFT JOIN category_seen s ON s.provider = m.provider AND s.category_name = m.category_name
  WHERE m.label IS NOT NULL GROUP BY m.label ORDER BY lower(m.label)`);

module.exports = { overview, trend, runs, run, events, products, statusCounts, categories, unmappedCounts, categoryProviders, labels };
