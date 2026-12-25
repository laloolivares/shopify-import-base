// Small Postgres (Supabase) access layer. SQL uses `?` (array params) or `@name` (object params).
const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');
const { sleep } = require('./utils');

types.setTypeParser(types.builtins.INT8, Number); // COUNT / SUM
// timestamps are handled as ISO strings everywhere in the app
types.setTypeParser(types.builtins.TIMESTAMPTZ, (v) => new Date(v).toISOString());

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const RETRIES = 3;
const MIGRATION = path.join(__dirname, '..', 'supabase', 'migrations', '20261221000000_sync_schema.sql');

const defaultSchema = () => process.env.DB_SCHEMA || 'sync';
const isLocalUrl = (url) => LOCAL_HOSTS.has(new URL(url).hostname);

const isConnectionError = (e) => /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EAI_AGAIN|57P01|57P03|08\w{3})$/.test(e && e.code)
  || /connection terminated|connection ended|timeout exceeded when trying to connect/i.test((e && e.message) || '');

/** Marks an error as coming from the database, so callers never blame it on a product. */
function dbError(e) { e.isDatabaseError = true; return e; }

function poolConfig(url) {
  if (!url) throw new Error('DATABASE_URL is not set (see deploy/supabase.md)');
  const u = new URL(url);
  // sslmode in the URL would override the settings below
  u.searchParams.delete('sslmode');
  const cfg = { connectionString: u.toString(), max: 5, connectionTimeoutMillis: 15000, idleTimeoutMillis: 30000, keepAlive: true };
  if (isLocalUrl(url)) return cfg;
  const ca = process.env.DATABASE_CA_CERT;
  if (!ca) throw new Error('DATABASE_CA_CERT is not set: download the certificate from the Supabase dashboard (see deploy/supabase.md)');
  return { ...cfg, ssl: { ca: fs.readFileSync(ca, 'utf8'), rejectUnauthorized: true } };
}

/** The tables migration with its schema renamed (tests and the demo seed use a throwaway schema). */
function migrationSql(schema) {
  const sql = fs.readFileSync(MIGRATION, 'utf8')
    .replace('create schema if not exists sync;', `create schema ${schema};`)
    .replace('set local search_path to sync;', `set local search_path to ${schema};`);
  if (!sql.includes(`create schema ${schema};`) || !sql.includes(`search_path to ${schema};`)) {
    throw new Error('the migration no longer starts with the expected two statements');
  }
  return sql;
}

function prepare(sql, params) {
  const values = [];
  const text = Array.isArray(params)
    ? sql.replace(/\?/g, () => { values.push(params[values.length]); return `$${values.length}`; })
    : sql.replace(/@([a-z_]+)/g, (_, name) => { values.push(params[name]); return `$${values.length}`; });
  return { text, values };
}

const api = (exec) => ({
  all: async (sql, params = []) => (await exec(prepare(sql, params))).rows,
  get: async (sql, params = []) => (await exec(prepare(sql, params))).rows[0],
  run: async (sql, params = []) => ({ changes: (await exec(prepare(sql, params))).rowCount }),
});

function openDb({ url = process.env.DATABASE_URL, schema = defaultSchema() } = {}) {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('invalid DB_SCHEMA');
  const pool = new Pool(poolConfig(url));
  pool.on('error', () => {}); // an idle connection dropped by the server; the pool replaces it
  // The Supabase pooler ignores startup options, so every new connection sets its own search_path;
  // a client runs its queries in order, so this always happens before the first real one.
  pool.on('connect', (c) => { c.query(`set search_path to ${schema}`).catch(() => c.end()); });

  // Only errors of the database itself are tagged; errors thrown by the caller's own code are left alone.
  const query = (c) => (q) => c.query(q).catch((e) => { throw dbError(e); });

  async function once(fn) {
    let c;
    try { c = await pool.connect(); } catch (e) { throw dbError(e); }
    let broken;
    try { return await fn(c); } catch (e) { if (isConnectionError(e)) broken = e; throw e; } finally { c.release(broken); }
  }

  // Dropped connections are retried. Writes are upserts (or append-only logs), so a repeat is harmless.
  async function retrying(fn) {
    for (let attempt = 1; ; attempt++) {
      try { return await once(fn); } catch (e) {
        if (attempt >= RETRIES || !isConnectionError(e)) throw e;
        await sleep(500 * attempt);
      }
    }
  }

  let closed = false;
  return {
    schema,
    ...api((q) => retrying((c) => query(c)(q))),
    /** Runs fn(tx) in one transaction; the whole block is retried if the connection drops. */
    tx: (fn) => retrying(async (c) => {
      const run = query(c);
      await run('begin');
      try {
        const result = await fn(api(run));
        await run('commit');
        return result;
      } catch (e) {
        await c.query('rollback').catch(() => {});
        throw e;
      }
    }),
    close: async () => { if (!closed) { closed = true; await pool.end(); } },
  };
}

module.exports = { openDb, prepare, defaultSchema, isLocalUrl, migrationSql };
