// "Catálogo GlobalPromoItems": replace the supplier's WooCommerce CSV (the feed of the scheduled sync) from the dashboard.
// upload -> review (counts against the active file) -> confirm -> atomic replace with backup. Nothing is sent to Shopify here:
// the next scheduled sync reads the new file.
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const auth = require('./auth');
const feedUpload = require('../sync/feed-upload');
const provider = require('../sync/providers/globalpromoitems');
const exclusions = require('../sync/exclusions');

const TMP = path.join(process.env.UPLOADS_DIR || path.join('data', 'uploads'), '_tmp');
const MAX_MB = parseInt(process.env.FEED_UPLOAD_MB, 10) || 60;
const DEMO = process.env.DASHBOARD_DEMO === '1';
const DEMO_MSG = 'Modo demostración: el archivo activo no se modifica.';
const BASE = '/feeds/globalpromoitems';

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => { fs.mkdirSync(TMP, { recursive: true }); cb(null, TMP); },
    filename: (req, file, cb) => cb(null, `feed-${Date.now()}-${Math.random().toString(36).slice(2)}`), // never the client's name
  }),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1, fields: 5, parts: 6 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'file' && path.extname(file.originalname || '').toLowerCase() === '.csv') return cb(null, true);
    const err = new Error('El archivo debe ser un .csv exportado desde WooCommerce.');
    err.code = 'BAD_FILE_TYPE';
    cb(err);
  },
}).single('file');

/** The CSV as text, or an error message (binary files, zip/xlsx renamed to .csv, invalid UTF-8). */
function readCsvText(file) {
  const buf = fs.readFileSync(file);
  if (!buf.length) return { error: 'El archivo está vacío.' };
  if (buf[0] === 0x50 && buf[1] === 0x4b) return { error: 'Este archivo es un ZIP o Excel, no un CSV. Exporta el catálogo como CSV.' };
  if (buf.includes(0)) return { error: 'El archivo no es un CSV de texto.' };
  const text = buf.toString('utf8');
  if (text.includes('�')) return { error: 'El archivo no está en UTF-8. Expórtalo de nuevo como CSV UTF-8.' };
  return { text };
}

// reading the active feed takes about a second: keep the last result per file version
let activeCache = null;
function activeFeed() {
  if (process.env.GLOBALPROMOITEMS_FEED) return { file: process.env.GLOBALPROMOITEMS_FEED, forced: true, ...safeRead(process.env.GLOBALPROMOITEMS_FEED) };
  let file;
  try { file = provider.feedFile(); } catch (e) { return { file: null, rows: null, error: null }; }
  return { file, forced: false, ...safeRead(file) };
}
function safeRead(file) {
  try {
    const st = fs.statSync(file);
    const key = `${file}:${st.mtimeMs}:${st.size}`;
    if (!activeCache || activeCache.key !== key) activeCache = { key, rows: provider.readFeed(file), modified: st.mtime, size: st.size };
    return { rows: activeCache.rows, modified: activeCache.modified, size: activeCache.size, error: null };
  } catch (e) { return { rows: null, modified: null, size: null, error: e.message }; }
}

function createRouter() {
  const router = express.Router();
  const dir = provider.FEED_DIR;
  const flash = (req, f) => { req.session.flash = f; };
  const takeFlash = (req) => { const f = req.session.flash || null; req.session.flash = null; return f; };
  const csrfOk = (req) => auth.safeEqual((req.body && req.body.csrf) || '', req.session.csrf);
  const badCsrf = (res) => res.status(403).render('error', { message: 'Token de formulario inválido. Recarga la página e inténtalo de nuevo.' });
  const compare = (text) => {
    const cur = activeFeed();
    return feedUpload.analyze(text, cur.rows, exclusions.load('globalpromoitems'));
  };

  router.get(BASE, (req, res) => {
    const cur = activeFeed();
    res.render('feed', {
      flash: takeFlash(req), maxMb: MAX_MB, history: feedUpload.history(dir),
      active: { name: cur.file ? path.basename(cur.file) : null, modified: cur.modified, size: cur.size, products: cur.rows ? cur.rows.length : null, error: cur.error, forced: cur.forced },
    });
  });

  router.post(`${BASE}/upload`, (req, res, next) => {
    upload(req, res, (err) => {
      if (!err) return next();
      if (req.file) fs.rmSync(req.file.path, { force: true });
      flash(req, { error: err.code === 'LIMIT_FILE_SIZE' ? `El archivo supera el máximo de ${MAX_MB} MB.` : err.code === 'BAD_FILE_TYPE' ? err.message : 'No se pudo recibir el archivo.' });
      res.redirect(BASE);
    });
  }, (req, res, next) => {
    const f = req.file;
    try {
      if (!csrfOk(req)) return badCsrf(res);
      if (!f) { flash(req, { error: 'Selecciona un archivo CSV.' }); return res.redirect(BASE); }
      const t = readCsvText(f.path);
      if (t.error) { flash(req, { error: t.error }); return res.redirect(BASE); }
      const a = compare(t.text);
      if (!a.ok) { flash(req, { error: a.error }); return res.redirect(BASE); }
      const id = feedUpload.stage(dir, f.path, { filename: f.originalname });
      res.redirect(`${BASE}/review/${id}`);
    } catch (e) { next(e); } finally { if (f) fs.rmSync(f.path, { force: true }); }
  });

  const withStaged = (req, res, next) => {
    const s = feedUpload.staged(dir, req.params.id);
    if (!s) { flash(req, { error: 'Esa carga ya no existe (se eliminan tras 24 horas). Vuelve a subir el archivo.' }); return res.redirect(BASE); }
    req.staged = s;
    next();
  };

  router.get(`${BASE}/review/:id`, withStaged, (req, res) => {
    const a = compare(fs.readFileSync(req.staged.path, 'utf8'));
    if (!a.ok) { feedUpload.discard(dir, req.staged.id); flash(req, { error: a.error }); return res.redirect(BASE); }
    res.render('feed-review', { flash: takeFlash(req), id: req.staged.id, meta: req.staged.meta, s: a.stats, demo: DEMO });
  });

  router.post(`${BASE}/confirm/:id`, withStaged, (req, res) => {
    if (!csrfOk(req)) return badCsrf(res);
    const back = `${BASE}/review/${req.staged.id}`;
    if (DEMO) { flash(req, { error: DEMO_MSG }); return res.redirect(back); }
    if (process.env.GLOBALPROMOITEMS_FEED) { flash(req, { error: 'El servidor usa un archivo fijo (GLOBALPROMOITEMS_FEED): reemplazarlo aquí no tendría efecto.' }); return res.redirect(back); }
    const a = compare(fs.readFileSync(req.staged.path, 'utf8')); // against the active file as it is now
    if (!a.ok) { flash(req, { error: a.error }); return res.redirect(back); }
    if (a.stats.needsAck && req.body.ack !== '1') { flash(req, { error: 'Marca la casilla para confirmar que entiendes que esos productos se archivarán.' }); return res.redirect(back); }
    const st = a.stats;
    feedUpload.activate(dir, req.staged.id, { products: st.products, added: st.added, removed: st.removed, changed: st.changed });
    flash(req, { ok: `Catálogo actualizado: ${st.products} productos. Se aplicará en la próxima sincronización de GlobalPromoItems.` });
    res.redirect(BASE);
  });

  router.post(`${BASE}/cancel/:id`, withStaged, (req, res) => {
    if (!csrfOk(req)) return badCsrf(res);
    feedUpload.discard(dir, req.staged.id);
    res.redirect(BASE);
  });

  return router;
}

module.exports = { createRouter };
