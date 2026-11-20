const axios = require('axios');
const { cachedFeed, providerMetafields } = require('./_feed');
const { slugify, cleanName, descriptionToHtml, buildImageFiles, buildPrintVariants, requireEnv, sleep } = require('../utils');
const { cleanCategories } = require('../categories');

const provider = 'stocksur';
const ENV = ['STOCKSUR_API_BASE_URL', 'STOCKSUR_ENDPOINT', 'STOCKSUR_API_TOKEN', 'SHOPIFY_LOCATION_ID'];

async function download() {
  const url = process.env.STOCKSUR_API_BASE_URL + process.env.STOCKSUR_ENDPOINT;
  const first = (await axios.get(url, { params: { auth_token: process.env.STOCKSUR_API_TOKEN } })).data;
  const products = [...first.products];
  const totalPages = (first.meta && first.meta.pagination && first.meta.pagination.total_pages) || 1;
  // Sequential on purpose: the legacy Promise.all burst all pages at once.
  for (let page = 2; page <= totalPages; page++) {
    await sleep(500);
    const res = await axios.get(url, { params: { auth_token: process.env.STOCKSUR_API_TOKEN, page_number: page } });
    products.push(...res.data.products);
  }
  return products;
}

function transform(p) {
  const title = cleanName(p.name);
  const variants = p.variants || [];
  let priceSum = 0, qty = 0;
  const imageSources = [];
  variants.forEach((v) => {
    priceSum += parseFloat(v.list_price) || 0;
    qty += Math.abs(Number(v.stock_available) || 0);
    const color = v.color ? ' ' + String(v.color).replaceAll('+', '/') : '';
    if (v.picture && v.picture.original) imageSources.push({ url: v.picture.original, alt: `${title}${color}`.trim() });
    if (v.detail_picture && v.detail_picture.original) imageSources.push({ url: v.detail_picture.original, alt: `${title}${color} - detallada`.trim() });
  });
  const price = variants.length ? Math.ceil(priceSum / variants.length) : 0;
  const providerId = String(p.code);
  const { variants: pv, productOptions } = buildPrintVariants({
    skuPrefix: 'ssr', providerId, price, quantity: qty, locationId: process.env.SHOPIFY_LOCATION_ID,
  });
  const handle = slugify(p.code + '-' + title).toLowerCase();
  return {
    providerId,
    handle,
    categories: cleanCategories(p.category, ','),
    input: {
      title,
      handle,
      descriptionHtml: descriptionToHtml(p.description),
      vendor: 'STOCKSUR',
      status: 'ACTIVE',
      metafields: providerMetafields(provider, providerId),
      productOptions,
      variants: pv,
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
