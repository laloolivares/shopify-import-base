// "Importar archivo": upload a CSV/XLSX (+ optional images ZIP) -> preview -> confirm -> results -> rollback.
// The engine never runs inside the web process: every step is a detached `node sync-fileimport.js` child.
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const auth = require('./auth');
const mapping = require('./mapping');
const jobs = require('../sync/file-import/jobs');
const { buildCsvTemplate, buildXlsxTemplate, buildErrorsCsv } = require('../sync/file-import/template');
const { isXlsx } = require('../sync/file-import/parse');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(jobs.UPLOADS_ROOT, '_tmp');
const MAX_DATA_BYTES = 5 * 1024 * 1024;
const MAX_UPLOAD_MB = parseInt(process.env.FILE_IMPORT_UPLOAD_MB, 10) || 200;
const PAGE_SIZE = 50;
// Demo mode: previews work, but nothing is ever sent to (or undone in) Shopify.
const DEMO = process.env.DASHBOARD_DEMO === '1';
const DEMO_MSG = 'Modo demostración: no se envía nada a Shopify.';

const storage = multer.diskStorage({
  destination: (req, file, cb) => { fs.mkdirSync(TMP, { recursive: true }); cb(null, TMP); },
  filename: (req, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}`), // never the client's name
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 2, fields: 5, parts: 10 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const ok = file.fieldname === 'file' ? ['.csv', '.xlsx'].includes(ext) : file.fieldname === 'images' ? ext === '.zip' : false;
    if (ok) return cb(null, true);
    const err = new Error(file.fieldname === 'file' ? 'El archivo de productos debe ser .csv o .xlsx.' : 'Las imágenes deben venir en un archivo .zip.');
    err.code = 'BAD_FILE_TYPE';
    cb(err);
  },
}).fields([{ name: 'file', maxCount: 1 }, { name: 'images', maxCount: 1 }]);

const STATUS = {
  uploaded: ['Archivo cargado', 'warn'], previewing: ['Generando vista previa…', 'warn'], previewed: ['Lista para confirmar', 'warn'],
  queued: ['En cola', 'warn'], running: ['Importando…', 'warn'], done: ['Completada', 'ok'], failed: ['Con error', 'bad'],
  cancelled: ['Cancelada', ''], rolling_back: ['Revirtiendo…', 'warn'], rolled_back: ['Revertida', ''], rollback_partial: ['Reversión parcial', 'warn'],
};

function spawnJob(jobId, mode) {
  const dir = jobs.jobDir(jobId);
  fs.mkdirSync(dir, { recursive: true });
  const out = fs.openSync(path.join(dir, `${mode}.log`), 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'sync-fileimport.js'), '--job', jobId, `--${mode}`], {
    cwd: ROOT, detached: true, stdio: ['ignore', out, out], env: process.env,
  });
  const fail = async (msg) => {
    try {
      const db = mapping.handle();
      const j = await jobs.getJob(db, jobId);
      if (j && jobs.ACTIVE.includes(j.status)) {
        await jobs.updateJob(db, jobId, { status: mode === 'rollback' ? 'rollback_partial' : 'failed', error: msg, finished_at: new Date().toISOString() });
      }
    } catch (e) { console.error(e.message); }
  };
  child.on('error', (e) => fail(`No se pudo iniciar el proceso: ${e.message}`));
  child.on('exit', (code) => { if (code) fail('El proceso terminó con un error. Revisa los registros del servidor.'); });
  child.unref();
  fs.closeSync(out);
}

function createRouter() {
  const router = express.Router();
  const flash = (req, f) => { req.session.flash = f; };
  const withJob = async (req, res, next) => {
    const job = await jobs.getJob(mapping.handle(), req.params.id);
    if (!job) return res.status(404).render('error', { message: 'Importación no encontrada' });
    req.job = job;
    next();
  };
  const csrfOk = (req) => auth.safeEqual((req.body && req.body.csrf) || '', req.session.csrf);
  const takeFlash = (req) => { const f = req.session.flash || null; req.session.flash = null; return f; };

  router.get('/imports', async (req, res) => {
    const db = mapping.handle();
    await jobs.failStaleJobs(db);
    const list = await jobs.listJobs(db);
    res.render('imports', { jobs: list, STATUS, flash: takeFlash(req), refresh: list.some((j) => jobs.ACTIVE.includes(j.status)), maxUploadMb: MAX_UPLOAD_MB });
  });

  router.get('/imports/template.csv', (req, res) => {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="plantilla-productos.csv"' }).send(buildCsvTemplate());
  });
  router.get('/imports/template.xlsx', async (req, res, next) => {
    try {
      res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="plantilla-productos.xlsx"' })
        .send(await buildXlsxTemplate());
    } catch (e) { next(e); }
  });

  router.post('/imports/upload', (req, res, next) => {
    upload(req, res, (err) => {
      if (!err) return next();
      cleanupUploaded(req);
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `El archivo supera el máximo de ${MAX_UPLOAD_MB} MB.` : err.code === 'BAD_FILE_TYPE' ? err.message : 'No se pudo recibir el archivo.';
      flash(req, { error: msg });
      res.redirect('/imports');
    });
  }, async (req, res, next) => {
    const dataFile = req.files && req.files.file && req.files.file[0];
    const zipFile = req.files && req.files.images && req.files.images[0];
    try {
      if (!csrfOk(req)) return res.status(403).render('error', { message: 'Token de formulario inválido. Recarga la página e inténtalo de nuevo.' });
      if (!dataFile) { flash(req, { error: 'Selecciona un archivo CSV o Excel.' }); return res.redirect('/imports'); }
      if (dataFile.size > MAX_DATA_BYTES) { flash(req, { error: 'El archivo de productos supera los 5 MB.' }); return res.redirect('/imports'); }
      const buffer = fs.readFileSync(dataFile.path);
      const ext = path.extname(dataFile.originalname).toLowerCase();
      if ((ext === '.xlsx') !== isXlsx(buffer)) { flash(req, { error: 'El contenido del archivo no coincide con su extensión.' }); return res.redirect('/imports'); }
      let zipPath = null;
      if (zipFile) {
        const head = Buffer.alloc(4);
        const fd = fs.openSync(zipFile.path, 'r'); fs.readSync(fd, head, 0, 4, 0); fs.closeSync(fd);
        if (!(head[0] === 0x50 && head[1] === 0x4b)) { flash(req, { error: 'El archivo de imágenes no es un ZIP válido.' }); return res.redirect('/imports'); }
        zipPath = zipFile.path;
      }
      const db = mapping.handle();
      const r = await jobs.createJobFromUpload(db, { filename: dataFile.originalname, buffer, zipPath });
      if (!r.ok) { flash(req, { error: r.error }); return res.redirect('/imports'); }
      await startPreview(req, db, r.job.id);
      res.redirect(`/imports/${r.job.id}`);
    } catch (e) { next(e); } finally { cleanupUploaded(req); }
  });

  async function startPreview(req, db, id) {
    const c = await jobs.claimJob(db, id, ['uploaded'], 'previewing');
    if (c.ok) spawnJob(id, 'dry-run');
    else if (c.reason === 'busy') flash(req, { error: 'Hay otra importación en curso. Genera la vista previa cuando termine.' });
  }

  router.get('/imports/:id', withJob, async (req, res) => {
    const db = mapping.handle();
    await jobs.failStaleJobs(db);
    const job = await jobs.getJob(db, req.params.id);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const [total, errors, rollbackPlan] = await Promise.all([
      jobs.countRowErrors(db, job.id),
      jobs.listRowErrors(db, job.id, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
      jobs.canRollbackJob(job) ? jobs.planRollback(db, job.id) : null,
    ]);
    const data = { page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), total };
    res.render('import', {
      job, STATUS, flash: takeFlash(req), data, errors,
      refresh: jobs.ACTIVE.includes(job.status), canRollback: !!rollbackPlan && rollbackPlan.toArchive.length + rollbackPlan.toRestore.length > 0,
      rollbackUntil: jobs.rollbackDeadline(job),
    });
  });

  router.get('/imports/:id/errors.csv', withJob, async (req, res) => {
    const db = mapping.handle();
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="errores-${req.job.id}.csv"` })
      .send(buildErrorsCsv(await jobs.listRowErrors(db, req.job.id, { limit: 100000 })));
  });

  router.post('/imports/:id/preview', withJob, async (req, res) => {
    if (!csrfOk(req)) return res.status(403).render('error', { message: 'Token de formulario inválido. Recarga la página e inténtalo de nuevo.' });
    await startPreview(req, mapping.handle(), req.job.id);
    res.redirect(`/imports/${req.job.id}`);
  });

  router.post('/imports/:id/confirm', withJob, async (req, res) => {
    if (!csrfOk(req)) return res.status(403).render('error', { message: 'Token de formulario inválido. Recarga la página e inténtalo de nuevo.' });
    if (DEMO) { flash(req, { error: DEMO_MSG }); return res.redirect(`/imports/${req.job.id}`); }
    const db = mapping.handle();
    if (req.job.rows_valid < 1) { flash(req, { error: 'No hay filas válidas para importar.' }); return res.redirect(`/imports/${req.job.id}`); }
    const c = await jobs.claimJob(db, req.job.id, ['previewed'], 'queued');
    if (c.ok) spawnJob(req.job.id, 'apply');
    else flash(req, { error: c.reason === 'busy' ? 'Hay otra importación en curso. Inténtalo cuando termine.' : 'Esta importación ya no se puede confirmar.' });
    res.redirect(`/imports/${req.job.id}`);
  });

  router.post('/imports/:id/cancel', withJob, async (req, res) => {
    if (!csrfOk(req)) return res.status(403).render('error', { message: 'Token de formulario inválido. Recarga la página e inténtalo de nuevo.' });
    const db = mapping.handle();
    const r = await db.run("UPDATE import_job SET status = 'cancelled', finished_at = ? WHERE id = ? AND status IN ('uploaded','previewed')", [new Date().toISOString(), req.job.id]);
    if (r.changes) fs.rmSync(jobs.jobDir(req.job.id), { recursive: true, force: true });
    res.redirect(`/imports/${req.job.id}`);
  });

  router.get('/imports/:id/rollback', withJob, async (req, res) => {
    const db = mapping.handle();
    if (!jobs.canRollbackJob(req.job)) { flash(req, { error: 'Esta importación ya no se puede revertir.' }); return res.redirect(`/imports/${req.job.id}`); }
    res.render('import-rollback', { job: req.job, plan: await jobs.planRollback(db, req.job.id), flash: takeFlash(req), rollbackUntil: jobs.rollbackDeadline(req.job) });
  });

  router.post('/imports/:id/rollback', withJob, async (req, res) => {
    if (!csrfOk(req)) return res.status(403).render('error', { message: 'Token de formulario inválido. Recarga la página e inténtalo de nuevo.' });
    if (DEMO) { flash(req, { error: DEMO_MSG }); return res.redirect(`/imports/${req.job.id}`); }
    const db = mapping.handle();
    if (!jobs.canRollbackJob(req.job)) { flash(req, { error: 'Esta importación ya no se puede revertir.' }); return res.redirect(`/imports/${req.job.id}`); }
    const c = await jobs.claimJob(db, req.job.id, ['done', 'failed', 'rollback_partial'], 'rolling_back');
    if (c.ok) spawnJob(req.job.id, 'rollback');
    else flash(req, { error: c.reason === 'busy' ? 'Hay otra importación en curso. Inténtalo cuando termine.' : 'Esta importación ya no se puede revertir.' });
    res.redirect(`/imports/${req.job.id}`);
  });

  return router;
}

function cleanupUploaded(req) {
  for (const list of Object.values(req.files || {})) for (const f of list) fs.rmSync(f.path, { force: true });
}

module.exports = { createRouter, STATUS };
