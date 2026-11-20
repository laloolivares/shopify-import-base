// One-off: copies the legacy category_mapping table (data/databases/shared.sqlite3) into category_map
// of the sync DB. Existing rows in category_map are never overwritten (safe to re-run).
//   node sync/import-legacy-categories.js [--legacy <file>] [--state <file>]
const path = require('path');
const Database = require('better-sqlite3');
const { openState } = require('./state');

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : def; };
const legacyFile = arg('--legacy', path.join('data', 'databases', 'shared.sqlite3'));
const stateFile = arg('--state', undefined);

// legacy provider key -> current adapter name
const PROVIDER = { globalproduct: 'globalpromoitems' };
// legacy placeholder values meaning "no label"
const IGNORE = new Set(['no_match', 'not_found', '']);

const legacy = new Database(legacyFile, { readonly: true, fileMustExist: true });
const rows = legacy.prepare('SELECT provider, category_name, mapped_name FROM category_mapping').all();
legacy.close();

const state = openState(stateFile);
const ins = state.db.prepare(`INSERT OR IGNORE INTO category_map (provider, category_name, label, ignored, updated_at)
  VALUES (?, ?, ?, ?, ?)`);
const ts = new Date().toISOString();
let added = 0;
state.db.transaction(() => {
  for (const r of rows) {
    const name = String(r.category_name || '').replace(/\s+/g, ' ').trim();
    if (!name) continue;
    const label = String(r.mapped_name || '').trim();
    const ignored = IGNORE.has(label) ? 1 : 0;
    added += ins.run(PROVIDER[r.provider] || r.provider, name, ignored ? null : label, ignored, ts).changes;
  }
})();
state.close();
console.log(`Legacy rows: ${rows.length}, newly imported: ${added}`);
