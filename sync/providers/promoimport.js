const axios = require('axios');
const { cachedFeed, providerMetafields } = require('./_feed');
const { slugify, cleanName, descriptionToHtml, buildImageFiles, buildPrintVariants, normalizeInternationalURL, requireEnv } = require('../utils');
const { cleanCategories } = require('../categories');

const provider = 'promoimport';
const ENV = ['PROMOIMPORT_API_BASE_URL', 'PROMOIMPORT_ENDPOINT', 'PROMOIMPORT_API_TOKEN', 'SHOPIFY_LOCATION_ID'];

async function download() {
  const url = process.env.PROMOIMPORT_API_BASE_URL + process.env.PROMOIMPORT_ENDPOINT;
  const res = await axios.get(url, { params: { type: 'json', token: process.env.PROMOIMPORT_API_TOKEN } });
  if (!Array.isArray(res.data)) throw new Error('Unexpected promoimport payload (not an array)');
  return res.data;
}

function transform(p) {
  const title = cleanName(p.titulo);
  const providerId = String(p.sku);
  const attrs = p.atributos || [];
  const qty = attrs.reduce((acc, v) => acc + Math.abs(parseInt(v.stock, 10) || 0), 0);
  const price = Math.ceil(parseFloat(p.precio) || 0);

  const imageSources = [
    p.fotoPrincipal ? { url: p.fotoPrincipal, alt: title } : null,
    ...(p.images || []).map((i, idx) => ({ url: normalizeInternationalURL(i.src), alt: `${title} (${idx + 2})` })),
  ].filter(Boolean);

  const { variants, productOptions } = buildPrintVariants({
    skuPrefix: 'pi', providerId, price, quantity: qty, locationId: process.env.SHOPIFY_LOCATION_ID,
  });
  const handle = slugify(p.sku + '-' + title).toLowerCase();
  return {
    providerId,
    handle,
    categories: cleanCategories((p.categorias || []).map((c) => c && c.value)),
    input: {
      title,
      handle,
      descriptionHtml: descriptionToHtml(p.descripcion),
      vendor: 'PROMOIMPORT',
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
  async load({ refresh = false } = {}) {
    requireEnv(...ENV);
    const raw = await cachedFeed(provider, download, { refresh });
    return raw.map(transform);
  },
  transform,
};
