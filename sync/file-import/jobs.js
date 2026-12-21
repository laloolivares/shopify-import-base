// Persistence + pipeline helpers for file-import jobs. Every function takes a database handle
// (state.db, see sync/pg.js) so the dashboard, the CLI and the tests can all use it.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseDataFile } = require('./parse');
const { validateRows } = require('./validate');
const { extractImages } = require('./zip');

const UPLOADS_ROOT = process.env.UPLOADS_DIR || path.join(__dirname, '..', '..', 'data', 'uploads');
const ROLLBACK_DAYS = parseInt(process.env.ROLLBACK_DAYS, 10) || 30;
const STALE_MS = 2 * 60 * 1000; // a running job whose heartbeat is older than this is considered dead
const ACTIVE = ['previewing', 'queued', 'running', 'rolling_back'];
const JOB_ID_RE = /^[a-f0-9]{16}$/;

const now = () => new Date().toISOString();
const newJobId = () => crypto.randomBytes(8).toString('hex');
const jobDir = (id) => {
  if (!JOB_ID_RE.test(id)) throw new Error('invalid job id');
  return path.join(UPLOADS_ROOT, id);
};

async function getJob(db, id) {
  if (!JOB_ID_RE.test(String(id))) return null;
  const j = await db.get('SELECT * FROM import_job WHERE id = ?', [id]);
  if (j) j.warnings = j.warnings ? JSON.parse(j.warnings) : [];
  return j || null;
}

const listJobs = (db, limit = 30) => db.all('SELECT * FROM import_job ORDER BY created_at DESC LIMIT ?', [limit]);

async function updateJob(db, id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const set = keys.map((k) => `${k} = @${k}`).join(', ');
  await db.run(`UPDATE import_job SET ${set} WHERE id = @id`, { id, ...fields });
}

const heartbeat = (db, id) => updateJob(db, id, { heartbeat_at: now() });

const activeList = ACTIVE.map(() => '?').join(',');

/** Marks jobs that claim to be running but whose process is gone (no heartbeat) as failed. */
async function failStaleJobs(db) {
  const limit = new Date(Date.now() - STALE_MS).toISOString();
  const rows = await db.all(`SELECT id, status FROM import_job WHERE status IN (${activeList})
    AND COALESCE(heartbeat_at, created_at) < ?`, [...ACTIVE, limit]);
  for (const r of rows) {
    const rolling = r.status === 'rolling_back';
    await updateJob(db, r.id, { status: rolling ? 'rollback_partial' : 'failed', error: 'El proceso se interrumpió antes de terminar.', finished_at: now() });
  }
  return rows.length;
}

/** Only one preview/import/rollback at a time (they share Shopify's rate limit). */
async function activeJob(db) {
  await failStaleJobs(db);
  return (await db.get(`SELECT * FROM import_job WHERE status IN (${activeList}) LIMIT 1`, ACTIVE)) || null;
}

/** Atomically moves a job from one of `from` statuses to `to`, only if no other job is active. */
async function claimJob(db, id, from, to) {
  await failStaleJobs(db);
  return db.tx(async (tx) => {
    // Postgres runs writers concurrently: without this lock two claims could both see "nothing active"
    await tx.run('SELECT pg_advisory_xact_lock(hashtext(?))', [`claimJob:${db.schema}`]);
    const other = await tx.get(`SELECT * FROM import_job WHERE status IN (${activeList}) LIMIT 1`, ACTIVE);
    if (other && other.id !== id) return { ok: false, reason: 'busy', other };
    const res = await tx.run(`UPDATE import_job SET status = ?, heartbeat_at = ?, error = NULL WHERE id = ? AND status IN (${from.map(() => '?').join(',')})`,
      [to, now(), id, ...from]);
    return res.changes ? { ok: true } : { ok: false, reason: 'state' };
  });
}

async function addRowErrors(db, jobId, errors) {
  if (!errors.length) return;
  await db.run(`INSERT INTO import_row_error (job_id, row_number, column_name, message)
    SELECT ?, v.row_number, v.column_name, v.message FROM unnest(?::int[], ?::text[], ?::text[]) WITH ORDINALITY AS v(row_number, column_name, message, n)
    ORDER BY v.n`, [jobId, errors.map((e) => e.row), errors.map((e) => e.column || null), errors.map((e) => e.message)]);
}
const countRowErrors = async (db, jobId) => (await db.get('SELECT COUNT(*) AS n FROM import_row_error WHERE job_id = ?', [jobId])).n;
const listRowErrors = (db, jobId, { limit = 50, offset = 0 } = {}) =>
  db.all('SELECT * FROM import_row_error WHERE job_id = ? ORDER BY row_number, id LIMIT ? OFFSET ?', [jobId, limit, offset]);

/**
 * Validates an upload and, if usable, creates the job + its files.
 * @returns {{ok:true, job}|{ok:false, error:string}}  `error` is user-facing Spanish text.
 */
async function createJobFromUpload(db, { filename, buffer, zipPath = null }) {
  let parsed;
  try { parsed = await parseDataFile(buffer); } catch (e) { return { ok: false, error: e.message }; }
  if (parsed.missingColumns.length) {
    return { ok: false, error: `Faltan columnas obligatorias: ${parsed.missingColumns.join(', ')}. Descarga la plantilla para ver el formato.` };
  }
  if (!parsed.rows.length) return { ok: false, error: 'El archivo no tiene filas de productos.' };

  const id = newJobId();
  const dir = jobDir(id);
  fs.mkdirSync(dir, { recursive: true });
  try {
    let zipFiles = null;
    const errors = [];
    const warnings = [];
    if (zipPath) {
      const z = await extractImages(zipPath, path.join(dir, 'images'));
      zipFiles = z.files;
      warnings.push(...z.warnings);
      for (const m of z.errors) errors.push({ row: 0, column: 'zip', message: m });
    }
    const v = validateRows(parsed.rows, { zipFiles });
    errors.push(...v.errors);
    warnings.push(...v.warnings);
    if (parsed.unknownColumns.length) warnings.push(`Columnas ignoradas: ${parsed.unknownColumns.join(', ')}.`);

    const imageNames = {};
    if (zipFiles) for (const f of zipFiles.values()) imageNames[`${f.sha256}.${f.ext}`] = f.name;
    fs.writeFileSync(path.join(dir, 'rows.json'), JSON.stringify({ rows: v.valid, imageNames }));

    await db.run(`INSERT INTO import_job (id, created_at, filename, status, rows_total, rows_valid, rows_invalid, has_images_zip, warnings)
      VALUES (?, ?, ?, 'uploaded', ?, ?, ?, ?, ?)`,
    [id, now(), String(filename).slice(0, 200), parsed.rows.length, v.valid.length,
      new Set(errors.filter((e) => e.row > 0).map((e) => e.row)).size, zipPath ? 1 : 0, JSON.stringify(warnings)]);
    await addRowErrors(db, id, errors);
    return { ok: true, job: await getJob(db, id) };
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function loadJobRows(id) {
  const data = JSON.parse(fs.readFileSync(path.join(jobDir(id), 'rows.json'), 'utf8'));
  return { rows: data.rows, imageNames: new Map(Object.entries(data.imageNames || {})), imagesDir: path.join(jobDir(id), 'images') };
}

// ---- rollback bookkeeping -------------------------------------------------------------------

async function recordItem(db, jobId, { providerId, action, gid, prev }) {
  const set = ['action', 'shopify_gid', 'applied_at', 'prev_input_json', 'prev_media_json', 'prev_content_hash', 'prev_images_hash', 'prev_status', 'rolled_back', 'rollback_error']
    .map((c) => `${c} = excluded.${c}`).join(', ');
  await db.run(`INSERT INTO import_job_item
    (job_id, provider_product_id, action, shopify_gid, applied_at, prev_input_json, prev_media_json, prev_content_hash, prev_images_hash, prev_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (job_id, provider_product_id) DO UPDATE SET ${set}`,
  [jobId, providerId, action, gid, now(),
    prev && prev.input ? JSON.stringify(prev.input) : null, prev && prev.media ? JSON.stringify(prev.media) : null,
    prev ? prev.contentHash : null, prev ? prev.imagesHash : null, prev ? prev.status : null]);
}

const rollbackDeadline = (job) => new Date(new Date(job.finished_at || job.created_at).getTime() + ROLLBACK_DAYS * 86400000);
// A failed/interrupted apply may already have created or changed products, so it can be rolled back too
// (run_id is only set once the apply started; previews never set it).
const canRollbackJob = (job) => !!job && ['done', 'failed', 'rollback_partial'].includes(job.status) && !!job.run_id
  && Date.now() < rollbackDeadline(job).getTime();

/**
 * Which items of a job can be undone now?
 *  - already rolled back: ignored
 *  - a later job touched the same product (and was not rolled back): skipped, would overwrite newer work
 *  - an update with no saved previous state: skipped (nothing to restore)
 * @returns {{ toArchive: Item[], toRestore: Item[], skipped: {item, reason}[] }}
 */
async function planRollback(db, jobId) {
  const items = await db.all('SELECT * FROM import_job_item WHERE job_id = ? AND rolled_back = 0 ORDER BY provider_product_id', [jobId]);
  const laterIds = new Set((await db.all(`SELECT DISTINCT i.provider_product_id FROM import_job_item i
    JOIN import_job_item o ON o.provider_product_id = i.provider_product_id AND o.job_id != i.job_id AND o.applied_at > i.applied_at AND o.rolled_back = 0
    WHERE i.job_id = ?`, [jobId])).map((r) => r.provider_product_id));
  const plan = { toArchive: [], toRestore: [], skipped: [] };
  for (const it of items) {
    if (laterIds.has(it.provider_product_id)) { plan.skipped.push({ item: it, reason: 'Modificado por una importación posterior.' }); continue; }
    if (it.action === 'create') plan.toArchive.push(it);
    else if (!it.prev_input_json) plan.skipped.push({ item: it, reason: 'No hay un estado anterior guardado para restaurar.' });
    else plan.toRestore.push(it);
  }
  return plan;
}

/** Deletes upload folders and rollback data older than the retention window (called from cleanup). */
async function pruneOld(db, { keepDays = 14, rollbackDays = ROLLBACK_DAYS } = {}) {
  const cutoff = (d) => new Date(Date.now() - d * 86400000).toISOString();
  for (const j of await db.all('SELECT id FROM import_job WHERE created_at < ?', [cutoff(keepDays)])) {
    fs.rmSync(jobDir(j.id), { recursive: true, force: true });
  }
  for (const j of await db.all('SELECT id FROM import_job WHERE created_at < ?', [cutoff(rollbackDays)])) {
    fs.rmSync(require('./media-backup').rollbackMediaDir(j.id), { recursive: true, force: true });
  }
  await db.run('DELETE FROM import_job_item WHERE applied_at < ?', [cutoff(rollbackDays)]);
}

module.exports = {
  UPLOADS_ROOT, ROLLBACK_DAYS, ACTIVE, JOB_ID_RE, jobDir, getJob, listJobs, updateJob, heartbeat, failStaleJobs, activeJob, claimJob,
  addRowErrors, countRowErrors, listRowErrors, createJobFromUpload, loadJobRows, recordItem, planRollback,
  canRollbackJob, rollbackDeadline, pruneOld,
};
