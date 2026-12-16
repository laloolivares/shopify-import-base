const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('./helpers');

const work = tmpDir('feed-up-');
process.chdir(work);
const feedUpload = require('../sync/feed-upload');
const provider = require('../sync/providers/globalpromoitems');

const HEADER = 'TYPE,SKU,NAME,SHORT_DESCRIPTION,IMAGES,SUBCATEGORIES,\n';
const row = (sku, name = `Producto ${sku}`, img = `http://x/${sku}.jpg`, sub = 'Hogar', desc = 'desc') => `simple,"${sku}","${name}","${desc}","${img}","${sub}",\n`;
const csv = (...rows) => '﻿' + HEADER + rows.join('');
const many = (n, from = 1) => Array.from({ length: n }, (_, i) => row(from + i));
const rowsOf = (text) => provider.parseFeed(text, 'csv');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(work, 'd-')); });

test('analyze: counts, duplicates, rows without SKU/images/name', () => {
  const r = feedUpload.analyze(csv(row('1'), row('1', 'otra'), row('2', 'Dos', ''), row('', 'sin sku'), row('3', '')));
  assert.ok(r.ok);
  assert.deepStrictEqual([r.stats.rows, r.stats.products, r.stats.withoutSku, r.stats.withoutImages, r.stats.withoutName], [5, 3, 1, 1, 1]);
  assert.deepStrictEqual(r.stats.duplicates, ['1']);
  assert.strictEqual(r.stats.current, null);
});

test('analyze: wrong or empty files give a readable error, never a crash', () => {
  assert.match(feedUpload.analyze('SKU,TITLE\n1,x\n').error, /faltan las columnas: NAME/);
  assert.match(feedUpload.analyze(HEADER).error, /no tiene productos/);
  assert.match(feedUpload.analyze(csv(row('', 'x'))).error, /ningún producto con SKU/);
  assert.strictEqual(feedUpload.analyze('a,"b\n').ok, false);
});

test('analyze vs the active file: added, changed, unchanged, removed; exclusions are not counted as removed', () => {
  const cur = rowsOf(csv(row('1'), row('2'), row('3'), row('4')));
  const next = csv(row('1'), row('2', 'Nombre nuevo'), row('5'));
  const r = feedUpload.analyze(next, cur, new Set(['4']));
  assert.deepStrictEqual([r.stats.added, r.stats.changed, r.stats.unchanged, r.stats.removed, r.stats.removedActive], [1, 1, 1, 2, 1]);
  assert.strictEqual(r.stats.needsAck, false, 'a single missing product needs no confirmation');
});

test('needsAck: more than max(10, 10%) of the active products missing', () => {
  const cur = rowsOf(csv(...many(200)));
  assert.strictEqual(feedUpload.analyze(csv(...many(181)), cur).stats.needsAck, false); // 19 missing <= 20
  assert.strictEqual(feedUpload.analyze(csv(...many(179)), cur).stats.needsAck, true);  // 21 missing
  const small = rowsOf(csv(...many(30)));
  assert.strictEqual(feedUpload.analyze(csv(...many(20)), small).stats.needsAck, false); // 10 missing, floor is 10
  assert.strictEqual(feedUpload.analyze(csv(...many(19)), small).stats.needsAck, true);
});

test('stage -> activate: replaces the active file, keeps a backup, writes history, becomes the newest feed file', () => {
  const active = path.join(dir, 'globalcatalogwoo.csv');
  fs.writeFileSync(active, csv(row('1')));
  fs.writeFileSync(path.join(dir, 'product_data.json'), '[]');
  const old = new Date(Date.now() - 3600e3); fs.utimesSync(active, old, old);
  const up = path.join(dir, 'upload.tmp'); fs.writeFileSync(up, csv(row('1'), row('2')));
  const id = feedUpload.stage(dir, up, { filename: 'nuevo.csv' });
  assert.match(id, /^[a-f0-9]{24}$/);
  assert.ok(feedUpload.staged(dir, id));
  feedUpload.activate(dir, id, { products: 2, added: 1, removed: 0, changed: 0 });
  assert.strictEqual(rowsOf(fs.readFileSync(active, 'utf8')).length, 2);
  const backups = fs.readdirSync(path.join(dir, 'backups'));
  assert.strictEqual(backups.length, 1);
  assert.strictEqual(rowsOf(fs.readFileSync(path.join(dir, 'backups', backups[0]), 'utf8')).length, 1, 'the backup is the previous file');
  assert.strictEqual(feedUpload.staged(dir, id), null, 'staging is cleaned');
  const h = feedUpload.history(dir);
  assert.deepStrictEqual([h[0].filename, h[0].products, h[0].added], ['nuevo.csv', 2, 1]);
  assert.ok(fs.statSync(active).mtimeMs > fs.statSync(path.join(dir, 'product_data.json')).mtimeMs - 1000);
});

test('only the last 5 backups are kept', () => {
  const active = path.join(dir, 'globalcatalogwoo.csv'); fs.writeFileSync(active, csv(row('1')));
  for (let i = 0; i < 8; i++) {
    const up = path.join(dir, `u${i}.tmp`); fs.writeFileSync(up, csv(row(String(i + 10))));
    feedUpload.activate(dir, feedUpload.stage(dir, up, { filename: `f${i}.csv` }));
  }
  assert.strictEqual(fs.readdirSync(path.join(dir, 'backups')).length, feedUpload.KEEP_BACKUPS);
  assert.strictEqual(feedUpload.history(dir, 20).length, 8);
});

test('activating the first file (no active one yet) works without a backup', () => {
  const up = path.join(dir, 'u.tmp'); fs.writeFileSync(up, csv(row('1')));
  feedUpload.activate(dir, feedUpload.stage(dir, up, { filename: 'a.csv' }));
  assert.ok(fs.existsSync(path.join(dir, 'globalcatalogwoo.csv')));
  assert.ok(!fs.existsSync(path.join(dir, 'backups')));
});

test('ids are validated (no path traversal) and unknown ids are rejected', () => {
  for (const bad of ['../../etc/passwd', '..', 'abc', 'A'.repeat(24), '', undefined]) {
    assert.strictEqual(feedUpload.staged(dir, bad), null);
    assert.doesNotThrow(() => feedUpload.discard(dir, bad));
  }
  assert.throws(() => feedUpload.activate(dir, 'a'.repeat(24)), /ya no existe/);
});

test('stale staged uploads are removed after a day', () => {
  const up = path.join(dir, 'u.tmp'); fs.writeFileSync(up, csv(row('1')));
  const id = feedUpload.stage(dir, up, { filename: 'a.csv' });
  const old = new Date(Date.now() - 25 * 3600e3);
  for (const e of ['csv', 'json']) fs.utimesSync(path.join(dir, '.staging', `${id}.${e}`), old, old);
  feedUpload.cleanStaging(dir);
  assert.strictEqual(feedUpload.staged(dir, id), null);
});
