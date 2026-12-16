// GlobalPromoItems has no API: the feed is a local file maintained by hand. It is a WooCommerce product export, delivered either as
// CSV (globalcatalogwoo.csv) or JSON (product_data.json) with the same columns. If both exist the NEWEST file is used (its name is
// logged); set GLOBALPROMOITEMS_FEED=<path> to force one.
const fs = require('fs');
const path = require('path');
const { parse: parseCsv } = require('csv-parse/sync');
const { providerMetafields } = require('./_feed');
const { slugify, cleanName, descriptionToHtml, buildImageFiles, buildPrintVariants, requireEnv } = require('../utils');
const { cleanCategories } = require('../categories');

const provider = 'globalpromoitems';
const FEED_DIR = './data/globalpromoitems';
const FEED_FILES = ['globalcatalogwoo.csv', 'product_data.json'].map((f) => path.join(FEED_DIR, f));
const REQUIRED_COLUMNS = ['SKU', 'NAME', 'IMAGES', 'SUBCATEGORIES', 'SHORT_DESCRIPTION'];

/** The feed file to read: GLOBALPROMOITEMS_FEED, else the most recently modified of the known files. */
function feedFile() {
  if (process.env.GLOBALPROMOITEMS_FEED) return process.env.GLOBALPROMOITEMS_FEED;
  const found = FEED_FILES.filter((f) => fs.existsSync(f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  if (!found.length) throw new Error(`Feed file not found: put ${FEED_FILES.join(' or ')} in place`);
  return found[0];
}

/** Parses the text of a WooCommerce export (CSV or JSON) into plain objects keyed by column name. Throws a readable error. */
function parseFeed(text, kind = 'csv') {
  let items;
  if (kind === 'csv') {
    // BOM, quoted multi-line HTML, and the trailing comma of the export (an unnamed last column) are all expected
    items = parseCsv(text, { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true });
    items.forEach((r) => { delete r['']; });
  } else {
    items = JSON.parse(text);
  }
  if (!Array.isArray(items) || !items.length) throw new Error('el archivo no tiene productos');
  const missing = REQUIRED_COLUMNS.filter((c) => !(c in items[0]));
  if (missing.length) throw new Error(`faltan las columnas: ${missing.join(', ')}`);
  return items;
}

/** Reads a WooCommerce export file (.csv or .json). */
function readFeed(file) {
  if (!fs.existsSync(file)) throw new Error(`Feed file not found: ${file}`);
  try { return parseFeed(fs.readFileSync(file, 'utf8'), /\.csv$/i.test(file) ? 'csv' : 'json'); } catch (e) {
    throw new Error(`Feed file ${file}: ${e.message}`);
  }
}

function transform(p) {
  const title = cleanName(p.NAME);
  const providerId = String(p.SKU);
  const imageSources = String(p.IMAGES || '').split(',').map((s) => s.trim());

  // Legacy print script uses fixed price/stock for every product.
  const { variants, productOptions } = buildPrintVariants({
    skuPrefix: 'glbl', providerId, price: 9999, quantity: 9999, locationId: process.env.SHOPIFY_LOCATION_ID,
  });
  const handle = slugify(p.SKU + '-' + title).toLowerCase();
  return {
    providerId,
    handle,
    categories: cleanCategories(p.SUBCATEGORIES, ';'),
    input: {
      title,
      handle,
      descriptionHtml: descriptionToHtml(p.SHORT_DESCRIPTION),
      vendor: 'GLOBALPROMOITEMS',
      status: 'ACTIVE',
      metafields: providerMetafields(provider, providerId),
      productOptions,
      variants,
      files: buildImageFiles(imageSources, title),
    },
  };
}

module.exports = {
  provider,
  async load() {
    requireEnv('SHOPIFY_LOCATION_ID');
    const file = feedFile();
    console.error(`[globalpromoitems] feed: ${file}`);
    return readFeed(file).filter((p) => String(p.SKU || '').trim()).map(transform);
  },
  transform,
  readFeed,
  parseFeed,
  feedFile,
  FEED_DIR,
  REQUIRED_COLUMNS,
};
