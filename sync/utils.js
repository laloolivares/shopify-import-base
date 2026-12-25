// Shared helpers for the sync engine. New file: does not touch the legacy scripts.
const crypto = require('crypto');
const fs = require('fs');
const slugify = require('voca/slugify');

const PRINT_OPTION_NAME = 'Tipo de Impresión';
const printTypesArray = ['Sin impresión', '1 Color', '2 Colores', '3 Colores', '4 Colores', 'Láser', 'Grabado', 'Full Color', 'Bordado'];
const MAX_MEDIA = 250; // Shopify limit of media per product

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

/** JSON.stringify with sorted keys so equal objects always hash equally. */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort()
    .filter((k) => value[k] !== undefined)
    .map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

const sha256 = (value) => crypto.createHash('sha256').update(stableStringify(value)).digest('hex');

/** Same cleaning the legacy scripts apply to names. */
const cleanName = (name) => JSON.stringify(String(name ?? '')).replace(/[^\p{L}\p{N}\s]/gu, '');

function stripNonPrintableAndNormalize(text, stripSurrogatesAndFormats = true) {
  text = String(text ?? '');
  if (stripSurrogatesAndFormats) {
    text = text.replace(/\p{C}/gu, '');
  } else {
    text = text.replace(/\p{Cc}/gu, '').replace(/\p{Co}/gu, '').replace(/\p{Cn}/gu, '');
  }
  return text.replace(/\n\r/g, '\n').replace(/\p{Zl}/gu, '\n').replace(/\p{Zp}/gu, '\n').replace(/\p{Zs}/gu, ' ');
}

/** Plain text -> HTML-ish description, same as legacy importers. */
const descriptionToHtml = (text) =>
  stripNonPrintableAndNormalize(String(text ?? '').replace(/\r?\n|\r/g, '<br>'), true);

function normalizeInternationalURL(inputUrl) {
  try {
    const urlObj = new URL(String(inputUrl).trim());
    urlObj.pathname = encodeURI(decodeURI(urlObj.pathname));
    urlObj.search = encodeURI(decodeURI(urlObj.search));
    urlObj.hash = encodeURI(decodeURI(urlObj.hash));
    return urlObj.toString();
  } catch (err) {
    return String(inputUrl).trim();
  }
}

/**
 * Builds the `files` array for productSet.
 * De-duplicates by URL (first occurrence wins), drops empties, caps at MAX_MEDIA,
 * alt text = `<title> (n)` unless the entry brings its own `alt`.
 * @param {Array<string|{url:string, alt?:string}>} sources
 */
function buildImageFiles(sources, title) {
  const seen = new Set();
  const files = [];
  for (const s of sources) {
    const url = typeof s === 'string' ? s : s && s.url;
    if (!url || !String(url).trim()) continue;
    const clean = String(url).trim();
    if (seen.has(clean)) continue;
    seen.add(clean);
    const alt = (typeof s === 'object' && s.alt) ? s.alt : `${title} (${files.length + 1})`;
    files.push({ contentType: 'IMAGE', alt: alt.trim(), originalSource: clean });
    if (files.length >= MAX_MEDIA) break;
  }
  return files;
}

/** The 9 print-type variants (only variant dimension in scope). */
function buildPrintVariants({ skuPrefix, providerId, price, quantity, locationId }) {
  const variants = printTypesArray.map((pt, idx) => ({
    sku: `${skuPrefix}-${providerId}-${String(idx).padStart(2, '0')}`,
    price: String(price),
    compareAtPrice: null,
    inventoryPolicy: 'DENY',
    inventoryQuantities: [{
      locationId: 'gid://shopify/Location/' + locationId,
      name: 'available',
      quantity,
    }],
    optionValues: [{ optionName: PRINT_OPTION_NAME, name: pt.trim() }],
  }));
  const productOptions = [{
    name: PRINT_OPTION_NAME,
    position: 1,
    values: printTypesArray.map((pt) => ({ name: pt.trim() })),
  }];
  return { variants, productOptions };
}

function requireEnv(...names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new Error(`Missing env vars: ${missing.join(', ')}`);
}

function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

const todayStr = () => new Date().toISOString().split('T')[0];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  PRINT_OPTION_NAME, printTypesArray, MAX_MEDIA, sleep, now, stableStringify, sha256, cleanName,
  stripNonPrintableAndNormalize, descriptionToHtml, normalizeInternationalURL, buildImageFiles,
  buildPrintVariants, requireEnv, timestampForFile, todayStr, ensureDir, slugify,
};
