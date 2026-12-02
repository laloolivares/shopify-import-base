// The ONLY write path of the dashboard: the global category -> label mapping.
// Everything else (runs, events, products) is read through the read-only connection in db.js.
const path = require('path');
const { openState } = require('../sync/state');

const DB_FILE = process.env.SYNC_DB || path.join(__dirname, '..', 'data', 'databases', 'sync.sqlite3');

const MAX_LABEL = 100;
let state;
let stmts;

// Opens the DB (creating the schema if the sync has never run) and prepares statements.
function init() {
  if (state) return;
  state = openState(DB_FILE);
  state.db.pragma('busy_timeout = 5000');
  stmts = {
    upsert: state.db.prepare(`INSERT INTO category_map (provider, category_name, label, ignored, updated_at)
      VALUES (@provider, @category_name, @label, @ignored, @now)
      ON CONFLICT(provider, category_name) DO UPDATE SET label = excluded.label, ignored = excluded.ignored, updated_at = excluded.updated_at`),
    remove: state.db.prepare('DELETE FROM category_map WHERE provider = ? AND category_name = ?'),
    known: state.db.prepare(`SELECT 1 FROM (SELECT provider, category_name FROM category_seen
      UNION SELECT provider, category_name FROM category_map) WHERE provider = ? AND category_name = ?`),
  };
}

/** Returns an error string, or null if saved. Only categories the sync has seen (or already mapped) can be edited. */
function save({ provider, categoryName, label, ignore }) {
  init();
  if (!stmts.known.get(provider, categoryName)) return 'Categoría desconocida.';
  const clean = String(label || '').replace(/\s+/g, ' ').trim();
  if (ignore) {
    stmts.upsert.run({ provider, category_name: categoryName, label: null, ignored: 1, now: new Date().toISOString() });
    return null;
  }
  if (!clean) { stmts.remove.run(provider, categoryName); return null; } // blank label = back to unmapped
  if (clean.length > MAX_LABEL) return `La etiqueta es demasiado larga (máximo ${MAX_LABEL} caracteres).`;
  if (/[,;]/.test(clean)) return 'La etiqueta no puede contener comas ni puntos y coma (Shopify separa las etiquetas con comas).';
  stmts.upsert.run({ provider, category_name: categoryName, label: clean, ignored: 0, now: new Date().toISOString() });
  return null;
}

/** The dashboard's single write connection (category mapping + file-import jobs). */
function handle() { init(); return state.db; }

module.exports = { init, save, handle, DB_FILE, MAX_LABEL };
