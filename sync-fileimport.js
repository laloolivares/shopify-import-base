// Runs one file-import job (spawned by the dashboard, or by hand).
// Usage: node sync-fileimport.js --job <id> (--dry-run | --apply | --rollback) (database: DATABASE_URL)
//   --dry-run   preview: validates + classifies (create/update/unchanged) without touching Shopify
//   --apply     imports the validated rows
//   --rollback  undoes a finished import (created -> archived, updated -> previous values)
require('dotenv').config();
const { openState } = require('./sync/state');
const { runSync } = require('./sync/engine');
const { createShopifyClient } = require('./sync/client');
const { createAdapter } = require('./sync/providers/fileimport');
const { createRunLogger } = require('./sync/logger');
const jobs = require('./sync/file-import/jobs');
const { createMediaBackup } = require('./sync/file-import/media-backup');
const { runRollback } = require('./sync/file-import/rollback');

function parseArgs(argv) {
  const o = { mode: null, job: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--job') o.job = argv[++i];
    else if (a === '--dry-run') o.mode = 'dry-run';
    else if (a === '--apply') o.mode = 'apply';
    else if (a === '--rollback') o.mode = 'rollback';
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!o.job || !jobs.JOB_ID_RE.test(o.job)) throw new Error('--job <id> is required');
  if (!o.mode) throw new Error('Pass one of --dry-run, --apply, --rollback');
  return o;
}

const EXPECTED = { 'dry-run': ['previewing'], apply: ['queued'], rollback: ['rolling_back'] };

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const state = openState();
  const db = state.db;
  const job = await jobs.getJob(db, opts.job);
  if (!job) throw new Error(`Job ${opts.job} not found`);
  if (!EXPECTED[opts.mode].includes(job.status)) throw new Error(`Job is "${job.status}", expected ${EXPECTED[opts.mode].join('/')}`);

  await jobs.heartbeat(db, job.id);
  // a missed beat is not fatal: the next one is 15 s later, the job is stale only after 2 minutes
  const timer = setInterval(() => jobs.heartbeat(db, job.id).catch(() => {}), 15000);
  try {
    if (opts.mode === 'rollback') {
      const log = createRunLogger('fileimport', `rollback-${job.id}`, { quiet: true });
      const r = await runRollback({ state, client: createShopifyClient(), jobId: job.id, log: (e, f) => log.info(e, f) });
      await jobs.updateJob(db, job.id, { status: r.remaining ? 'rollback_partial' : 'rolled_back', finished_at: new Date().toISOString(), error: null });
      console.log('Rollback', JSON.stringify(r));
      return;
    }

    const { rows, imagesDir, imageNames } = jobs.loadJobRows(job.id);
    const adapter = createAdapter({ rows, imagesDir: job.has_images_zip ? imagesDir : null, imageNames, backupMedia: createMediaBackup({ jobId: job.id }) });
    const apply = opts.mode === 'apply';
    const result = await runSync(adapter, {
      apply, quiet: true, state,
      onRunStart: (runId) => jobs.updateJob(db, job.id, apply ? { run_id: runId, status: 'running' } : {}),
      onProgress: ({ done, total }) => jobs.updateJob(db, job.id, { progress_done: done, progress_total: total, heartbeat_at: new Date().toISOString() }),
      onItem: (item) => jobs.recordItem(db, job.id, item),
    });
    if (apply) {
      await jobs.updateJob(db, job.id, { status: 'done', finished_at: new Date().toISOString(), error: null });
    } else {
      await jobs.updateJob(db, job.id, {
        status: 'previewed', preview_created: result.totals.created, preview_updated: result.totals.updated,
        preview_unchanged: result.totals.unchanged, preview_unmapped: result.unmapped.length,
      });
    }
    console.log('Summary', JSON.stringify(result.totals));
  } catch (err) {
    const rolling = opts.mode === 'rollback';
    await jobs.updateJob(db, job.id, {
      status: opts.mode === 'dry-run' ? 'failed' : rolling ? 'rollback_partial' : 'failed',
      error: String(err.message).slice(0, 500), finished_at: new Date().toISOString(),
    }).catch(() => {}); // the database may be the failure
    throw err;
  } finally {
    clearInterval(timer);
    await state.close();
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
