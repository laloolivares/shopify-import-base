// One-off: copies category decisions from an old SQLite file into category_map in Postgres.
// Reads either the previous state DB (table category_map) or the legacy shared.sqlite3 (category_mapping).
// Existing rows are never overwritten (safe to re-run).
//   node sync/import-legacy-categories.js [--from <sqlite file>]     default: data/databases/sync.sqlite3
require('dotenv').config();
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { openState } = require('./state');

// legacy provider key -> current adapter name
const PROVIDER = { globalproduct: 'globalpromoitems' };
// legacy placeholder values meaning "no label"
const IGNORE = new Set(['no_match', 'not_found', '']);

function readDecisions(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (has('category_map')) return db.prepare('SELECT provider, category_name, label, ignored FROM category_map').all();
    return db.prepare('SELECT provider, category_name, mapped_name FROM category_mapping').all().map((r) => {
      const label = String(r.mapped_name || '').trim();
      const ignored = IGNORE.has(label) ? 1 : 0;
      return { provider: r.provider, category_name: r.category_name, label: ignored ? null : label, ignored };
    });
  } finally {
    db.close();
  }
}

async function importDecisions(state, rows) {
  const ts = new Date().toISOString();
  return state.db.tx(async (tx) => {
    let added = 0;
    for (const r of rows) {
      const name = String(r.category_name || '').replace(/\s+/g, ' ').trim();
      if (!name) continue;
      added += (await tx.run(`INSERT INTO category_map (provider, category_name, label, ignored, updated_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider, category_name) DO NOTHING`,
      [PROVIDER[r.provider] || r.provider, name, r.label, r.ignored ? 1 : 0, ts])).changes;
    }
    return added;
  });
}

async function main() {
  const i = process.argv.indexOf('--from');
  const file = i > -1 ? process.argv[i + 1] : path.join('data', 'databases', 'sync.sqlite3');
  const rows = readDecisions(file);
  const state = openState();
  try {
    console.log(`Rows in ${file}: ${rows.length}, newly imported: ${await importDecisions(state, rows)}`);
  } finally {
    await state.close();
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { readDecisions, importDecisions };
