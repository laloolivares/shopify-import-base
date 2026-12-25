// Backup of the sync schema with pg_dump, gzipped. Usage: node sync/backup.js <output.sql.gz>
// The password travels in the environment, never on the command line.
require('dotenv').config({ path: process.env.DOTENV_PATH || undefined });
const { spawn } = require('child_process');
const fs = require('fs');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { defaultSchema, isLocalUrl } = require('./pg');

function pgEnv(url, env = process.env) {
  const u = new URL(url);
  const local = isLocalUrl(url);
  if (!local && !env.DATABASE_CA_CERT) throw new Error('DATABASE_CA_CERT is not set (see deploy/supabase.md)');
  return {
    PGHOST: u.hostname.replace(/^\[|\]$/g, ''), PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: u.pathname.slice(1) || 'postgres', PGSSLMODE: local ? 'disable' : 'verify-full', ...(local ? {} : { PGSSLROOTCERT: env.DATABASE_CA_CERT }),
  };
}

async function main() {
  const out = process.argv[2];
  if (!out) throw new Error('Usage: node sync/backup.js <output.sql.gz>');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const tmp = `${out}.part`;
  const dump = spawn('pg_dump', ['--schema', defaultSchema(), '--enable-row-security', '--no-owner'],
    { env: { ...process.env, ...pgEnv(process.env.DATABASE_URL) }, stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = new Promise((resolve, reject) => { dump.on('error', reject); dump.on('close', resolve); });
  let tail = '';
  dump.stdout.on('data', (d) => { tail = (tail + d.toString('latin1')).slice(-600); });
  try {
    const [, code] = await Promise.all([pipeline(dump.stdout, zlib.createGzip(), fs.createWriteStream(tmp, { mode: 0o600 })), exit]);
    if (code !== 0) throw new Error(`pg_dump exited with code ${code}`);
    if (!tail.includes('PostgreSQL database dump complete')) throw new Error('the dump is incomplete');
    fs.renameSync(tmp, out);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
