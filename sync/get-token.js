#!/usr/bin/env node
// Exchanges a Dev Dashboard app's Client ID / Client secret for an Admin API access token
// (client credentials grant) and writes it into an env file as SHOPIFY_STORE_TOKEN.
// The token is never printed. These tokens expire (~24 h): run it again to refresh.
//
//   node sync/get-token.js --env .env.dev                 # exchange + write
//   node sync/get-token.js --env .env --env .env.dev      # same store in several files
//   node sync/get-token.js --env .env.dev --no-write      # just check that the credentials work
//
// Reads from the env file: SHOPIFY_STORE_DOMAIN, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET.
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { DOMAIN_RE, exchangeToken } = require('./shopify-token');

/** Replaces `KEY=...` in an env file's text, or appends it. Other lines are left untouched. */
function setEnvVar(text, key, value) {
  const line = `${key}=${value}`;
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=.*$`, 'm');
  if (re.test(text)) return text.replace(re, line);
  return text + (text === '' || text.endsWith('\n') ? '' : '\n') + line + '\n';
}

function writeEnvFile(file, text) {
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file); // atomic: a crash never leaves a half-written env file
}

function parseArgs(argv) {
  const o = { envs: [], write: true, allowProd: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--env') o.envs.push(argv[++i]);
    else if (a === '--no-write') o.write = false;
    else if (a === '--allow-prod') o.allowProd = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!o.envs.length || o.envs.some((e) => !e)) throw new Error('Pass the env file to use, e.g.  --env .env.dev');
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  for (const f of o.envs) {
    if (!fs.existsSync(f)) throw new Error(`${f} does not exist.`);
    if (/prod/i.test(path.basename(f)) && !o.allowProd) throw new Error(`Refusing to touch ${f}: it looks like a production file (pass --allow-prod if that is really intended).`);
  }
  const first = dotenv.parse(fs.readFileSync(o.envs[0]));
  const { SHOPIFY_STORE_DOMAIN: domain, SHOPIFY_CLIENT_ID: id, SHOPIFY_CLIENT_SECRET: secret } = first;
  const missing = ['SHOPIFY_STORE_DOMAIN', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET'].filter((k) => !first[k]);
  if (missing.length) throw new Error(`${o.envs[0]} is missing: ${missing.join(', ')}`);
  for (const f of o.envs.slice(1)) {
    if (dotenv.parse(fs.readFileSync(f)).SHOPIFY_STORE_DOMAIN !== domain) throw new Error(`${f} points at a different store than ${o.envs[0]}; run the script separately for each store.`);
  }

  console.log(`Store: ${domain}`);
  const { token, scopes, expiresIn } = await exchangeToken(domain, id, secret);
  console.log(`Token received (${token.slice(0, 6)}…, not shown). Scopes: ${scopes.join(', ') || '(none reported)'}`);
  if (expiresIn) console.log(`Expires in about ${Math.round(expiresIn / 3600)} h: run this command again to refresh it.`);

  if (!o.write) { console.log('--no-write: nothing was saved.'); return; }
  for (const f of o.envs) {
    writeEnvFile(f, setEnvVar(fs.readFileSync(f, 'utf8'), 'SHOPIFY_STORE_TOKEN', token));
    console.log(`Saved SHOPIFY_STORE_TOKEN in ${f}`);
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { DOMAIN_RE, setEnvVar, exchangeToken, parseArgs };
