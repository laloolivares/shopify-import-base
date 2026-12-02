// Reads an uploaded CSV / XLSX buffer into rows keyed by canonical column names.
//   const { format, rows, missingColumns, unknownColumns } = await parseDataFile(buffer)
// rows: [{ rowNumber, values: { sku, nombre, precio, stock, descripcion, categorias, imagenes, marca } }]
// rowNumber is the 1-based line/row in the original file (header = 1), so messages point at the right row.
const { parse: parseCsv } = require('csv-parse/sync');
const ExcelJS = require('exceljs');

const COLUMNS = ['sku', 'nombre', 'precio', 'stock', 'descripcion', 'categorias', 'imagenes', 'marca'];
const REQUIRED = ['sku', 'nombre', 'precio', 'stock'];

// accepted header spellings (already normalized: lowercase, no accents, single spaces)
const ALIASES = {
  sku: ['sku', 'codigo', 'code', 'id', 'cod', 'codigo sku', 'codigo producto'],
  nombre: ['nombre', 'name', 'titulo', 'title', 'producto', 'nombre producto'],
  precio: ['precio', 'price', 'valor', 'precio venta'],
  stock: ['stock', 'cantidad', 'inventario', 'existencias', 'qty'],
  descripcion: ['descripcion', 'description', 'detalle'],
  categorias: ['categorias', 'categoria', 'categories', 'category', 'familias', 'familia'],
  imagenes: ['imagenes', 'imagen', 'images', 'image', 'fotos', 'foto'],
  marca: ['marca', 'vendor', 'brand', 'proveedor'],
};
const HEADER_TO_COLUMN = new Map();
for (const [col, names] of Object.entries(ALIASES)) for (const n of names) HEADER_TO_COLUMN.set(n, col);

const normalizeHeader = (h) => String(h == null ? '' : h)
  .normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();

const isXlsx = (buf) => buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

function decodeText(buf) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch (_) { text = new TextDecoder('windows-1252').decode(buf); } // Excel "CSV" in es-CL is often Windows-1252
  return text.replace(/^﻿/, '');
}

function detectDelimiter(text) {
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const counts = { ';': 0, ',': 0, '\t': 0 };
  let inQuotes = false;
  for (const ch of firstLine) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch in counts) counts[ch]++;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
}

function cellToString(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if ('result' in v) return cellToString(v.result);                       // formula -> cached value
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if ('text' in v) return cellToString(v.text);                            // hyperlink
    if ('error' in v) return '';
  }
  return String(v);
}

function mapHeaders(headerCells) {
  const colIndex = {}; // canonical column -> index
  const unknown = [];
  headerCells.forEach((h, i) => {
    const key = normalizeHeader(h);
    if (!key) return;
    const col = HEADER_TO_COLUMN.get(key);
    if (!col) unknown.push(String(h).trim());
    else if (!(col in colIndex)) colIndex[col] = i;
  });
  return { colIndex, unknown, missingColumns: REQUIRED.filter((c) => !(c in colIndex)) };
}

function buildRows(matrix, firstRowNumber, colIndex) {
  const rows = [];
  matrix.forEach((cells, i) => {
    if (cells.every((c) => !String(c ?? '').trim())) return; // blank row
    const values = {};
    for (const col of COLUMNS) values[col] = col in colIndex ? String(cells[colIndex[col]] ?? '').trim() : '';
    rows.push({ rowNumber: firstRowNumber + i, values });
  });
  return rows;
}

function parseCsvBuffer(buf) {
  if (buf.includes(0)) throw new Error('El archivo no parece ser un CSV de texto (contiene datos binarios).');
  const text = decodeText(buf);
  const delimiter = detectDelimiter(text);
  const matrix = parseCsv(text, { delimiter, relax_column_count: true, skip_empty_lines: false, relax_quotes: true });
  if (!matrix.length) throw new Error('El archivo está vacío.');
  const { colIndex, unknown, missingColumns } = mapHeaders(matrix[0]);
  return { format: 'csv', rows: buildRows(matrix.slice(1), 2, colIndex), missingColumns, unknownColumns: unknown };
}

async function parseXlsxBuffer(buf) {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf); } catch (e) { throw new Error('No se pudo leer el archivo Excel (¿está dañado o protegido con contraseña?).'); }
  const ws = wb.worksheets.find((w) => /^(productos?|products?)$/i.test(w.name)) || wb.worksheets[0];
  if (!ws) throw new Error('El archivo Excel no tiene hojas.');
  const matrix = [];
  ws.eachRow({ includeEmpty: true }, (row, n) => {
    const cells = [];
    for (let c = 1; c <= Math.max(row.cellCount, ws.columnCount); c++) cells.push(cellToString(row.getCell(c).value));
    matrix[n - 1] = cells;
  });
  for (let i = 0; i < matrix.length; i++) if (!matrix[i]) matrix[i] = []; // sparse rows
  if (!matrix.length) throw new Error('La hoja está vacía.');
  const { colIndex, unknown, missingColumns } = mapHeaders(matrix[0]);
  return { format: 'xlsx', rows: buildRows(matrix.slice(1), 2, colIndex), missingColumns, unknownColumns: unknown };
}

async function parseDataFile(buf) {
  return isXlsx(buf) ? parseXlsxBuffer(buf) : parseCsvBuffer(buf);
}

module.exports = { parseDataFile, COLUMNS, REQUIRED, normalizeHeader, isXlsx, detectDelimiter, decodeText };
