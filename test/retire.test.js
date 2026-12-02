const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('./helpers');
const { planRetire, parseArgs } = require('../sync/retire-products');

const work = tmpDir('retire-');
process.env.EXCLUSIONS_FILE = path.join(work, 'exclusions.json');
const exclusions = require('../sync/exclusions');

test('only products of the provider (SKU prefix) with the chosen status are selected; feed ids come from the handle', () => {
  const store = [
    { id: 'g1', handle: '6142-cargador', status: 'UNLISTED', sku: 'glbl-6142' },
    { id: 'g2', handle: '9-x', status: 'UNLISTED', sku: 'zct-9-00' },
    { id: 'g3', handle: '7-y', status: 'ACTIVE', sku: 'glbl-7-00' },
    { id: 'g4', handle: 'old-z', status: 'UNLISTED', sku: 'glbl-old' },
  ];
  const { items, notInFeed } = planRetire('globalpromoitems', 'UNLISTED', store, [{ providerId: '6142', handle: '6142-cargador' }]);
  assert.deepStrictEqual(items.map((i) => [i.gid, i.providerId]), [['g1', '6142'], ['g4', null]]);
  assert.strictEqual(notInFeed, 1);
});

test('exclusions: add, load, remove; a missing file means none; a broken file is an error, not "nothing excluded"', () => {
  assert.strictEqual(exclusions.load('globalpromoitems').size, 0);
  exclusions.add('globalpromoitems', ['1', '2'], 'why');
  assert.deepStrictEqual([...exclusions.load('globalpromoitems')].sort(), ['1', '2']);
  exclusions.remove('globalpromoitems', ['1']);
  assert.deepStrictEqual([...exclusions.load('globalpromoitems')], ['2']);
  fs.writeFileSync(process.env.EXCLUSIONS_FILE, '{ nope');
  assert.throws(() => exclusions.load('globalpromoitems'), /Cannot read/);
  fs.rmSync(process.env.EXCLUSIONS_FILE);
});

test('parseArgs', () => {
  assert.strictEqual(parseArgs(['--provider', 'zecat']).status, 'UNLISTED');
  assert.throws(() => parseArgs([]), /--provider/);
  assert.throws(() => parseArgs(['--provider', 'zecat', '--status', 'X']), /--status/);
  assert.ok(parseArgs(['--restore', 'f.json']).restore);
});
