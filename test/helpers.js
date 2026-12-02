// Shared test helpers: tiny ZIP builder (stored entries), PNG/JPEG fixtures, a fake Shopify client.
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = (prefix = 'fi-test-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-body')]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake-jpg-body')]);
const withBody = (head, text) => Buffer.concat([head, Buffer.from(text)]);

/** Builds a ZIP with stored (uncompressed) entries. entries: [{ name, data, symlink? }] */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x031e, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((e.symlink ? 0o120777 : 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** Minimal in-memory Shopify: understands the sync engine's GraphQL documents. */
function fakeShopify({ failSkus = [] } = {}) {
  const products = new Map(); // gid -> { input, status, media: [{url, alt}] }
  const calls = [];
  let seq = 1000;
  return {
    products, calls,
    async request(query, vars) {
      const kind = /mutation (\w+)|query (\w+)/.exec(query).slice(1).find(Boolean);
      calls.push(kind);
      if (kind === 'syncProductSet') {
        const input = vars.productSet;
        const id = vars.identifier && vars.identifier.id;
        let gid = id;
        if (!gid) { for (const [g, p] of products) if (p.input.handle === (vars.identifier || {}).handle) gid = g; }
        if (input.variants.some((v) => failSkus.includes(v.sku.split('-')[1]))) {
          return { data: { productSet: { product: null, userErrors: [{ field: ['x'], message: 'boom' }] } }, cost: null };
        }
        if (!gid) gid = `gid://shopify/Product/${++seq}`;
        const prev = products.get(gid);
        const media = input.files ? input.files.map((f, i) => ({ url: `https://cdn.shopify.com/${f.originalSource.split('/').pop()}`, alt: f.alt })) : (prev ? prev.media : []);
        products.set(gid, { input: JSON.parse(JSON.stringify(input)), status: input.status || (prev && prev.status) || 'ACTIVE', media });
        return { data: { productSet: { product: { id: gid, handle: input.handle, status: 'ACTIVE', media: { nodes: [] },
          variants: { nodes: input.variants.map((v) => ({ id: `${gid}/v/${v.sku}`, sku: v.sku, inventoryItem: { id: `${gid}/i/${v.sku}` } })) } }, userErrors: [] } }, cost: null };
      }
      if (kind === 'syncProductMedia') {
        const p = products.get(vars.id);
        return { data: { product: { media: { nodes: p.media.map((m) => ({ alt: m.alt, image: { url: m.url } })) } } }, cost: null };
      }
      if (kind === 'syncProductStatus') {
        products.get(vars.product.id).status = vars.product.status;
        return { data: { productUpdate: { product: { id: vars.product.id, status: vars.product.status }, userErrors: [] } }, cost: null };
      }
      if (kind === 'syncStagedUploads') {
        return { data: { stagedUploadsCreate: { stagedTargets: vars.input.map((i) => ({ url: 'https://upload.example/x', resourceUrl: `https://staged.example/${i.filename}`, parameters: [{ name: 'k', value: 'v' }] })), userErrors: [] } }, cost: null };
      }
      throw new Error('unexpected query ' + kind);
    },
  };
}

const okFetch = async () => ({ ok: true, status: 204 });

module.exports = { tmpDir, PNG, JPG, withBody, buildZip, fakeShopify, okFetch };
