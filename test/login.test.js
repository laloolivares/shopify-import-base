// The real dashboard process against local Supabase Auth.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawn } = require('child_process');
const path = require('path');
const { sleep } = require('../sync/utils');
const { useTestSchema } = require('./db-helper');
useTestSchema();

const ROOT = path.join(__dirname, '..');
const PORT = 3600 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const email = `test-${Date.now()}@example.test`;
const password = `pw-${Math.random().toString(36).slice(2)}-long-enough`;
let server;
let users;

function localKeys() {
  const out = execFileSync('supabase', ['status', '-o', 'env'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  const vars = Object.fromEntries([...out.matchAll(/^([A-Z_]+)="(.*)"$/gm)].map((m) => [m[1], m[2]]));
  return { SUPABASE_URL: vars.API_URL, SUPABASE_PUBLISHABLE_KEY: vars.PUBLISHABLE_KEY || vars.ANON_KEY, SUPABASE_SECRET_KEY: vars.SECRET_KEY || vars.SERVICE_ROLE_KEY };
}

const login = (mail, pw) => fetch(`${BASE}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ email: mail, password: pw }) });
const cookies = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

before(async () => {
  Object.assign(process.env, localKeys());
  users = require('../dashboard/users');
  await users.run('add', email, password);
  server = spawn(process.execPath, ['dashboard/server.js'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, DOTENV_PATH: '/dev/null', SESSION_SECRET: 'test-secret', DASHBOARD_PORT: String(PORT), DASHBOARD_HOST: '127.0.0.1', NODE_ENV: 'test' },
  });
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${BASE}/healthz`).then((r) => r.ok, () => false)) return;
    await sleep(100);
  }
  throw new Error('dashboard did not start');
});

after(async () => {
  if (server) server.kill();
  if (users) await users.run('remove', email).catch(() => {});
});

test('a user signs in and reaches the pages; the cookie holds no Supabase token', async () => {
  const res = await login(email, password);
  assert.strictEqual(res.status, 302);
  assert.strictEqual(res.headers.get('location'), '/');
  const session = cookies(res);
  const payload = Buffer.from(/sid=([^;]+)/.exec(session)[1], 'base64').toString();
  assert.deepStrictEqual(Object.keys(JSON.parse(payload).user).sort(), ['email', 'id']);
  for (const page of ['/', '/runs', '/products', '/categories', '/imports', '/feeds/globalpromoitems']) {
    assert.strictEqual((await fetch(`${BASE}${page}`, { headers: { cookie: session } })).status, 200, page);
  }
});

test('wrong password and unknown address are refused alike', async () => {
  for (const res of [await login(email, 'not-the-password'), await login('nobody@example.test', password)]) {
    assert.strictEqual(res.status, 401);
    assert.match(await res.text(), /Credenciales inválidas/);
  }
});

test('public sign-up is off', async () => {
  const { supabase } = require('../dashboard/auth');
  const { error } = await supabase(process.env.SUPABASE_PUBLISHABLE_KEY).auth.signUp({ email: 'intruder@example.test', password });
  assert.ok(error);
});

test('passwords are reset and users removed from the server script', async () => {
  const next = `${password}-changed`;
  await users.run('reset', email, next);
  assert.strictEqual((await login(email, next)).status, 302);
  await assert.rejects(users.run('add', email, next), /already exists/);
  await assert.rejects(users.run('reset', email, 'short'), /at least/);
  await users.run('remove', email);
  assert.strictEqual((await login(email, next)).status, 401);
});
