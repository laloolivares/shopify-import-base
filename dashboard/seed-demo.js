// Fills a SEPARATE demo schema with fake data for previewing the dashboard. Local database only.
// Usage: node dashboard/seed-demo.js [schema]   (default "demo")
// Then:  DB_SCHEMA=demo DASHBOARD_DEMO=1 npm run dashboard
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { openDb } = require('../sync/pg');

const schema = process.argv[2] || 'demo';
if (schema === 'sync') { console.error('Refusing to seed the real schema'); process.exit(1); }
if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL || 'postgres://unset').hostname)) {
  console.error('The demo data only goes into a local database'); process.exit(1);
}

// deterministic PRNG so the preview is the same every time
let seed = 42;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[int(0, arr.length - 1)];

const providers = { zecat: 900, promoimport: 600, stocksur: 450, globalpromoitems: 120 };
const nouns = ['polera', 'taza', 'mochila', 'botella', 'libreta', 'lapiz', 'gorro', 'power-bank', 'llavero', 'paraguas'];
const adjs = ['clasica', 'premium', 'eco', 'termica', 'deportiva', 'compacta', 'bambu', 'metalica'];
const errors = [
  'Variant SKU "{sku}" already exists on another product',
  'Image download failed (HTTP 404): https://cdn.supplier.example/img/{sku}.jpg',
  'Throttled: max cost exceeded after 5 retries',
  'Title is too long (maximum is 255 characters)',
  'Invalid price "-1" for variant {sku}',
  'Option values must be unique within a product',
];
const startAt = (daysAgo, hour, min) => {
  const d = new Date(); d.setDate(d.getDate() - daysAgo); d.setHours(hour, min, int(0, 59), 0); return d;
};
const hours = { zecat: [2, 0], promoimport: [2, 30], stocksur: [3, 0], globalpromoitems: [3, 30] };

const labelPool = ['Botellas y Mug', 'Cooler', 'Deporte y Tiempo Libre', 'Ecológico', 'Lápices', 'Oficina', 'Tecnología', 'Textil', 'Viaje y Ocio', 'Ofertas y Liquidación'];
const categoryPool = {
  zecat: ['Belleza y Salud', 'Vasos', 'Mugs y botellas', 'Drinkware', 'Coolers y luncheras', 'Tiempo Libre', 'Deporte', 'Ecológico', 'Tecnología', 'Bolsos y mochilas', 'Paraguas', 'Llaveros', 'Libretas y cuadernos', 'Gorros y gorras', 'Herramientas', 'Hogar'],
  promoimport: ['Escritura', 'Termos', 'Bolsas ecológicas', 'Powerbank', 'Audífonos', 'Relojes', 'Textil / Poleras', 'Calendarios', 'Antiestrés', 'Mochilas', 'Picnic', 'Navidad'],
  stocksur: ['Escrituras Metálicas', 'Escrituras Plásticas y otros', 'Reingresos Super Esperados', 'Nivel Ejecutivo', 'Multiuso', 'Precios Mejorados', 'Cuidado personal', 'Agendas'],
  globalpromoitems: ['Bebidas', 'Oficina', 'Tecnología', 'Verano', 'Kits', 'Premium'],
};

const writes = []; // [sql, params], run at the end
const statement = (sql) => ({ run: (...args) => writes.push([sql, args.length === 1 && typeof args[0] === 'object' && args[0] !== null ? args[0] : args]) });
const db = { prepare: statement, transaction: (fn) => fn };
const insRun = db.prepare(`INSERT INTO sync_run (run_id, provider, mode, started_at, finished_at, created, updated, unchanged, archived, deleted, failed, note)
  VALUES (@run_id, @provider, @mode, @started_at, @finished_at, @created, @updated, @unchanged, @archived, @deleted, @failed, @note)`);
const insEvent = db.prepare('INSERT INTO sync_event (run_id, provider_product_id, action, ok, error, cost, ts) VALUES (?, ?, ?, ?, ?, ?, ?)');
const insSeen = db.prepare('INSERT INTO category_seen (provider, category_name, product_count, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)');
const insMap = db.prepare('INSERT INTO category_map (provider, category_name, label, ignored, updated_at) VALUES (?, ?, ?, ?, ?)');
const insProduct =db.prepare(`INSERT INTO product_sync (provider, provider_product_id, handle, shopify_product_gid, status, missing_count, last_synced_at, last_seen_at, last_error)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

db.transaction(() => {
  for (const [provider, total] of Object.entries(providers)) {
    const [h, m] = hours[provider];
    // products
    const ids = [];
    for (let i = 1; i <= total; i++) {
      const id = `${provider.slice(0, 3).toUpperCase()}-${1000 + i}`;
      ids.push(id);
      const r = rnd();
      const status = r < 0.93 ? 'synced' : r < 0.97 ? 'failed' : r < 0.99 ? 'archived' : 'pending';
      const handle = `${pick(nouns)}-${pick(adjs)}-${id.toLowerCase()}`;
      const seen = startAt(int(0, 2), h, m).toISOString();
      insProduct.run(provider, id, handle, `gid://shopify/Product/${8000000000 + i * 17}`, status,
        status === 'archived' ? 3 : 0, seen, seen,
        status === 'failed' ? pick(errors).replace('{sku}', id) : null);
    }
    // supplier categories: ~70% already mapped to a label, a couple ignored, the rest still to map
    const cats = (categoryPool[provider] || []);
    cats.forEach((name, i) => {
      const count = int(3, Math.round(total / 6));
      insSeen.run(provider, name, count, startAt(20, 2, 0).toISOString(), startAt(0, h, m).toISOString());
      if (i % 10 === 4) insMap.run(provider, name, null, 1, startAt(10, 12, 0).toISOString());
      else if (i % 10 < 7) insMap.run(provider, name, labelPool[(i * 3 + provider.length) % labelPool.length], 0, startAt(10, 12, 0).toISOString());
    });
    // 20 nightly runs (oldest first), plus a couple of dry-runs
    for (let day = 20; day >= 0; day--) {
      const first = day === 20;
      const aborted = provider === 'stocksur' && day === 7;
      const crashed = provider === 'promoimport' && day === 11;
      const dry = day === 14 || (provider === 'zecat' && day === 0);
      const failed = aborted || crashed ? 0 : (rnd() < 0.35 ? int(1, 12) : 0);
      const created = first ? total : aborted || crashed ? 0 : int(0, 8);
      const updated = aborted || crashed ? 0 : first ? 0 : int(5, Math.round(total * 0.15));
      const archived = !aborted && rnd() < 0.15 ? int(1, 3) : 0;
      const unchanged = aborted || crashed ? 0 : Math.max(0, total - created - updated - failed);
      const start = startAt(day, h, m);
      const dur = int(40, 420) * 1000 * (first ? 6 : 1);
      const run_id = `${provider}-${start.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${dry ? 'dry' : 'run'}`;
      insRun.run({
        run_id, provider, mode: dry ? 'dry-run' : 'apply',
        started_at: start.toISOString(),
        finished_at: crashed ? null : new Date(start.getTime() + dur).toISOString(),
        created, updated, unchanged, archived, deleted: 0, failed,
        note: aborted ? 'aborted: feed returned 112 products (ratio 0.25 < min 0.5); skipping removals and writes' : null,
      });
      // events: a sample of actions plus every failure
      const mk = (action, ok, err) => insEvent.run(run_id, pick(ids), dry ? `would_${action}` : action, ok ? 1 : 0, err, int(10, 60),
        new Date(start.getTime() + int(1, Math.max(2, dur / 1000)) * 1000).toISOString());
      for (let i = 0; i < Math.min(created, 15); i++) mk('created', true, null);
      for (let i = 0; i < Math.min(updated, 25); i++) mk('updated', true, null);
      for (let i = 0; i < archived; i++) mk('archived', true, null);
      for (let i = 0; i < failed; i++) mk('failed', false, pick(errors).replace('{sku}', pick(ids)));
    }
  }
})();
// --- file imports (fake): one finished (can be rolled back), one waiting for confirmation, one already rolled back
const iso = (daysAgo, h = 11, m = 0) => startAt(daysAgo, h, m).toISOString();
const insJob = db.prepare(`INSERT INTO import_job (id, created_at, filename, status, rows_total, rows_valid, rows_invalid, preview_created, preview_updated,
  preview_unchanged, preview_unmapped, has_images_zip, warnings, run_id, rollback_run_id, finished_at, progress_done, progress_total)
  VALUES (@id, @created_at, @filename, @status, @rows_total, @rows_valid, @rows_invalid, @pc, @pu, @pn, @pm, @zip, @warnings, @run_id, @rb, @finished_at, @done, @total)`);
const insErr = db.prepare('INSERT INTO import_row_error (job_id, row_number, column_name, message) VALUES (?, ?, ?, ?)');
const insItem = db.prepare(`INSERT INTO import_job_item (job_id, provider_product_id, action, shopify_gid, applied_at, prev_input_json, prev_content_hash, prev_images_hash, prev_status, rolled_back)
  VALUES (?, ?, ?, ?, ?, ?, 'h', 'i', 'synced', ?)`);
const demoRun = (runId, mode, daysAgo, c, u, f) => {
  insRun.run({ run_id: runId, provider: 'fileimport', mode, started_at: iso(daysAgo), finished_at: iso(daysAgo, 11, 4), created: c, updated: u, unchanged: 0, archived: mode === 'rollback' ? c : 0, deleted: 0, failed: f, note: null });
  for (let i = 0; i < c + u; i++) insEvent.run(runId, `VER-${100 + i}`, mode === 'rollback' ? (i < c ? 'rollback_archive' : 'rollback_restore') : (i < c ? 'created' : 'updated'), 1, null, 20, iso(daysAgo, 11, 2));
  if (f) insEvent.run(runId, 'VER-999', 'created', 0, 'Image download failed (HTTP 404): https://cdn.supplier.example/img/VER-999.jpg', null, iso(daysAgo, 11, 3));
};
db.transaction(() => {
  demoRun('fileimport-demo-apply-1', 'apply', 2, 12, 6, 1);
  insJob.run({ id: 'a1b2c3d4e5f60001', created_at: iso(2), filename: 'catalogo-verano.xlsx', status: 'done', rows_total: 20, rows_valid: 19, rows_invalid: 1, pc: 12, pu: 6, pn: 1, pm: 2, zip: 1,
    warnings: JSON.stringify(['3 imagen(es) del ZIP no se usan en ninguna fila: sombrero.jpg, gorro.jpg, cinta.png']), run_id: 'fileimport-demo-apply-1', rb: null, finished_at: iso(2, 11, 5), done: 19, total: 19 });
  insErr.run('a1b2c3d4e5f60001', 14, 'precio', 'Precio inválido: "consultar". Usa solo números (ej. 12990).');
  for (let i = 0; i < 18; i++) insItem.run('a1b2c3d4e5f60001', `VER-${100 + i}`, i < 12 ? 'create' : 'update', `gid://shopify/Product/${9000000000 + i}`, iso(2, 11, 3), i < 12 ? null : '{"title":"Anterior"}', 0);

  insJob.run({ id: 'a1b2c3d4e5f60002', created_at: iso(0, 9, 30), filename: 'nuevos-productos.csv', status: 'previewed', rows_total: 40, rows_valid: 37, rows_invalid: 3, pc: 30, pu: 7, pn: 0, pm: 3, zip: 0,
    warnings: JSON.stringify(['Columnas ignoradas: color.']), run_id: null, rb: null, finished_at: null, done: 0, total: 0 });
  insErr.run('a1b2c3d4e5f60002', 5, 'sku', 'El SKU es obligatorio.');
  insErr.run('a1b2c3d4e5f60002', 12, 'stock', 'Stock inválido: "1,5". Debe ser un número entero (ej. 100).');
  insErr.run('a1b2c3d4e5f60002', 33, 'imagenes', 'URL de imagen inválida: "http//mal.cl/x.jpg".');

  demoRun('fileimport-demo-apply-0', 'apply', 6, 8, 0, 0);
  demoRun('fileimport-demo-rollback-0', 'rollback', 5, 8, 0, 0);
  insJob.run({ id: 'a1b2c3d4e5f60000', created_at: iso(6), filename: 'prueba-inicial.csv', status: 'rolled_back', rows_total: 8, rows_valid: 8, rows_invalid: 0, pc: 8, pu: 0, pn: 0, pm: 0, zip: 0,
    warnings: '[]', run_id: 'fileimport-demo-apply-0', rb: 'fileimport-demo-rollback-0', finished_at: iso(5, 11, 5), done: 8, total: 8 });
})();
async function main() {
  const pg = openDb({ schema });
  try {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '20261221000000_sync_schema.sql'), 'utf8')
      .replace('create schema if not exists sync;', `drop schema if exists ${schema} cascade; create schema ${schema};`)
      .replace('set local search_path to sync;', `set local search_path to ${schema};`);
    await pg.tx(async (tx) => {
      await tx.run(sql);
      for (const [text, params] of writes) await tx.run(text, params);
    });
  } finally {
    await pg.close();
  }
  console.log(`Demo data written to schema "${schema}"`);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
