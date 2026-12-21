// A throwaway schema per test file in the local Supabase database (`supabase start`).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { before, after } = require('node:test');
const { openDb } = require('../sync/pg');

const DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const MIGRATION = path.join(__dirname, '..', 'supabase', 'migrations', '20261221000000_sync_schema.sql');

/** Points DATABASE_URL / DB_SCHEMA at a new empty schema for this test file; call at the top of the file. */
function useTestSchema() {
  const schema = `test_${crypto.randomBytes(6).toString('hex')}`;
  process.env.DATABASE_URL = DATABASE_URL;
  process.env.DB_SCHEMA = schema;
  const sql = fs.readFileSync(MIGRATION, 'utf8')
    .replace('create schema if not exists sync;', `create schema ${schema};`)
    .replace('set local search_path to sync;', `set local search_path to ${schema};`);
  const withDb = async (fn) => {
    const db = openDb();
    try { await fn(db); } finally { await db.close(); }
  };
  before(() => withDb((db) => db.tx((tx) => tx.run(sql))).catch((e) => {
    throw new Error(`Cannot prepare the test database (is "supabase start" running?): ${e.message}`);
  }));
  after(() => withDb((db) => db.run(`drop schema if exists ${schema} cascade`)));
  return schema;
}

module.exports = { useTestSchema };
