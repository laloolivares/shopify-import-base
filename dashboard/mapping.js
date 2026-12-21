// The dashboard's database handle, and the category -> label mapping writes.
const { openState } = require('../sync/state');

const MAX_LABEL = 100;
let state;

function handle() {
  if (!state) state = openState();
  return state.db;
}

const KNOWN = `SELECT 1 FROM (SELECT provider, category_name FROM category_seen
  UNION SELECT provider, category_name FROM category_map) k WHERE provider = ? AND category_name = ?`;
const UPSERT = `INSERT INTO category_map (provider, category_name, label, ignored, updated_at)
  VALUES (@provider, @category_name, @label, @ignored, @now)
  ON CONFLICT(provider, category_name) DO UPDATE SET label = excluded.label, ignored = excluded.ignored, updated_at = excluded.updated_at`;

/** Returns an error string, or null if saved. Only categories the sync has seen (or already mapped) can be edited. */
async function save({ provider, categoryName, label, ignore }) {
  const db = handle();
  if (!(await db.get(KNOWN, [provider, categoryName]))) return 'Categoría desconocida.';
  const clean = String(label || '').replace(/\s+/g, ' ').trim();
  if (ignore) {
    await db.run(UPSERT, { provider, category_name: categoryName, label: null, ignored: 1, now: new Date().toISOString() });
    return null;
  }
  if (!clean) { await db.run('DELETE FROM category_map WHERE provider = ? AND category_name = ?', [provider, categoryName]); return null; } // blank label = back to unmapped
  if (clean.length > MAX_LABEL) return `La etiqueta es demasiado larga (máximo ${MAX_LABEL} caracteres).`;
  if (/[,;]/.test(clean)) return 'La etiqueta no puede contener comas ni puntos y coma (Shopify separa las etiquetas con comas).';
  await db.run(UPSERT, { provider, category_name: categoryName, label: clean, ignored: 0, now: new Date().toISOString() });
  return null;
}

module.exports = { save, handle, MAX_LABEL };
