const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { parseDataFile } = require('../sync/file-import/parse');
const { validateRows, parseNumber } = require('../sync/file-import/validate');
const { extractImages, sniffImage } = require('../sync/file-import/zip');
const { buildCsvTemplate, buildXlsxTemplate, buildErrorsCsv } = require('../sync/file-import/template');
const { transform, escapeHtml } = require('../sync/providers/fileimport');
const { tmpDir, PNG, JPG, withBody, buildZip } = require('./helpers');

const HEADER = 'sku;nombre;precio;stock;descripcion;categorias;imagenes;marca';

// ---- parse -----------------------------------------------------------------------------
test('csv: BOM, ";" delimiter, aliases, blank rows and row numbers', async () => {
  const text = '﻿Código;Nombre;Precio;Cantidad\r\nA1;Taza;1.990;10\r\n\r\nA2;Vaso;2990;5\r\n';
  const r = await parseDataFile(Buffer.from(text));
  assert.strictEqual(r.format, 'csv');
  assert.deepStrictEqual(r.missingColumns, []);
  assert.deepStrictEqual(r.rows.map((x) => [x.rowNumber, x.values.sku, x.values.precio, x.values.stock]), [[2, 'A1', '1.990', '10'], [4, 'A2', '2990', '5']]);
});

test('csv: "," delimiter and Windows-1252 text', async () => {
  const buf = Buffer.concat([Buffer.from('sku,nombre,precio,stock\nA1,Ca'), Buffer.from([0xf1]), Buffer.from('a,100,1\n', 'latin1')]); // "Caña" in latin1
  const r = await parseDataFile(buf);
  assert.strictEqual(r.rows[0].values.nombre, 'Caña');
});

test('csv: missing required columns and unknown columns are reported', async () => {
  const r = await parseDataFile(Buffer.from('sku;nombre;color\nA;B;rojo\n'));
  assert.deepStrictEqual(r.missingColumns.sort(), ['precio', 'stock']);
  assert.deepStrictEqual(r.unknownColumns, ['color']);
});

test('csv: binary content is rejected', async () => {
  await assert.rejects(parseDataFile(Buffer.from([0x41, 0x00, 0x42, 0x00])), /binarios/);
});

test('xlsx: reads values, formula results and keeps real row numbers', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Productos');
  ws.addRow(['sku', 'nombre', 'precio', 'stock']);
  ws.addRow(['A1', 'Taza', { formula: '1000+990', result: 1990 }, 10]);
  ws.addRow([]);
  ws.addRow(['A2', { richText: [{ text: 'Va' }, { text: 'so' }] }, 2990, 5]);
  const r = await parseDataFile(Buffer.from(await wb.xlsx.writeBuffer()));
  assert.strictEqual(r.format, 'xlsx');
  assert.deepStrictEqual(r.rows.map((x) => [x.rowNumber, x.values.sku, x.values.nombre, x.values.precio]), [[2, 'A1', 'Taza', '1990'], [4, 'A2', 'Vaso', '2990']]);
});

test('templates parse back with the same parser', async () => {
  const csv = await parseDataFile(Buffer.from(buildCsvTemplate()));
  assert.deepStrictEqual(csv.missingColumns, []);
  assert.strictEqual(csv.rows.length, 1);
  const xlsx = await parseDataFile(await buildXlsxTemplate());
  assert.deepStrictEqual(xlsx.missingColumns, []);
  assert.strictEqual(xlsx.rows[0].values.sku, 'EJ-001');
});

test('error report neutralizes spreadsheet formulas', () => {
  const csv = buildErrorsCsv([{ row: 3, column_name: 'nombre', message: '=HYPERLINK("http://x")' }]);
  assert.match(csv, /'=HYPERLINK/);
  // rows coming from the DB use row_number; rows straight from validate() use row
  assert.match(buildErrorsCsv([{ row_number: 7, column_name: 'sku', message: 'x' }]), /\r\n7;sku;x/);
  assert.match(buildErrorsCsv([{ row: 9, column: 'precio', message: 'y' }]), /\r\n9;precio;y/);
});

// ---- validate ------------------------------------------------------------------------------
test('parseNumber handles es-CL and plain formats', () => {
  const cases = { '12990': 12990, '12.990': 12990, '1.234,56': 1234.56, '1234.56': 1234.56, '$ 1.990': 1990, '1,5': 1.5, '0': 0, '1,234': 1234 };
  for (const [raw, expected] of Object.entries(cases)) assert.strictEqual(parseNumber(raw), expected, raw);
  for (const bad of ['abc', '-5', '', '1e5', '12,34,56']) assert.ok(Number.isNaN(parseNumber(bad)), bad);
});

const row = (n, over = {}) => ({ rowNumber: n, values: { sku: `S${n}`, nombre: 'Taza', precio: '1990', stock: '10', descripcion: '', categorias: '', imagenes: '', marca: '', ...over } });

test('validate: every rule produces a row-addressed Spanish error', () => {
  const { valid, errors } = validateRows([
    row(2), row(3, { sku: '' }), row(4, { sku: 'bad sku!' }), row(5, { sku: 's2' }), row(6, { nombre: '' }),
    row(7, { precio: 'gratis' }), row(8, { stock: '1,5' }), row(9, { imagenes: 'ftp://x/y.jpg' }), row(10, { imagenes: 'foto.jpg' }),
  ]);
  assert.deepStrictEqual(valid.map((v) => v.rowNumber), [2]);
  const byRow = Object.fromEntries(errors.map((e) => [e.row, e]));
  assert.match(byRow[3].message, /obligatorio/);
  assert.match(byRow[4].message, /inválido/);
  assert.match(byRow[5].message, /duplicado.*fila 3|duplicado/); // s2 duplicates S2? (row 3 had empty sku, so S2 not seen)
  assert.strictEqual(byRow[6].column, 'nombre');
  assert.strictEqual(byRow[7].column, 'precio');
  assert.strictEqual(byRow[8].column, 'stock');
  assert.strictEqual(byRow[9].column, 'imagenes');
  assert.match(byRow[10].message, /no se subió un ZIP/);
});

test('validate: duplicate SKU is case-insensitive and points at the first row', () => {
  const { errors } = validateRows([row(2, { sku: 'ABC' }), row(3, { sku: 'abc' })]);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0].message, /fila 2/);
});

test('validate: images resolve against the ZIP (case-insensitive), unknown names fail, unused ones warn', () => {
  const zipFiles = new Map([['a.png', { name: 'A.png', sha256: 'aa', ext: 'png' }], ['b.png', { name: 'B.png', sha256: 'bb', ext: 'png' }]]);
  const { valid, errors, warnings } = validateRows([
    row(2, { imagenes: 'a.PNG; https://x.cl/1.jpg' }), row(3, { imagenes: 'fotos/zzz.png' }),
  ], { zipFiles });
  assert.deepStrictEqual(valid[0].imagenes, [{ kind: 'upload', sha256: 'aa', ext: 'png', name: 'A.png' }, { kind: 'url', url: 'https://x.cl/1.jpg' }]);
  assert.match(errors[0].message, /zzz\.png.*no está en el ZIP/);
  assert.match(warnings[0], /1 imagen/);
});

test('validate: row cap', () => {
  const { errors, valid } = validateRows([row(2), row(3), row(4)], { maxRows: 2 });
  assert.strictEqual(valid.length, 0);
  assert.match(errors[0].message, /máximo permitido es 2/);
});

// ---- adapter shape -------------------------------------------------------------------------
test('adapter: same product shape as the other providers; description is escaped', () => {
  process.env.SHOPIFY_LOCATION_ID = '77';
  const t = transform({ sku: 'X-1', nombre: 'Polera Roja', precio: 1990, stock: 5, descripcion: 'a<script>x</script>\nb', categorias: ['Textil'], imagenes: [{ kind: 'url', url: 'https://x.cl/a.jpg' }, { kind: 'upload', sha256: 'ab', ext: 'png', name: 'a.png' }], marca: '' });
  assert.strictEqual(t.providerId, 'X-1');
  assert.strictEqual(t.handle, 'x-1-polera-roja');
  assert.deepStrictEqual(t.categories, ['Textil']);
  assert.strictEqual(t.input.variants.length, 9);
  assert.strictEqual(t.input.variants[0].price, '1990');
  assert.strictEqual(t.input.variants[0].inventoryQuantities[0].quantity, 5);
  assert.ok(!t.input.descriptionHtml.includes('<script>'));
  assert.ok(t.input.descriptionHtml.includes('&lt;script&gt;'));
  assert.deepStrictEqual(t.input.files.map((f) => f.originalSource), ['https://x.cl/a.jpg', 'upload:ab.png']);
  assert.strictEqual(escapeHtml('<&>"'), '&lt;&amp;&gt;&quot;');
});

// ---- zip ---------------------------------------------------------------------------------------
async function extract(entries, limits) {
  const dir = tmpDir();
  const zip = path.join(dir, 'in.zip');
  fs.writeFileSync(zip, buildZip(entries));
  const out = path.join(dir, 'images');
  const r = await extractImages(zip, out, limits && { maxEntries: 2000, maxImageBytes: 20 * 1024 * 1024, maxTotalBytes: 1 << 30, ...limits });
  return { r, out };
}

test('zip: extracts images by content hash, ignores junk, detects real type', async () => {
  const { r, out } = await extract([
    { name: 'fotos/A.PNG', data: PNG }, { name: '__MACOSX/fotos/._A.PNG', data: 'x' }, { name: '.DS_Store', data: 'x' },
    { name: 'b.jpg', data: JPG }, { name: 'notas.txt', data: 'hola' }, { name: 'dir/', data: '' },
  ]);
  assert.deepStrictEqual([...r.files.keys()].sort(), ['a.png', 'b.jpg']);
  assert.deepStrictEqual(r.errors, []);
  assert.strictEqual(r.warnings.length, 1); // notas.txt ignored
  const f = r.files.get('a.png');
  assert.ok(fs.existsSync(path.join(out, `${f.sha256}.png`)));
  assert.strictEqual(fs.readdirSync(out).filter((n) => n.startsWith('.tmp')).length, 0);
});

test('zip: an executable renamed to .jpg is rejected by magic bytes', async () => {
  const { r } = await extract([{ name: 'virus.jpg', data: Buffer.from('MZ\x90\x00not an image') }]);
  assert.strictEqual(r.files.size, 0);
  assert.match(r.errors[0], /no es una imagen válida/);
});

test('zip: a path-traversal entry makes the whole ZIP be refused; nothing is written outside the folder', async () => {
  const { r, out } = await extract([{ name: 'ok.png', data: PNG }, { name: '../../evil.png', data: PNG }]);
  assert.ok(r.errors.some((e) => /ZIP inválido|Ruta no permitida/.test(e)), JSON.stringify(r.errors));
  assert.ok(!fs.existsSync(path.join(path.dirname(out), '..', 'evil.png')));
  assert.ok(!fs.existsSync(path.join(path.dirname(out), 'evil.png')));
});

test('zip: symlink entries are skipped with a warning', async () => {
  const { r } = await extract([{ name: 'link.png', data: '/etc/passwd', symlink: true }, { name: 'ok.png', data: PNG }]);
  assert.deepStrictEqual([...r.files.keys()], ['ok.png']);
  assert.ok(r.warnings.some((w) => /enlace simbólico/.test(w)));
});

test('zip: duplicate names with different content are an error; identical content is deduplicated', async () => {
  const same = await extract([{ name: 'a/x.png', data: PNG }, { name: 'b/x.png', data: PNG }]);
  assert.strictEqual(same.r.errors.length, 0);
  const diff = await extract([{ name: 'a/x.png', data: PNG }, { name: 'b/x.png', data: withBody(PNG, '2') }]);
  assert.match(diff.r.errors[0], /dos imágenes distintas/);
});

test('zip: size, entry-count and total-size limits (bomb guard)', async () => {
  const big = await extract([{ name: 'big.png', data: withBody(PNG, 'x'.repeat(5000)) }], { maxImageBytes: 1000 });
  assert.match(big.r.errors[0], /pesa más de/);
  const many = await extract([{ name: 'a.png', data: PNG }, { name: 'b.png', data: PNG }, { name: 'c.png', data: PNG }], { maxEntries: 2 });
  assert.match(many.r.errors[0], /máximo es 2/);
  const total = await extract([{ name: 'a.png', data: withBody(PNG, 'a'.repeat(600)) }, { name: 'b.png', data: withBody(PNG, 'b'.repeat(600)) }], { maxTotalBytes: 1000 });
  assert.match(total.r.errors[0], /demasiado grande/);
});

test('zip: garbage file is reported, not thrown', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'x.zip'), 'definitely not a zip');
  const r = await extractImages(path.join(dir, 'x.zip'), path.join(dir, 'o'));
  assert.match(r.errors[0], /No se pudo leer el ZIP/);
});

test('sniffImage recognizes the four formats', () => {
  assert.strictEqual(sniffImage(JPG), 'jpg');
  assert.strictEqual(sniffImage(PNG), 'png');
  assert.strictEqual(sniffImage(Buffer.from('GIF89a....')), 'gif');
  assert.strictEqual(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])), 'webp');
  assert.strictEqual(sniffImage(Buffer.from('<svg>')), null);
});
