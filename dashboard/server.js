require('dotenv').config({ path: process.env.DOTENV_PATH || undefined });
const express = require('express');
const cookieSession = require('cookie-session');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');
const mapping = require('./mapping');
const importsRouter = require('./imports');
const feedsRouter = require('./feeds');
const fileJobs = require('../sync/file-import/jobs');

const { SESSION_SECRET, SHOPIFY_STORE_DOMAIN } = process.env;
const PORT = parseInt(process.env.DASHBOARD_PORT, 10) || 3000;
const HOST = process.env.DASHBOARD_HOST || '127.0.0.1';
const isProd = process.env.NODE_ENV === 'production';

const missingEnv = ['SESSION_SECRET', 'DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY'].filter((k) => !process.env[k]);
if (missingEnv.length) {
  console.error(`Missing ${missingEnv.join(', ')}`);
  process.exit(1);
}

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1); // behind Caddy/nginx
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'",
  });
  next();
});
app.use(express.urlencoded({ extended: false }));
app.use(cookieSession({
  name: 'sid',
  secret: SESSION_SECRET,
  maxAge: 8 * 60 * 60 * 1000,
  httpOnly: true,
  sameSite: 'strict',
  secure: isProd,
}));
app.use('/static', express.static(path.join(__dirname, 'public')));

app.locals.fmtDate = (s) => (s ? new Date(s).toLocaleString('es-CL', { hour12: false, timeZone: process.env.DASHBOARD_TZ || 'America/Santiago' }) : '—');
app.locals.duration = (a, b) => {
  if (!a || !b) return '—';
  const s = Math.round((new Date(b) - new Date(a)) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
};
app.locals.runStatus = (r) => {
  if (!r) return { label: '—', cls: '' };
  if (!r.finished_at) return { label: 'en curso / interrumpida', cls: 'warn' };
  if (r.note && /abort/i.test(r.note)) return { label: 'abortada', cls: 'bad' };
  if (r.failed > 0) return { label: 'con errores', cls: 'warn' };
  return { label: 'correcta', cls: 'ok' };
};

// Display-only translations (DB / filter values stay in English).
const T = {
  mode: { apply: 'Ejecución real', 'dry-run': 'Simulación', rollback: 'Reversión' },
  status: { pending: 'pendiente', synced: 'sincronizado', failed: 'con error', archived: 'archivado', deleted: 'eliminado' },
  action: { create: 'creación', created: 'creado', update: 'actualización', updated: 'actualizado', archive: 'archivado', archived: 'archivado',
    delete: 'eliminación', deleted: 'eliminado', remove: 'baja', failed: 'fallido', missing: 'ausente',
    rollback_archive: 'reversión: archivado', rollback_restore: 'reversión: restaurado' },
};
app.locals.tMode = (m) => T.mode[m] || m;
app.locals.tStatus = (v) => T.status[v] || v;
app.locals.tAction = (a) => {
  const sim = /^would_/.test(a);
  const base = String(a).replace(/^would_/, '');
  return (sim ? 'simulado: ' : '') + (T.action[base] || base);
};
app.locals.tNote = (n) => {
  if (!n) return '';
  if (n === 'removals skipped by feed-size guard') return 'Bajas omitidas por la protección de tamaño del feed.';
  const m = /^aborted: (.*)$/s.exec(n);
  if (!m) return n;
  const reason = m[1].startsWith('Provider feed is empty') ? 'el feed del proveedor está vacío; no se modificó nada.'
    : (/^feed returned (\d+) products \(ratio ([\d.]+) < min ([\d.]+)\)/.exec(m[1]) || []).length
      ? m[1].replace(/^feed returned (\d+) products \(ratio ([\d.]+) < min ([\d.]+)\); skipping removals and writes/, 'el feed trajo $1 productos (proporción $2 < mínimo $3); se omitieron bajas y escrituras.')
      : m[1];
  return 'Abortada: ' + reason;
};
app.locals.adminUrl = (gid) => {
  const id = gid && String(gid).split('/').pop();
  return id && SHOPIFY_STORE_DOMAIN ? `https://${SHOPIFY_STORE_DOMAIN}/admin/products/${id}` : null;
};

// --- auth routes
app.get('/login', (req, res) => res.render('login', { error: null }));
app.post('/login', async (req, res) => {
  const ip = req.ip;
  if (auth.isLimited(ip)) return res.status(429).render('login', { error: 'Demasiados intentos. Inténtalo de nuevo más tarde.' });
  const { email = '', password = '' } = req.body || {};
  let result;
  try {
    result = await auth.signIn(String(email).trim(), String(password));
  } catch (e) {
    console.error(e.message);
    return res.status(503).render('login', { error: 'No se pudo verificar el acceso. Inténtalo de nuevo.' });
  }
  if (result.user) {
    auth.clearFails(ip);
    req.session = { user: result.user };
    return res.redirect('/');
  }
  auth.recordFail(ip);
  return res.status(401).render('login', { error: 'Credenciales inválidas.' });
});
app.post('/logout', (req, res) => { req.session = null; res.redirect('/login'); });

app.get('/healthz', (req, res) => res.send('ok'));

// --- protected pages
app.use(auth.requireAuth);

// CSRF: one random token per session, required on every state-changing form (SameSite=strict is the second layer).
app.use((req, res, next) => {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrf = req.session.csrf;
  res.locals.path = req.path; // highlights the current section in the menu
  next();
});

app.use(importsRouter.createRouter()); // /imports (upload, preview, confirm, rollback)
app.use(feedsRouter.createRouter()); // /feeds/globalpromoitems (replace the supplier CSV)

app.get('/', async (req, res) => {
  const [providers, trend, counts, unmapped] = await Promise.all([db.overview(), db.trend(), db.statusCounts(), db.unmappedCounts()]);
  res.render('overview', { providers, trend, counts, unmapped });
});

app.get('/categories', async (req, res) => {
  const providers = await db.categoryProviders();
  const provider = providers.includes(req.query.provider) ? req.query.provider : providers[0];
  const show = ['unmapped', 'mapped', 'ignored', 'all'].includes(req.query.show) ? req.query.show : 'unmapped';
  const search = String(req.query.search || '').slice(0, 100);
  const flash = req.session.flash || null;
  req.session.flash = null;
  res.render('categories', {
    providers, provider, show, search, flash, maxLabel: mapping.MAX_LABEL,
    data: provider ? await db.categories({ provider, show, search, page: req.query.page }) : { rows: [], total: 0, page: 1, pages: 1 },
    unmapped: await db.unmappedCounts(), labels: await db.labels(),
  });
});

app.post('/categories/save', async (req, res) => {
  const b = req.body;
  if (!auth.safeEqual(b.csrf || '', req.session.csrf)) return res.status(403).render('error', { message: 'Token de formulario inválido. Recarga la página e inténtalo de nuevo.' });
  const err = await mapping.save({ provider: String(b.provider || ''), categoryName: String(b.category_name || ''), label: b.label, ignore: b.action === 'ignore' });
  req.session.flash = err ? { error: err } : { ok: 'Guardado. Se aplicará a los productos en la próxima sincronización.' };
  const qs = new URLSearchParams({ provider: String(b.provider || ''), show: String(b.show || ''), search: String(b.search || ''), page: String(b.page || '1') });
  res.redirect(`/categories?${qs}`);
});

app.get('/runs', async (req, res) => {
  const { provider = '', mode = '', page } = req.query;
  res.render('runs', { data: await db.runs({ provider, mode, page }), provider, mode, providers: (await db.overview()).map((p) => p.provider) });
});

app.get('/runs/:id', async (req, res) => {
  const run = await db.run(req.params.id);
  if (!run) return res.status(404).render('error', { message: 'Ejecución no encontrada' });
  const { all, action = '', page } = req.query;
  const failedOnly = all !== '1';
  res.render('run', { run, failedOnly, action, ev: await db.events(run.run_id, { failedOnly, action, page }) });
});

app.get('/products', async (req, res) => {
  const { provider = '', status = '', search = '', page } = req.query;
  res.render('products', {
    data: await db.products({ provider, status, search, page }), provider, status, search,
    providers: (await db.overview()).map((p) => p.provider),
  });
});

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error(err);
  res.status(500).render('error', { message: err && err.isDatabaseError ? 'No se pudo consultar la base de datos. Inténtalo de nuevo.' : 'Error interno' });
});

// jobs whose process died while the dashboard was down
fileJobs.failStaleJobs(mapping.handle()).catch((e) => console.error(`database not reachable: ${e.message}`));
app.listen(PORT, HOST, () => console.log(`dashboard on http://${HOST}:${PORT}`));
