// Cached feed helper: one raw feed file per provider per day under data/<provider>/<date>/sync-feed.json.
const fs = require('fs');
const path = require('path');
const { ensureDir, todayStr } = require('../utils');

/**
 * Returns the cached JSON for today unless `refresh`; otherwise runs `download()` and caches it.
 * The cache is written atomically (tmp file + rename) so a crash never leaves a truncated feed.
 */
async function cachedFeed(provider, download, { refresh = false } = {}) {
  const dir = ensureDir(path.join('data', provider, todayStr()));
  const file = path.join(dir, 'sync-feed.json');
  if (!refresh && fs.existsSync(file)) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  const data = await download();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
  return data;
}

const providerMetafields = (provider, providerId) => ([
  { namespace: 'custom', key: 'provider', type: 'single_line_text_field', value: provider },
  { namespace: 'custom', key: 'provider_id', type: 'single_line_text_field', value: String(providerId) },
]);

module.exports = { cachedFeed, providerMetafields };
