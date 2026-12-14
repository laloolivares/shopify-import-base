const { test } = require('node:test');
const assert = require('node:assert');
const { proxied, transform } = require('../sync/providers/zecat');

const BASE = 'https://dash.example.com/zimg';
const BAD = 'https://images-cdn.zecat.cl/generic_products/a-1.webp';
const GOOD = 'https://d2xqp1jvb71b9m.cloudfront.net/generic_products/b-2.webp';

test('images-cdn.zecat.cl URLs go through our mirror; other hosts are used directly', () => {
  assert.strictEqual(proxied(BAD, BASE), 'https://dash.example.com/zimg/generic_products/a-1.webp');
  assert.strictEqual(proxied(GOOD, BASE), GOOD);
});

test('a trailing slash in IMAGE_PROXY is harmless; without IMAGE_PROXY nothing changes', () => {
  assert.strictEqual(proxied(BAD, BASE + '/'), 'https://dash.example.com/zimg/generic_products/a-1.webp');
  assert.strictEqual(proxied(BAD, ''), BAD);
  assert.strictEqual(proxied(BAD, undefined), BAD);
});

test('spaces and accents in the file name are encoded; a malformed URL is left alone', () => {
  assert.strictEqual(proxied('https://images-cdn.zecat.cl/generic_products/Taza Azul ñ.png', BASE), 'https://dash.example.com/zimg/generic_products/Taza%20Azul%20%C3%B1.png');
  assert.strictEqual(proxied('not a url', BASE), 'not a url');
});

test('transform sends the mirrored URLs to Shopify', () => {
  const prev = process.env.IMAGE_PROXY; process.env.IMAGE_PROXY = BASE; process.env.SHOPIFY_LOCATION_ID = '1';
  try {
    const item = transform({ external_id: 'X1', name: 'Taza', price: 1000, description: '', families: [], products: [{ stock: 3 }],
      images: [{ image_url: BAD, main: true }, { image_url: GOOD, order: 1 }] });
    assert.deepStrictEqual(item.input.files.map((f) => f.originalSource), ['https://dash.example.com/zimg/generic_products/a-1.webp', GOOD]);
  } finally { if (prev === undefined) delete process.env.IMAGE_PROXY; else process.env.IMAGE_PROXY = prev; }
});
