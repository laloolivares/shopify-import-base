const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('./helpers');

const work = tmpDir('gpi-');
process.chdir(work);
process.env.SHOPIFY_LOCATION_ID = '77';
const dir = path.join(work, 'data', 'globalpromoitems');
fs.mkdirSync(dir, { recursive: true });
const { load, readFeed, feedFile } = require('../sync/providers/globalpromoitems');

const HEADER = '"TYPE","SKU","NAME","PUBLISHED","SHORT_DESCRIPTION","DESCRIPTION","IMAGES","SUBCATEGORIES",';
// BOM, a comma/quote/newline inside quoted fields, a trailing comma on every line (the export's unnamed last column)
const CSV = '﻿' + [
  HEADER,
  'simple,"1011","Foulard Betty",1,"Foulard, 100% algodón ""orgánico""","<table>\n<tr><td>x</td></tr></table>","http://globalpromoitems.com/a.jpg,http://globalpromoitems.com/b.jpg","Línea Ecológica;Mujer;Novedades ",',
  'simple,"22000","Funda",1,"Funda","","http://globalpromoitems.com/c.jpg","Tecnología/Fundas;Novedades",',
  'simple,"","sin sku",1,"x","","http://globalpromoitems.com/d.jpg","Novedades",',
].join('\n') + '\n';
const JSON_FEED = JSON.stringify([{ SKU: 1011, NAME: 'Foulard Betty', IMAGES: 'http://globalpromoitems.com/a.jpg', SUBCATEGORIES: 'Mujer', SHORT_DESCRIPTION: 'viejo' }]);
const csvPath = path.join(dir, 'globalcatalogwoo.csv');
const jsonPath = path.join(dir, 'product_data.json');
const touch = (f, secondsAgo) => { const t = new Date(Date.now() - secondsAgo * 1000); fs.utimesSync(f, t, t); };
before(() => { fs.writeFileSync(csvPath, CSV); fs.writeFileSync(jsonPath, JSON_FEED); });

test('the CSV export is parsed: BOM, quoted commas/quotes/newlines and the unnamed trailing column', () => {
  const rows = readFeed(csvPath);
  assert.strictEqual(rows.length, 3);
  assert.ok(!('' in rows[0]), 'the empty trailing column is dropped');
  assert.strictEqual(rows[0].SKU, '1011');
  assert.strictEqual(rows[0].SHORT_DESCRIPTION, 'Foulard, 100% algodón "orgánico"');
  assert.match(rows[0].DESCRIPTION, /<table>\n<tr>/);
});

test('load() maps CSV rows exactly like the JSON ones and skips rows without SKU', async () => {
  touch(jsonPath, 100); touch(csvPath, 10);
  const items = await load();
  assert.deepStrictEqual(items.map((i) => i.providerId), ['1011', '22000']);
  const a = items[0];
  assert.strictEqual(a.handle, '1011-foulard-betty');
  assert.deepStrictEqual(a.categories.length > 0, true);
  assert.strictEqual(a.input.variants[0].sku, 'glbl-1011-00');
  assert.deepStrictEqual(a.input.files.map((f) => f.originalSource), ['http://globalpromoitems.com/a.jpg', 'http://globalpromoitems.com/b.jpg']);
  assert.match(a.input.descriptionHtml, /Foulard, 100% algod/);
  // numeric SKU in JSON and string SKU in CSV give the same provider id and handle
  const fromJson = (await require('../sync/providers/globalpromoitems').transform(JSON.parse(JSON_FEED)[0]));
  assert.strictEqual(fromJson.providerId, a.providerId);
  assert.strictEqual(fromJson.handle, a.handle);
});

test('with both files present the newest one wins; GLOBALPROMOITEMS_FEED overrides', async () => {
  touch(csvPath, 100); touch(jsonPath, 10);
  assert.strictEqual(path.basename(feedFile()), 'product_data.json');
  touch(csvPath, 10); touch(jsonPath, 100);
  assert.strictEqual(path.basename(feedFile()), 'globalcatalogwoo.csv');
  process.env.GLOBALPROMOITEMS_FEED = jsonPath;
  try { assert.strictEqual(feedFile(), jsonPath); assert.strictEqual((await load()).length, 1); } finally { delete process.env.GLOBALPROMOITEMS_FEED; }
});

test('only the JSON present still works; no file or a wrong header fails with a clear message', async () => {
  fs.renameSync(csvPath, csvPath + '.off');
  try { assert.strictEqual(path.basename(feedFile()), 'product_data.json'); } finally { fs.renameSync(csvPath + '.off', csvPath); }
  const bad = path.join(dir, 'bad.csv'); fs.writeFileSync(bad, 'SKU,TITLE\n1,x\n');
  assert.throws(() => readFeed(bad), /faltan las columnas: NAME, IMAGES, SUBCATEGORIES, SHORT_DESCRIPTION/);
  const empty = path.join(dir, 'empty.csv'); fs.writeFileSync(empty, 'SKU,NAME\n');
  assert.throws(() => readFeed(empty), /no tiene productos/);
  assert.throws(() => readFeed(path.join(dir, 'nope.csv')), /not found/);
});
