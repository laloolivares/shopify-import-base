const axios = require('axios');
const { cachedFeed, providerMetafields } = require('./_feed');
const { slugify, buildImageFiles, buildPrintVariants, requireEnv, sleep } = require('../utils');
const { cleanCategories } = require('../categories');

const provider = 'zecat';
const ENV = ['ZECAT_API_BASE_URL', 'ZECAT_ENDPOINT', 'ZECAT_API_TOKEN', 'SHOPIFY_LOCATION_ID'];

async function download() {
  const url = process.env.ZECAT_API_BASE_URL + process.env.ZECAT_ENDPOINT;
  const headers = { Accept: 'application/json', Authorization: 'Bearer ' + process.env.ZECAT_API_TOKEN };
  const first = (await axios.get(url, { headers, params: { page: 1, limit: 999 } })).data;
  const products = [...first.generic_products];
  for (let page = 2; page <= (first.total_pages || 1); page++) {
    await sleep(500);
    const res = await axios.get(url, { headers, params: { page, limit: 999 } });
    products.push(...res.data.generic_products);
  }
  return products;
}

const proxied = (u) => process.env.IMAGE_PROXY ? `${process.env.IMAGE_PROXY}?url=${encodeURI(u)}` : u;

function transform(p) {
  const title = String(p.name).trim(); // legacy print script never set a title -> creates failed
  const providerId = String(p.external_id);
  const qty = (p.products || []).reduce((acc, v) => acc + Math.abs(Number(v.stock) || 0), 0);

  const images = (p.images || []).filter((i) => i && i.image_url);
  const main = images.filter((i) => i.main);
  const rest = images.filter((i) => !i.main).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const imageSources = [...main.map((i) => ({ url: proxied(i.image_url), alt: title })),
    ...rest.map((i, idx) => ({
      url: proxied(i.image_url),
      alt: (i.variant ? `${title} / ${String(i.variant).replace('/ .', '').trim()}` : `${title} (imagen ${idx + 1})`).trim(),
    }))];

  const { variants, productOptions } = buildPrintVariants({
    skuPrefix: 'zct', providerId, price: p.price ?? 0, quantity: qty, locationId: process.env.SHOPIFY_LOCATION_ID,
  });
  const handle = slugify(p.external_id + '-' + p.name); // legacy handle format (not lowercased)
  return {
    providerId,
    handle,
    categories: cleanCategories((p.families || []).filter((f) => f && f.show).map((f) => f.description)),
    input: {
      title,
      handle,
      descriptionHtml: p.description || '',
      vendor: 'ZECAT',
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
