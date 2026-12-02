// Shopify deletes a product's old image files when productSet replaces its media, so the CDN urls we saw before
// the update stop working. To be able to roll an update back we keep our own copy of the images being replaced
// (content-addressed, under data/rollback-media/<jobId>/) and re-upload them on rollback.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sniffImage } = require('./zip');

const ROOT = process.env.ROLLBACK_MEDIA_DIR || path.join(__dirname, '..', '..', 'data', 'rollback-media');
const MAX_BYTES = 20 * 1024 * 1024; // Shopify's own limit per image
const rollbackMediaDir = (jobId) => path.join(ROOT, jobId);

/**
 * @returns {(media: {url, alt}[]) => Promise<{url, alt, sha256?, ext?}[]>}  entries that could not be saved keep only url/alt
 */
function createMediaBackup({ jobId, fetchImpl = fetch }) {
  const dir = rollbackMediaDir(jobId);
  return async function backup(media) {
    const out = [];
    for (const m of media) {
      try {
        const u = new URL(m.url);
        if (u.protocol !== 'https:') throw new Error('not https');
        const res = await fetchImpl(m.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_BYTES) throw new Error('too large');
        const ext = sniffImage(buf);
        if (!ext) throw new Error('not an image');
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${sha256}.${ext}`), buf);
        out.push({ url: m.url, alt: m.alt, sha256, ext });
      } catch {
        out.push({ url: m.url, alt: m.alt });
      }
    }
    return out;
  };
}

module.exports = { createMediaBackup, rollbackMediaDir, ROOT };
