// What is specific to Postgres: concurrency, failures of the remote database, and the app's restricted role.
const { test } = require('node:test');
const assert = require('node:assert');
const { useTestSchema } = require('./db-helper');
const { tmpDir, fakeShopify } = require('./helpers');
useTestSchema();
process.chdir(tmpDir('db-')); // run logs go to ./data/<provider>/runs

const { openDb, prepare } = require('../sync/pg');
const { openState } = require('../sync/state');
const { runSync } = require('../sync/engine');
const jobs = require('../sync/file-import/jobs');
const { importDecisions } = require('../sync/import-legacy-categories');

const product = (id) => ({ providerId: id, handle: `p-${id}`, input: { title: id, handle: `p-${id}`, variants: [{ sku: `zz-${id}-00`, price: '1' }] } });

test('placeholders: positional and named', () => {
  assert.deepStrictEqual(prepare('a = ? AND b = ?', [1, 2]), { text: 'a = $1 AND b = $2', values: [1, 2] });
  assert.deepStrictEqual(prepare('a = @x AND b = @y', { y: 2, x: 1 }), { text: 'a = $1 AND b = $2', values: [1, 2] });
});

test('only one of two simultaneous claims wins', async () => {
  const state = openState();
  const ids = ['1111111111111111', '2222222222222222'];
  for (const id of ids) await state.db.run("INSERT INTO import_job (id, created_at, filename, status) VALUES (?, ?, 'x', 'previewed')", [id, new Date().toISOString()]);
  for (let round = 0; round < 10; round++) {
    await state.db.run("UPDATE import_job SET status = 'previewed'");
    const results = await Promise.all(ids.map((id) => jobs.claimJob(state.db, id, ['previewed'], 'queued')));
    assert.deepStrictEqual(results.map((r) => r.ok).sort(), [false, true]);
  }
  await state.close();
});

test('unchanged products are marked as seen and reset their missing count', async () => {
  const state = openState();
  for (const id of ['A', 'B']) await state.recordSynced('zz', id, { handle: `p-${id}`, gid: `gid://${id}`, contentHash: 'h', imagesHash: 'i' });
  await state.db.run("UPDATE product_sync SET missing_count = 2, last_seen_at = '2000-01-01' WHERE provider = 'zz'");
  await state.touchSeen('zz', ['A', 'B']);
  const rows = [...(await state.loadProvider('zz')).values()];
  assert.ok(rows.every((r) => r.missing_count === 0 && r.last_seen_at > '2020'));
  await state.close();
});

test('a database failure stops the run and is not recorded against a product', async () => {
  const state = openState();
  // the table the engine writes right after a product reaches Shopify disappears
  await state.db.run('ALTER TABLE variant_sync RENAME TO variant_sync_gone');
  const shop = fakeShopify();
  try {
    await assert.rejects(runSync({ provider: 'broken', load: async () => [product('1'), product('2')] }, { apply: true, quiet: true, client: shop }),
      (e) => e.isDatabaseError === true);
    assert.strictEqual(shop.products.size, 1, 'no more products are sent after the failure');
    assert.strictEqual((await state.loadProvider('broken')).size, 0);
    const run = await state.db.get("SELECT * FROM sync_run WHERE provider = 'broken'");
    assert.match(run.note, /^aborted:/);
    assert.strictEqual(run.failed, 0);
  } finally {
    await state.db.run('ALTER TABLE variant_sync_gone RENAME TO variant_sync');
    await state.close();
  }
});

test('category decisions are imported once and never overwrite', async () => {
  const state = openState();
  const rows = [{ provider: 'globalproduct', category_name: ' Tazas  y  mugs ', label: 'Mugs', ignored: 0 }];
  assert.strictEqual(await importDecisions(state, rows), 1);
  assert.strictEqual(await importDecisions(state, [{ ...rows[0], label: 'Otra' }]), 0);
  assert.deepStrictEqual([...(await state.loadCategoryMap('globalpromoitems'))], [['Tazas y mugs', { label: 'Mugs', ignored: false }]]);
  await state.close();
});

test('the application role can use the sync schema; API roles cannot see it', async () => {
  const db = openDb({ schema: 'sync' });
  try {
    await assert.rejects(db.tx(async (tx) => {
      await tx.run('GRANT sync_app TO current_user WITH SET TRUE'); // undone with the rollback
      await tx.run('SET LOCAL ROLE sync_app');
      await tx.run("INSERT INTO sync_run (run_id, provider, mode, started_at) VALUES ('role-test', 'x', 'dry-run', now())");
      await tx.run("INSERT INTO sync_event (run_id, action, ok, ts) VALUES ('role-test', 'x', 1, now())");
      assert.strictEqual((await tx.get("SELECT COUNT(*) AS n FROM sync_run WHERE run_id = 'role-test'")).n, 1);
      throw new Error('undo');
    }), /undo/);
    for (const role of ['anon', 'authenticated']) {
      assert.strictEqual((await db.get("SELECT has_schema_privilege(?, 'sync', 'usage') AS ok", [role])).ok, false, role);
    }
    const rls = await db.all("SELECT tablename FROM pg_tables WHERE schemaname = 'sync' AND NOT rowsecurity");
    assert.deepStrictEqual(rls, [], 'row level security is on for every table');
  } finally {
    await db.close();
  }
});
