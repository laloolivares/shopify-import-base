// End-to-end: upload -> preview -> apply -> additive re-run -> rollback, against an in-memory fake Shopify.
const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir, PNG, buildZip, fakeShopify, okFetch } = require('./helpers');
const { useTestSchema } = require('./db-helper');
useTestSchema();

const work = tmpDir('fi-flow-');
process.env.UPLOADS_DIR = path.join(work, 'uploads');
process.env.ROLLBACK_MEDIA_DIR = path.join(work, 'rollback-media');
process.env.SHOPIFY_LOCATION_ID = '77';
process.chdir(work); // run logs go to ./data/<provider>/runs

const { openState } = require('../sync/state');
const { runSync } = require('../sync/engine');
const { createAdapter } = require('../sync/providers/fileimport');
const jobs = require('../sync/file-import/jobs');
const { createMediaBackup, rollbackMediaDir } = require('../sync/file-import/media-backup');
const { runRollback } = require('../sync/file-import/rollback');

const csv = (rows) => Buffer.from(['sku;nombre;precio;stock;descripcion;categorias;imagenes', ...rows].join('\n'));
const zipFile = (entries) => { const p = path.join(work, `z-${Math.random().toString(36).slice(2)}.zip`); fs.writeFileSync(p, buildZip(entries)); return p; };
let shop;
before(() => { shop = fakeShopify(); });
// products are found by the SKU of their first variant (handles are slugified: "p-1-taza")
const bySku = (sku) => [...shop.products.values()].find((p) => p.input.variants[0].sku.startsWith(`imp-${sku}-`));

async function upload(db, rows, zipPath) {
  const r = await jobs.createJobFromUpload(db, { filename: 'p.csv', buffer: csv(rows), zipPath });
  assert.ok(r.ok, r.error);
  return r.job;
}

/** Runs a job like sync-fileimport.js does (preview or apply). */
async function runJob(db, job, { apply, backupFetch = null, client = shop }) {
  const { rows, imagesDir, imageNames } = jobs.loadJobRows(job.id);
  const adapter = createAdapter({ rows, imagesDir: job.has_images_zip ? imagesDir : null, imageNames, fetchImpl: okFetch,
    backupMedia: backupFetch ? createMediaBackup({ jobId: job.id, fetchImpl: backupFetch }) : null });
  return runSync(adapter, {
    apply, quiet: true, client,
    onRunStart: async (runId) => { if (apply) await jobs.updateJob(db, job.id, { run_id: runId, status: 'running' }); },
    onItem: (item) => jobs.recordItem(db, job.id, item),
  }).then(async (res) => { if (apply) await jobs.updateJob(db, job.id, { status: 'done', finished_at: new Date().toISOString() }); return res; });
}

test('upload with errors: valid rows are kept, invalid ones listed with row numbers', async () => {
  const state = openState();
  const job = await upload(state.db, ['A1;Taza;1990;10;;Textil;a.png', 'A2;;1990;10;;;', 'A3;Vaso;1990;10;;;nope.png'], zipFile([{ name: 'a.png', data: PNG }, { name: 'sobra.png', data: Buffer.concat([PNG, Buffer.from('2')]) }]));
  assert.strictEqual(job.rows_total, 3);
  assert.strictEqual(job.rows_valid, 1);
  assert.strictEqual(job.rows_invalid, 2);
  assert.deepStrictEqual((await jobs.listRowErrors(state.db, job.id)).map((e) => e.row_number), [3, 4]);
  assert.match(job.warnings[0], /no se usan/);
  await state.close();
});

test('upload refuses a file missing required columns, without creating a job', async () => {
  const state = openState();
  const r = await jobs.createJobFromUpload(state.db, { filename: 'x.csv', buffer: Buffer.from('sku;nombre\nA;B\n') });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /precio, stock/);
  await state.close();
});

test('stale running jobs are failed; only one job can be active', async () => {
  const state = openState();
  const { db } = state;
  await db.run("INSERT INTO import_job (id, created_at, filename, status, heartbeat_at) VALUES ('aaaaaaaaaaaaaaaa', ?, 'x', 'running', ?)", [new Date().toISOString(), new Date().toISOString()]);
  assert.strictEqual((await jobs.activeJob(db)).id, 'aaaaaaaaaaaaaaaa');
  await db.run("INSERT INTO import_job (id, created_at, filename, status) VALUES ('bbbbbbbbbbbbbbbb', ?, 'y', 'previewed')", [new Date().toISOString()]);
  assert.strictEqual((await jobs.claimJob(db, 'bbbbbbbbbbbbbbbb', ['previewed'], 'queued')).reason, 'busy');
  await db.run("UPDATE import_job SET heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE id = 'aaaaaaaaaaaaaaaa'");
  assert.strictEqual((await jobs.activeJob(db)), null);
  assert.strictEqual((await jobs.getJob(db, 'aaaaaaaaaaaaaaaa')).status, 'failed');
  assert.deepStrictEqual((await jobs.claimJob(db, 'bbbbbbbbbbbbbbbb', ['previewed'], 'queued')), { ok: true });
  await state.close();
});

test('full flow: preview -> apply (staged image upload) -> additive re-run -> guarded rollback', async () => {
  const state = openState();
  const db = state.db;
  await db.run('DELETE FROM import_job');
  await db.run('DELETE FROM product_sync');
  const img = zipFile([{ name: 'a.png', data: PNG }]);

  // --- job 1: three products, one with an uploaded image
  const j1 = await upload(db, ['P1;Taza;1000;10;;Textil;a.png', 'P2;Vaso;2000;20;;Textil;', 'P3;Plato;3000;30;;;'], img);
  const prev1 = await runJob(db, j1, { apply: false });
  assert.deepStrictEqual([prev1.totals.created, prev1.totals.updated, prev1.totals.unchanged], [3, 0, 0]);
  assert.strictEqual(shop.calls.length, 0, 'preview must not call Shopify');
  assert.deepStrictEqual(prev1.unmapped.map(([n]) => n), ['Textil']);

  await runJob(db, j1, { apply: true });
  assert.strictEqual(shop.products.size, 3);
  assert.strictEqual(shop.calls.filter((c) => c === 'syncStagedUploads').length, 1);
  const p1 = bySku('P1');
  assert.match(p1.input.files[0].originalSource, /^https:\/\/staged\.example\//, 'local image became a Shopify-hosted url');
  assert.deepStrictEqual(p1.input.tags, ['Otros'], 'unmapped category falls back to Otros');
  assert.strictEqual((await db.get("SELECT COUNT(*) n FROM import_job_item WHERE job_id = ? AND action = 'create'", [j1.id])).n, 3);

  // --- job 2: only P1 listed (price change); same ZIP -> image must not be re-uploaded; P2/P3 untouched
  const j2 = await upload(db, ['P1;Taza;1500;10;;Textil;a.png'], img);
  const prev2 = await runJob(db, j2, { apply: false });
  assert.deepStrictEqual([prev2.totals.created, prev2.totals.updated], [0, 1]);
  const stagedBefore = shop.calls.filter((c) => c === 'syncStagedUploads').length;
  await runJob(db, j2, { apply: true });
  assert.strictEqual(shop.calls.filter((c) => c === 'syncStagedUploads').length, stagedBefore, 'unchanged image is not uploaded again');
  assert.strictEqual((await db.get("SELECT COUNT(*) n FROM product_sync WHERE status = 'synced'")).n, 3, 'additive: nothing archived');
  assert.ok([...shop.products.values()].every((p) => p.status !== 'ARCHIVED'));
  assert.strictEqual(bySku('P1').input.variants[0].price, '1500');

  // --- job 1 can no longer be undone for P1 (job 2 touched it afterwards)
  const plan = (await jobs.planRollback(db, j1.id));
  assert.deepStrictEqual(plan.skipped.map((s) => s.item.provider_product_id), ['P1']);
  assert.match(plan.skipped[0].reason, /posterior/);
  assert.deepStrictEqual(plan.toArchive.map((i) => i.provider_product_id).sort(), ['P2', 'P3']);

  // --- undo job 2: P1 gets its old price back
  const r2 = await runRollback({ state, client: shop, jobId: j2.id });
  assert.deepStrictEqual([r2.totals.updated, r2.totals.failed, r2.remaining], [1, 0, 0]);
  const p1b = bySku('P1');
  assert.strictEqual(p1b.input.variants[0].price, '1000');
  assert.strictEqual((await db.get("SELECT content_hash FROM product_sync WHERE provider_product_id = 'P1'")).content_hash, (await db.get("SELECT prev_content_hash h FROM import_job_item WHERE job_id = ?", [j2.id])).h);

  // --- now job 1 is the latest again: undo archives the three created products; running it twice is harmless
  const r1 = await runRollback({ state, client: shop, jobId: j1.id });
  assert.deepStrictEqual([r1.totals.archived, r1.totals.failed, r1.remaining], [3, 0, 0]);
  assert.ok([...shop.products.values()].every((p) => p.status === 'ARCHIVED'));
  assert.strictEqual((await db.get("SELECT status FROM product_sync WHERE provider_product_id = 'P2'")).status, 'archived');
  const again = await runRollback({ state, client: shop, jobId: j1.id });
  assert.deepStrictEqual([again.totals.archived, again.totals.updated], [0, 0]);

  // --- re-importing the same file brings them back (engine treats archived as needing an update)
  const j3 = await upload(db, ['P2;Vaso;2000;20;;Textil;'], null);
  const prev3 = await runJob(db, j3, { apply: true });
  assert.strictEqual(prev3.totals.updated, 1);
  assert.strictEqual(bySku('P2').status, 'ACTIVE');
  await state.close();
});

test('updating images snapshots the current media so rollback restores them', async () => {
  const state = openState();
  const db = state.db;
  const a = await upload(db, ['Q1;Jarro;1000;10;;;https://x.cl/old.jpg'], null);
  await runJob(db, a, { apply: true });
  const b = await upload(db, ['Q1;Jarro;1000;10;;;https://x.cl/new.jpg'], null);
  await runJob(db, b, { apply: true });
  const q1 = () => bySku('Q1');
  assert.match(q1().media[0].url, /new\.jpg$/);
  const item = await db.get('SELECT prev_media_json FROM import_job_item WHERE job_id = ?', [b.id]);
  assert.match(JSON.parse(item.prev_media_json)[0].url, /old\.jpg$/);
  await runRollback({ state, client: shop, jobId: b.id });
  assert.match(q1().media[0].url, /old\.jpg$/);
  await state.close();
});

test('replaced images are copied first, because Shopify deletes the old files; rollback re-uploads the copy', async () => {
  const state = openState();
  const db = state.db;
  const a = await upload(db, ['Q2;Vaso;1000;10;;;https://x.cl/old2.jpg'], null);
  await runJob(db, a, { apply: true });
  const png = async () => ({ ok: true, status: 200, arrayBuffer: async () => PNG });
  const b = await upload(db, ['Q2;Vaso;1000;10;;;https://x.cl/new2.jpg'], null);
  await runJob(db, b, { apply: true, backupFetch: png });
  const saved = JSON.parse((await db.get('SELECT prev_media_json FROM import_job_item WHERE job_id = ?', [b.id])).prev_media_json)[0];
  assert.match(saved.sha256, /^[0-9a-f]{64}$/);
  assert.ok(fs.existsSync(path.join(rollbackMediaDir(b.id), `${saved.sha256}.${saved.ext}`)));
  await runRollback({ state, client: shop, jobId: b.id, fetchImpl: okFetch });
  assert.match(bySku('Q2').media[0].url, /old2\.png$/, 'restored (original file name kept) from our copy via a staged upload, not the dead CDN url');
  await state.close();
});

test('a failed image download does not block the update; rollback then reports the images as unavailable', async () => {
  const media = await createMediaBackup({ jobId: 'cccccccccccccccc', fetchImpl: async () => ({ ok: false, status: 404 }) })([{ url: 'https://cdn.shopify.com/a.png', alt: 'x' }]);
  assert.deepStrictEqual(media, [{ url: 'https://cdn.shopify.com/a.png', alt: 'x' }]);
  const notImage = await createMediaBackup({ jobId: 'cccccccccccccccc', fetchImpl: async () => ({ ok: true, arrayBuffer: async () => Buffer.from('<html>') }) })([{ url: 'https://cdn.shopify.com/a.png', alt: '' }]);
  assert.strictEqual(notImage[0].sha256, undefined);
});

test('the daily variant creation limit stops the run cleanly: nothing is marked failed and the rest stays pending', async () => {
  const state = openState();
  const db = state.db;
  const j = await upload(db, ['V1;A;1000;1;;;', 'V2;B;1000;1;;;', 'V3;C;1000;1;;;'], null);
  let sets = 0;
  const limited = { async request(q, v) {
    if (/syncProductSet/.test(q) && ++sets === 2) {
      const e = new Error('Shopify request failed: GraphQL Client: An error occurred while fetching from the API.');
      e.details = [{ message: 'Daily variant creation limit reached. Please try again later.' }];
      throw e;
    }
    return shop.request(q, v);
  } };
  const r = await runJob(db, j, { apply: true, client: limited });
  assert.strictEqual(r.totals.created, 1);
  assert.strictEqual(r.totals.failed, 0);
  assert.match(r.note, /daily variant creation limit.*2 product\(s\) still pending/);
  assert.ok(bySku('V1') && !bySku('V2') && !bySku('V3'));
  assert.strictEqual((await state.loadProvider('fileimport')).has('V2'), false, 'the stopped product is not recorded as failed');
  // tomorrow: the same file picks up where it stopped
  const j2 = await upload(db, ['V1;A;1000;1;;;', 'V2;B;1000;1;;;', 'V3;C;1000;1;;;'], null);
  const r2 = await runJob(db, j2, { apply: true });
  assert.deepStrictEqual([r2.totals.created, r2.totals.unchanged, r2.totals.failed], [2, 1, 0]);
  await state.close();
});

test('excluded provider ids are skipped by the sync (never created)', async () => {
  const state = openState();
  const db = state.db;
  process.env.EXCLUSIONS_FILE = path.join(work, 'excl.json');
  fs.writeFileSync(process.env.EXCLUSIONS_FILE, JSON.stringify({ fileimport: { X2: 'test' } }));
  const j = await upload(db, ['X1;Uno;1000;1;;;', 'X2;Dos;1000;1;;;'], null);
  const r = await runJob(db, j, { apply: true });
  delete process.env.EXCLUSIONS_FILE;
  assert.strictEqual(r.totals.created, 1);
  assert.ok(bySku('X1') && !bySku('X2'));
  await state.close();
});

test('a product whose handle changes is updated with redirectNewHandle; unchanged handles are not', async () => {
  const state = openState();
  const db = state.db;
  const j1 = await upload(db, ['H1;Taza;1000;1;;;', 'H2;Vaso;1000;1;;;'], null);
  await runJob(db, j1, { apply: true });
  assert.ok(!bySku('H1').input.redirectNewHandle, 'a new product has nothing to redirect');
  const j2 = await upload(db, ['H1;Taza grande;1000;1;;;', 'H2;Vaso;1500;1;;;'], null);
  await runJob(db, j2, { apply: true });
  assert.strictEqual(bySku('H1').input.redirectNewHandle, true);
  assert.ok(!bySku('H2').input.redirectNewHandle, 'same handle, only the price changed');
  await state.close();
});

test('rollback failures are per product and leave the job retryable', async () => {
  const state = openState();
  const db = state.db;
  const j = await upload(db, ['R1;Uno;1;1;;;', 'R2;Dos;1;1;;;'], null);
  await runJob(db, j, { apply: true });
  const flaky = { ...shop, request: async (q, v) => { if (q.includes('syncProductStatus') && v.product.id === [...shop.products.keys()].pop()) throw new Error('network down'); return shop.request(q, v); } };
  const r = await runRollback({ state, client: flaky, jobId: j.id });
  assert.deepStrictEqual([r.totals.archived, r.totals.failed, r.remaining], [1, 1, 1]);
  const retry = await runRollback({ state, client: shop, jobId: j.id });
  assert.deepStrictEqual([retry.totals.archived, retry.remaining], [1, 0]);
  await state.close();
});

test('canRollbackJob: only applied jobs inside the retention window', () => {
  const recent = { status: 'done', run_id: 'r', finished_at: new Date().toISOString() };
  assert.ok(jobs.canRollbackJob(recent));
  assert.ok(jobs.canRollbackJob({ ...recent, status: 'failed' }), 'a crashed apply may have changed products');
  assert.ok(!jobs.canRollbackJob({ ...recent, status: 'previewed' }));
  assert.ok(!jobs.canRollbackJob({ ...recent, run_id: null }), 'previews never ran');
  assert.ok(!jobs.canRollbackJob({ ...recent, finished_at: '2000-01-01T00:00:00.000Z' }), 'expired');
});
