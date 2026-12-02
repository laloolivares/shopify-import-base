// Downloadable templates (CSV and XLSX) and the row-error report.
const ExcelJS = require('exceljs');

const HEADERS = ['sku', 'nombre', 'precio', 'stock', 'descripcion', 'categorias', 'imagenes', 'marca'];
const EXAMPLE = ['EJ-001', 'Polera de algodón', '12990', '100', 'Polera 100% algodón, ideal para estampar.', 'Textil | Ropa de trabajo', 'polera-roja.jpg | https://ejemplo.cl/fotos/polera.jpg', 'Mi Marca'];

const INSTRUCTIONS = [
  ['Columna', 'Obligatoria', 'Qué poner'],
  ['sku', 'Sí', 'Código único del producto (letras, números, punto, guion). Si cambias un SKU se creará un producto nuevo.'],
  ['nombre', 'Sí', 'Nombre del producto (máx. 255 caracteres).'],
  ['precio', 'Sí', 'Precio en pesos, solo números (ej. 12990 o 12.990).'],
  ['stock', 'Sí', 'Unidades disponibles, número entero (ej. 100).'],
  ['descripcion', 'No', 'Texto de la descripción. Se muestra como texto plano.'],
  ['categorias', 'No', 'Categorías del proveedor separadas por barra vertical (|) o punto y coma (;). Se convierten en etiquetas según la asignación de categorías.'],
  ['imagenes', 'No', 'Direcciones web (https://…) y/o nombres de archivo incluidos en el ZIP de imágenes, separados por barra vertical (|) o punto y coma (;).'],
  ['marca', 'No', 'Marca / proveedor del producto.'],
];

// Cells starting with = + - @ (or tab/CR) would be run as formulas when the report is opened in Excel.
const csvSafe = (v) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvLine = (cells) => cells.map(csvSafe).join(';');

// UTF-8 BOM + ';' delimiter: what Excel in es-CL opens correctly by double click.
const buildCsvTemplate = () => '﻿' + [csvLine(HEADERS), csvLine(EXAMPLE)].join('\r\n') + '\r\n';

const buildErrorsCsv = (errors) =>
  '﻿' + [csvLine(['fila', 'columna', 'error']), ...errors.map((e) => csvLine([e.row_number || e.row || '', e.column_name || e.column || '', e.message]))].join('\r\n') + '\r\n';

async function buildXlsxTemplate() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Productos');
  ws.addRow(HEADERS).font = { bold: true };
  ws.addRow(EXAMPLE);
  ws.columns = [14, 32, 12, 10, 44, 30, 44, 20].map((width) => ({ width }));
  ws.getColumn(1).numFmt = '@'; // keep SKUs like 00123 as text
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  const help = wb.addWorksheet('Instrucciones');
  INSTRUCTIONS.forEach((r, i) => { const row = help.addRow(r); if (i === 0) row.font = { bold: true }; });
  help.columns = [{ width: 14 }, { width: 12 }, { width: 110 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { HEADERS, buildCsvTemplate, buildXlsxTemplate, buildErrorsCsv, csvSafe };
