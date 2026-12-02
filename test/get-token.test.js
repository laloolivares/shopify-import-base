const { test } = require('node:test');
const assert = require('node:assert');
const { DOMAIN_RE, setEnvVar, exchangeToken, parseArgs } = require('../sync/get-token');

test('only real *.myshopify.com hosts are accepted (credentials never go elsewhere)', () => {
  for (const ok of ['my-store.myshopify.com', 'a1.myshopify.com']) assert.ok(DOMAIN_RE.test(ok), ok);
  for (const bad of ['evil.com', 'x.myshopify.com.evil.com', 'evil.com/.myshopify.com', 'https://x.myshopify.com', 'x.myshopify.com/', '.myshopify.com', 'a b.myshopify.com', 'x.myshopify.com:8080']) {
    assert.ok(!DOMAIN_RE.test(bad), bad);
  }
});

test('setEnvVar replaces the line, keeps everything else, and appends when missing', () => {
  const before = '# comment\nA=1\nSHOPIFY_STORE_TOKEN=old\nexport B="two words"\n';
  assert.strictEqual(setEnvVar(before, 'SHOPIFY_STORE_TOKEN', 'new'), '# comment\nA=1\nSHOPIFY_STORE_TOKEN=new\nexport B="two words"\n');
  assert.strictEqual(setEnvVar('A=1', 'SHOPIFY_STORE_TOKEN', 'x'), 'A=1\nSHOPIFY_STORE_TOKEN=x\n');
  assert.strictEqual(setEnvVar('', 'K', 'v'), 'K=v\n');
  assert.strictEqual(setEnvVar('SHOPIFY_STORE_TOKEN_OLD=1\n', 'SHOPIFY_STORE_TOKEN', 'x'), 'SHOPIFY_STORE_TOKEN_OLD=1\nSHOPIFY_STORE_TOKEN=x\n', 'similar names are not touched');
});

test('exchangeToken posts the client credentials grant and parses the answer', async () => {
  let seen;
  const fakeFetch = async (url, init) => { seen = { url, init }; return { ok: true, status: 200, json: async () => ({ access_token: 'shpat_abc', scope: 'read_products,write_products', expires_in: 86399 }) }; };
  const r = await exchangeToken('s.myshopify.com', 'id1', 'sec1', fakeFetch);
  assert.deepStrictEqual(r, { token: 'shpat_abc', scopes: ['read_products', 'write_products'], expiresIn: 86399 });
  assert.strictEqual(seen.url, 'https://s.myshopify.com/admin/oauth/access_token');
  const body = new URLSearchParams(seen.init.body.toString());
  assert.strictEqual(body.get('grant_type'), 'client_credentials');
  assert.strictEqual(body.get('client_id'), 'id1');
});

test('exchangeToken errors show Shopify\'s message but never the secret', async () => {
  const bad = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_client', error_description: 'Client not found' }) });
  await assert.rejects(exchangeToken('s.myshopify.com', 'id1', 'TOPSECRET', bad), (e) => /invalid_client Client not found/.test(e.message) && !e.message.includes('TOPSECRET'));
  const html = async () => ({ ok: false, status: 502, json: async () => { throw new Error('not json'); } });
  await assert.rejects(exchangeToken('s.myshopify.com', 'a', 'b', html), /HTTP 502/);
  await assert.rejects(exchangeToken('evil.com', 'a', 'b', async () => assert.fail('must not call fetch')), /myshopify\.com/);
});

test('parseArgs requires an explicit env file', () => {
  assert.throws(() => parseArgs([]), /env file/);
  assert.deepStrictEqual(parseArgs(['--env', '.env.dev', '--env', '.env', '--no-write']), { envs: ['.env.dev', '.env'], write: false, allowProd: false });
  assert.throws(() => parseArgs(['--wat']), /Unknown argument/);
});
