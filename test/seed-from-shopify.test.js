const { test } = require('node:test');
const assert = require('node:assert');
const { planSeed, parseArgs } = require('../sync/seed-from-shopify');

const item = (id, sku, handle, img = 'https://x/a.jpg') => ({ providerId: id, handle, input: { title: 't', variants: [{ sku }], files: [{ originalSource: img }] } });
const prod = (id, handle, sku, status = 'ACTIVE') => ({ id: `gid://shopify/Product/${id}`, handle, status, sku });

test('feed items are matched to store products by their first variant SKU, also when the handle changed', () => {
  const feed = [item('01', 'zct-01-00', '01-boligrafo'), item('02', 'zct-02-00', '02-taza'), item('03', 'zct-03-00', '03-nuevo')];
  const store = [prod(1, '01-lapiz', 'zct-01-00'), prod(2, '02-taza', 'zct-02-00'), prod(9, 'otro', 'xyz-1-00')];
  const { seed, report } = planSeed('zecat', feed, store);
  assert.deepStrictEqual(seed.map((s) => [s.providerId, s.gid, s.storeHandle]), [['01', 'gid://shopify/Product/1', '01-lapiz'], ['02', 'gid://shopify/Product/2', '02-taza']]);
  assert.deepStrictEqual(report.renamed, [{ providerId: '01', from: '01-lapiz', to: '01-boligrafo' }]);
  assert.strictEqual(report.notInStore, 1);
  assert.strictEqual(report.matched, 2);
});

test('a product with the same handle but an older SKU scheme is reported separately, not as new', () => {
  const { seed, report } = planSeed('globalpromoitems', [item('6142', 'glbl-6142-00', '6142-x'), item('7', 'glbl-7-00', '7-y')], [prod(1, '6142-x', 'glbl-6142', 'UNLISTED')]);
  assert.strictEqual(seed.length, 0);
  assert.deepStrictEqual(report.handleOnly, [{ providerId: '6142', handle: '6142-x', storeSku: 'glbl-6142', status: 'UNLISTED' }]);
  assert.strictEqual(report.notInStore, 1);
});

test('a SKU that exists in several products is ambiguous and never seeded', () => {
  const { seed, report } = planSeed('zecat', [item('01', 'zct-01-00', 'a')], [prod(1, 'a', 'zct-01-00'), prod(2, 'a-copia', 'zct-01-00')]);
  assert.strictEqual(seed.length, 0);
  assert.deepStrictEqual(report.ambiguous[0].handles, ['a', 'a-copia']);
});

test('rows that already exist in the state are not touched', () => {
  const { seed, report } = planSeed('zecat', [item('01', 'zct-01-00', 'a')], [prod(1, 'a', 'zct-01-00')], new Map([['01', {}]]));
  assert.strictEqual(seed.length, 0);
  assert.strictEqual(report.alreadyTracked, 1);
});

test('store products not in the feed are left alone unless asked; drafts and archived are reported', () => {
  const feed = [item('01', 'pi-A1-00', 'a1')];
  const store = [prod(1, 'a1', 'pi-A1-00', 'DRAFT'), prod(2, 'old', 'pi-B2-00'), prod(3, 'gone', 'pi-C3-00', 'ARCHIVED')];
  const plain = planSeed('promoimport', feed, store);
  assert.strictEqual(plain.seed.length, 1);
  assert.strictEqual(plain.report.storeNotInFeed, 2);
  assert.strictEqual(plain.report.drafts, 1);
  const withMissing = planSeed('promoimport', feed, store, new Map(), { includeMissing: true });
  assert.deepStrictEqual(withMissing.seed.map((s) => [s.providerId, s.status]), [['01', 'synced'], ['B2', 'synced'], ['C3', 'archived']]);
});

test('seeded images hash equals the engine hash of the feed item (so images are not re-sent)', () => {
  const { hashes } = require('../sync/engine');
  const it = item('01', 'zct-01-00', 'a');
  assert.strictEqual(planSeed('zecat', [it], [prod(1, 'a', 'zct-01-00')]).seed[0].imagesHash, hashes(it.input).imagesHash);
});

test('parseArgs validates provider and images', () => {
  assert.deepStrictEqual(parseArgs(['--env', '.env.prod']), { env: '.env.prod', apply: false, provider: 'all', images: 'keep', includeMissing: false, excludeDrafts: false });
  assert.throws(() => parseArgs(['--provider', 'nope']), /--provider/);
  assert.throws(() => parseArgs(['--images', 'x']), /--images/);
  assert.throws(() => parseArgs(['--x']), /Unknown argument/);
});

test('--exclude-drafts keeps matched drafts out of the seed and lists them; already excluded items are not seeded', () => {
  const feed = [item('01', 'pi-A1-00', 'a1'), item('02', 'pi-B2-00', 'b2'), item('03', 'pi-C3-00', 'c3')];
  const store = [prod(1, 'a1', 'pi-A1-00', 'DRAFT'), prod(2, 'b2', 'pi-B2-00'), prod(3, 'c3', 'pi-C3-00')];
  const { seed, report } = planSeed('promoimport', feed, store, new Map(), { excludeDrafts: true, excluded: new Set(['03']) });
  assert.deepStrictEqual(seed.map((s) => s.providerId), ['02']);
  assert.deepStrictEqual(report.excludedDrafts, ['01']);
  assert.strictEqual(report.skippedExcluded, 1);
  assert.strictEqual(report.matched, 1);
  assert.strictEqual(planSeed('promoimport', feed, store).seed.length, 3, 'without the option drafts are seeded as before');
});
