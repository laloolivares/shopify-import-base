// Fills a SEPARATE demo DB with fake data for previewing the dashboard.
// Usage: node dashboard/seed-demo.js [file]   (default data/databases/demo.sqlite3)
// Then:  SYNC_DB=<file> DASHBOARD_USER=demo DASHBOARD_PASSWORD_HASH="$(node dashboard/hash-password.js demo)" SESSION_SECRET=x node dashboard/server.js
const fs = require('fs');
const path = require('path');
const { openState } = require('../sync/state');

const file = process.argv[2] || path.join('data', 'databases', 'demo.sqlite3');
if (/sync\.sqlite3$/.test(file)) { console.error('Refusing to seed the real DB'); process.exit(1); }
for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });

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

const s = openState(file);
const db = s.db;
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
s.close();
console.log(`Demo DB written to ${file}`);
