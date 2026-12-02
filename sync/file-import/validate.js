// Row validation for file imports. Messages are in Spanish: the client sees them in the preview.
//   const { valid, errors, warnings } = validateRows(rows, { zipFiles })
// zipFiles: Map(lowercased file name -> { name, sha256, ext }) from zip.js, or null when no ZIP was uploaded.
const { MAX_MEDIA, cleanName } = require('../utils');

const MAX_ROWS = parseInt(process.env.FILE_IMPORT_MAX_ROWS, 10) || 5000;
const SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_NAME = 255;
const MAX_DESCRIPTION = 20000;
const MAX_VENDOR = 100;

/**
 * Parses a Chilean-friendly number: "1.234" (thousands), "1.234,56", "1234.56", "$ 1.234", "1,5".
 * Returns NaN if it is not a plain non-negative number.
 */
function parseNumber(raw) {
  let s = String(raw ?? '').replace(/[$\s ]|CLP|clp/g, '');
  if (!s || !/^[0-9.,]+$/.test(s)) return NaN;
  const dot = s.lastIndexOf('.');
  const comma = s.lastIndexOf(',');
  if (dot > -1 && comma > -1) {
    const decimalSep = dot > comma ? '.' : ',';
    const thousandSep = decimalSep === '.' ? ',' : '.';
    s = s.split(thousandSep).join('').replace(decimalSep, '.');
  } else if (comma > -1) {
    // "1,234" with exactly 3 digits after a single comma and no leading 0 => thousands; otherwise decimal comma
    s = /^[1-9]\d{0,2}(,\d{3})+$/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (dot > -1) {
    s = /^[1-9]\d{0,2}(\.\d{3})+$/.test(s) ? s.replace(/\./g, '') : s; // "1.234" => 1234 (es-CL)
  }
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}

function splitImageTokens(raw) {
  return String(raw || '').split(/[;|\n\r\t ]+/).map((t) => t.trim()).filter(Boolean);
}

const splitCategories = (raw) => String(raw || '').split(/[;|]/).map((c) => c.replace(/\s+/g, ' ').trim()).filter(Boolean);

function validateRows(rows, { zipFiles = null, maxRows = MAX_ROWS } = {}) {
  const errors = [];
  const warnings = [];
  const valid = [];
  const seenSku = new Map(); // lowercase sku -> row number
  const referenced = new Set();
  const err = (row, column, message) => errors.push({ row, column, message });

  if (rows.length > maxRows) {
    err(0, null, `El archivo tiene ${rows.length} filas; el máximo permitido es ${maxRows}. Divídelo en varios archivos.`);
    return { valid, errors, warnings };
  }

  for (const { rowNumber, values: v } of rows) {
    const before = errors.length;

    // sku
    const sku = v.sku;
    if (!sku) err(rowNumber, 'sku', 'El SKU es obligatorio.');
    else if (!SKU_RE.test(sku)) err(rowNumber, 'sku', 'SKU inválido: usa solo letras, números, punto, guion o guion bajo (máx. 64 caracteres).');
    else if (seenSku.has(sku.toLowerCase())) err(rowNumber, 'sku', `SKU duplicado: ya aparece en la fila ${seenSku.get(sku.toLowerCase())}.`);
    if (sku && !seenSku.has(sku.toLowerCase())) seenSku.set(sku.toLowerCase(), rowNumber);

    // nombre
    if (!v.nombre) err(rowNumber, 'nombre', 'El nombre es obligatorio.');
    else if (v.nombre.length > MAX_NAME) err(rowNumber, 'nombre', `El nombre supera los ${MAX_NAME} caracteres.`);
    else if (!cleanName(v.nombre).trim()) err(rowNumber, 'nombre', 'El nombre no contiene letras ni números.');

    // precio
    const price = parseNumber(v.precio);
    if (!v.precio) err(rowNumber, 'precio', 'El precio es obligatorio.');
    else if (Number.isNaN(price)) err(rowNumber, 'precio', `Precio inválido: "${v.precio}". Usa solo números (ej. 12990).`);
    else if (price > 100000000) err(rowNumber, 'precio', 'El precio es demasiado alto.');

    // stock
    const stock = parseNumber(v.stock);
    if (v.stock === '') err(rowNumber, 'stock', 'El stock es obligatorio.');
    else if (Number.isNaN(stock) || !Number.isInteger(stock)) err(rowNumber, 'stock', `Stock inválido: "${v.stock}". Debe ser un número entero (ej. 100).`);
    else if (stock > 1000000) err(rowNumber, 'stock', 'El stock es demasiado alto.');

    if (v.descripcion.length > MAX_DESCRIPTION) err(rowNumber, 'descripcion', `La descripción supera los ${MAX_DESCRIPTION} caracteres.`);
    if (v.marca.length > MAX_VENDOR) err(rowNumber, 'marca', `La marca supera los ${MAX_VENDOR} caracteres.`);

    // imagenes: URLs and/or file names that must exist in the ZIP
    const images = [];
    const seenImg = new Set();
    for (const token of splitImageTokens(v.imagenes)) {
      if (/^https?:\/\//i.test(token)) {
        try {
          const u = new URL(token);
          if (!['http:', 'https:'].includes(u.protocol)) throw new Error('protocol');
          if (!seenImg.has(token)) { seenImg.add(token); images.push({ kind: 'url', url: token }); }
        } catch (_) { err(rowNumber, 'imagenes', `URL de imagen inválida: "${token}".`); }
        continue;
      }
      const base = token.replace(/\\/g, '/').split('/').pop();
      if (!zipFiles) { err(rowNumber, 'imagenes', `"${base}" es un nombre de archivo, pero no se subió un ZIP de imágenes. Sube el ZIP o usa una URL (https://…).`); continue; }
      const hit = zipFiles.get(base.toLowerCase());
      if (!hit) { err(rowNumber, 'imagenes', `La imagen "${base}" no está en el ZIP.`); continue; }
      referenced.add(base.toLowerCase());
      if (!seenImg.has(hit.sha256)) { seenImg.add(hit.sha256); images.push({ kind: 'upload', sha256: hit.sha256, ext: hit.ext, name: hit.name }); }
    }
    if (images.length > MAX_MEDIA) err(rowNumber, 'imagenes', `Máximo ${MAX_MEDIA} imágenes por producto.`);

    if (errors.length === before) {
      valid.push({
        rowNumber, sku, nombre: v.nombre, precio: Math.ceil(price), stock,
        descripcion: v.descripcion, categorias: splitCategories(v.categorias), imagenes: images, marca: v.marca,
      });
    }
  }

  if (zipFiles) {
    const unused = [...zipFiles.entries()].filter(([k]) => !referenced.has(k)).map(([, f]) => f.name);
    if (unused.length) {
      warnings.push(`${unused.length} imagen(es) del ZIP no se usan en ninguna fila: ${unused.slice(0, 5).join(', ')}${unused.length > 5 ? '…' : ''}`);
    }
  }
  return { valid, errors, warnings };
}

module.exports = { validateRows, parseNumber, splitImageTokens, splitCategories, MAX_ROWS };
