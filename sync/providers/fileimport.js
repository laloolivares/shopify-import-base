// File-import adapter: products come from a validated CSV/XLSX upload (see sync/file-import/).
// Same product shape as the other providers (9 print variants, one price, one stock).
//
//   const adapter = createAdapter({ rows, imagesDir, imageNames })
//   rows: validated rows from validate.js ({ sku, nombre, precio, stock, descripcion, categorias, imagenes, marca })
const { providerMetafields } = require('./_feed');
const { slugify, cleanName, descriptionToHtml, buildImageFiles, buildPrintVariants, requireEnv } = require('../utils');
const { createStagedUploader, PREFIX } = require('../staged-upload');

const provider = 'fileimport';

const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function transform(row) {
  const title = cleanName(row.nombre);
  const providerId = String(row.sku);
  const imageSources = (row.imagenes || []).map((i) => (i.kind === 'url' ? i.url : `${PREFIX}${i.sha256}.${i.ext}`));
  const { variants, productOptions } = buildPrintVariants({
    skuPrefix: 'imp', providerId, price: row.precio, quantity: row.stock, locationId: process.env.SHOPIFY_LOCATION_ID,
  });
  const handle = slugify(providerId + '-' + title).toLowerCase();
  return {
    providerId,
    handle,
    categories: row.categorias || [],
    input: {
      title,
      handle,
      // escaped first: descriptionToHtml does not escape markup, and the text comes from an upload
      descriptionHtml: descriptionToHtml(escapeHtml(row.descripcion)),
      vendor: row.marca || process.env.FILE_IMPORT_VENDOR || 'IMPORTACIÓN',
      status: 'ACTIVE',
      metafields: providerMetafields(provider, providerId),
      productOptions,
      variants,
      files: buildImageFiles(imageSources, title),
    },
  };
}

function createAdapter({ rows, imagesDir = null, imageNames = new Map(), fetchImpl, backupMedia = null }) {
  const uploader = imagesDir ? createStagedUploader({ dir: imagesDir, names: imageNames, ...(fetchImpl ? { fetchImpl } : {}) }) : null;
  return {
    provider,
    additive: true,       // a file only creates/updates; it never archives what it doesn't list
    keepSnapshots: true,  // lets the engine record how to undo each product (rollback)
    async load() {
      requireEnv('SHOPIFY_LOCATION_ID');
      return rows.map(transform);
    },
    backupMedia,          // optional: keeps a copy of the images about to be replaced (see file-import/media-backup.js)
    prepareFiles: (files, client) => (uploader ? uploader.resolveFiles(files, client) : files),
  };
}

module.exports = { provider, transform, createAdapter, escapeHtml };
