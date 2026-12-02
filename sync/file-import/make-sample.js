#!/usr/bin/env node
// Writes a small sample import (CSV + image ZIP with real PNGs) for a first test on a dev store.
//   node sync/file-import/make-sample.js [outDir]      (default: data/sample-import)
// One row has a deliberate error so the preview's error table can be checked too.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { buildZip } = require('../../test/helpers');

function png(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const out = path.resolve(process.argv[2] || 'data/sample-import');
fs.mkdirSync(out, { recursive: true });
const images = { 'taza-roja.png': [200, 50, 50], 'taza-azul.png': [50, 80, 200], 'polera-verde.png': [60, 160, 90], 'gorro-amarillo.png': [230, 200, 50], 'sin-usar.png': [120, 120, 120] };
fs.writeFileSync(path.join(out, 'imagenes.zip'), buildZip(Object.entries(images).map(([name, c]) => ({ name, data: png(300, 300, c) }))));

const rows = [
  ['sku', 'nombre', 'precio', 'stock', 'descripcion', 'categorias', 'imagenes', 'marca'],
  ['TEST-001', 'Taza de cerámica roja', '4990', '50', 'Taza para estampar.', 'Tazas | Hogar', 'taza-roja.png', 'Prueba'],
  ['TEST-002', 'Taza de cerámica azul', '4990', '30', 'Taza azul.', 'Tazas', 'taza-azul.png | taza-roja.png', 'Prueba'],
  ['TEST-003', 'Polera de algodón', '12.990', '100', 'Polera 100% algodón <b>sin HTML</b>.', 'Textil', 'polera-verde.png', 'Prueba'],
  ['TEST-004', 'Gorro amarillo', '6990', '20', '', 'Textil;Accesorios', 'gorro-amarillo.png', ''],
  ['TEST-005', 'Producto sin imagen', '1990', '10', 'Sin foto.', 'Otros', '', 'Prueba'],
  ['TEST-006', 'Fila con error de precio', 'consultar', '5', '', 'Otros', '', 'Prueba'],
];
const cell = (v) => (/[";\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
fs.writeFileSync(path.join(out, 'productos.csv'), '﻿' + rows.map((r) => r.map(cell).join(';')).join('\r\n') + '\r\n');
console.log(`Wrote ${out}/productos.csv and ${out}/imagenes.zip`);
