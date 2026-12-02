// Products the sync must ignore: feed items listed here are never created or updated, and a tracked product whose
// id is excluded follows the normal "missing from the feed" rules (archived after the grace runs).
// File: data/exclusions.json (override with EXCLUSIONS_FILE), shape { "<provider>": { "<providerId>": "reason" } }.
const fs = require('fs');
const path = require('path');

const file = () => process.env.EXCLUSIONS_FILE || path.join('data', 'exclusions.json');

function read() {
  try { return JSON.parse(fs.readFileSync(file(), 'utf8')) || {}; } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`Cannot read ${file()}: ${e.message}`); // a broken file must not silently re-enable excluded products
  }
}

/** @returns {Set<string>} excluded provider ids for a provider */
const load = (provider) => new Set(Object.keys(read()[provider] || {}));

function write(all) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n');
  fs.renameSync(tmp, file());
}

function add(provider, ids, reason) {
  const all = read();
  all[provider] = all[provider] || {};
  for (const id of ids) all[provider][id] = reason;
  write(all);
}

function remove(provider, ids) {
  const all = read();
  for (const id of ids) if (all[provider]) delete all[provider][id];
  write(all);
}

module.exports = { load, add, remove, file };
