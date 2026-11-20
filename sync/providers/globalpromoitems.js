// GlobalPromoItems has no API: the feed is a local file maintained by hand.
const fs = require('fs');
const { providerMetafields } = require('./_feed');
const { slugify, cleanName, descriptionToHtml, buildImageFiles, buildPrintVariants, requireEnv } = require('../utils');
const { cleanCategories } = require('../categories');

const provider = 'globalpromoitems';
const FEED_FILE = './data/globalpromoitems/product_data.json';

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
    if (!fs.existsSync(FEED_FILE)) throw new Error(`Feed file not found: ${FEED_FILE}`);
    return JSON.parse(fs.readFileSync(FEED_FILE, 'utf8')).map(transform);
  },
  transform,
};
