// Replacing the GlobalPromoItems feed from the dashboard: validate an uploaded WooCommerce CSV, compare it with the active feed,
// and (after confirmation) make it the active file. Nothing here talks to Shopify: the next sync reads the new file.
//   <dir>/globalcatalogwoo.csv        the active file (the newest of this and product_data.json is what the sync reads)
//   <dir>/backups/                    the previous active CSV, kept for the last KEEP_BACKUPS replacements
//   <dir>/.staging/<id>.csv|.json     uploads waiting for confirmation (removed after a day)
//   <dir>/uploads.jsonl               one line per replacement (history shown in the dashboard)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const provider = require('./providers/globalpromoitems');

const ACTIVE_NAME = 'globalcatalogwoo.csv';
const KEEP_BACKUPS = 5;
const STAGING_MAX_AGE_MS = 24 * 3600 * 1000;
const ID_RE = /^[a-f0-9]{24}$/;
const sig = (r) => [r.NAME, r.SHORT_DESCRIPTION, r.IMAGES, r.SUBCATEGORIES].map((v) => String(v ?? '').trim()).join('\u0001');

/**
 * @param text     CSV text
 * @param current  rows of the active feed (array) or null
 * @param excluded Set of provider ids that the sync ignores (data/exclusions.json)
 * @returns {{ok: boolean, error?: string, stats?: object}}
 */
function analyze(text, current = null, excluded = new Set()) {
  let rows;
  try { rows = provider.parseFeed(text, 'csv'); } catch (e) { return { ok: false, error: `No se pudo leer el archivo: ${e.message}.` }; }
  const bySku = new Map(); const dups = new Set();
  let withoutSku = 0, withoutImages = 0, withoutName = 0;
  for (const r of rows) {
    const sku = String(r.SKU ?? '').trim();
    if (!sku) { withoutSku++; continue; }
    if (bySku.has(sku)) { dups.add(sku); continue; } // the first row wins, like in the sync
    bySku.set(sku, r);
    if (!String(r.IMAGES ?? '').split(',').some((u) => u.trim())) withoutImages++;
    if (!String(r.NAME ?? '').trim()) withoutName++;
  }
  if (!bySku.size) return { ok: false, error: 'El archivo no tiene ningún producto con SKU.' };

  const stats = { rows: rows.length, products: bySku.size, withoutSku, duplicates: [...dups], withoutImages, withoutName, excludedInFile: 0,
    current: null, added: 0, removed: 0, removedActive: 0, changed: 0, unchanged: 0, needsAck: false };
  for (const sku of bySku.keys()) if (excluded.has(sku)) stats.excludedInFile++;
  if (current) {
    const cur = new Map();
    for (const r of current) { const sku = String(r.SKU ?? '').trim(); if (sku && !cur.has(sku)) cur.set(sku, r); }
    stats.current = cur.size;
    for (const [sku, r] of bySku) {
      if (!cur.has(sku)) stats.added++;
      else if (sig(r) !== sig(cur.get(sku))) stats.changed++;
      else stats.unchanged++;
    }
    for (const sku of cur.keys()) if (!bySku.has(sku)) { stats.removed++; if (!excluded.has(sku)) stats.removedActive++; }
    // many products disappearing is the one thing worth a deliberate "yes": they are archived after the grace runs
    stats.needsAck = stats.removedActive > Math.max(10, Math.round(cur.size * 0.1));
  }
  return { ok: true, stats };
}

const dirs = (dir) => ({ staging: path.join(dir, '.staging'), backups: path.join(dir, 'backups') });

function cleanStaging(dir) {
  const { staging } = dirs(dir);
  if (!fs.existsSync(staging)) return;
  for (const f of fs.readdirSync(staging)) {
    const p = path.join(staging, f);
    if (Date.now() - fs.statSync(p).mtimeMs > STAGING_MAX_AGE_MS) fs.rmSync(p, { force: true });
  }
}

/** Copies an uploaded file into staging and returns its review id. */
function stage(dir, tmpPath, meta) {
  const { staging } = dirs(dir);
  fs.mkdirSync(staging, { recursive: true });
  cleanStaging(dir);
  const id = crypto.randomBytes(12).toString('hex');
  fs.copyFileSync(tmpPath, path.join(staging, `${id}.csv`));
  fs.writeFileSync(path.join(staging, `${id}.json`), JSON.stringify({ ...meta, at: new Date().toISOString() }));
  return id;
}

function staged(dir, id) {
  if (!ID_RE.test(String(id))) return null;
  const { staging } = dirs(dir);
  const csv = path.join(staging, `${id}.csv`);
  if (!fs.existsSync(csv)) return null;
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(staging, `${id}.json`), 'utf8')); } catch (e) { /* meta is informative only */ }
  return { id, path: csv, meta };
}

function discard(dir, id) {
  if (!ID_RE.test(String(id))) return;
  const { staging } = dirs(dir);
  for (const ext of ['csv', 'json']) fs.rmSync(path.join(staging, `${id}.${ext}`), { force: true });
}

/** Makes a staged file the active feed (atomic rename; the previous CSV is kept in backups/). */
function activate(dir, id, summary = {}) {
  const s = staged(dir, id);
  if (!s) throw new Error('La carga ya no existe. Vuelve a subir el archivo.');
  const { backups } = dirs(dir);
  const target = path.join(dir, ACTIVE_NAME);
  if (fs.existsSync(target)) {
    fs.mkdirSync(backups, { recursive: true });
    fs.copyFileSync(target, path.join(backups, `globalcatalogwoo-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`));
    const old = fs.readdirSync(backups).filter((f) => /^globalcatalogwoo-.*\.csv$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) fs.rmSync(path.join(backups, f), { force: true });
  }
  fs.renameSync(s.path, target); // a sync reading the file at this moment sees either the old or the new one, never half
  const now = new Date(); fs.utimesSync(target, now, now); // so that it is the newest feed file
  fs.appendFileSync(path.join(dir, 'uploads.jsonl'), JSON.stringify({ at: now.toISOString(), filename: s.meta.filename || null, bytes: fs.statSync(target).size, ...summary }) + '\n');
  discard(dir, id);
}

function history(dir, limit = 8) {
  const f = path.join(dir, 'uploads.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-limit).reverse().map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
}

module.exports = { analyze, stage, staged, discard, activate, history, cleanStaging, ACTIVE_NAME, KEEP_BACKUPS };
