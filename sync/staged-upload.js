// Uploads local image files to Shopify's own storage (stagedUploadsCreate -> POST -> resourceUrl),
// so the product can reference them as an `originalSource` URL. We host nothing ourselves.
//
// Sources that are local files use the placeholder  upload:<sha256>.<ext>  (stable across runs, which
// keeps the engine's images_hash stable, so unchanged images are never re-uploaded).
const fs = require('fs');
const path = require('path');
const { STAGED_UPLOADS_CREATE } = require('./queries');

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
const PREFIX = 'upload:';
const BATCH = 20;

const isUpload = (src) => typeof src === 'string' && src.startsWith(PREFIX);
const safeName = (n, fallback) => String(n || fallback).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || fallback;

/**
 * @param dir    folder with <sha256>.<ext> files
 * @param names  Map(`<sha256>.<ext>` -> original file name) used only for filenames/messages
 * @param fetchImpl injectable for tests
 */
function createStagedUploader({ dir, names = new Map(), fetchImpl = fetch }) {
  const cache = new Map(); // key -> resourceUrl (one upload per distinct image per run)

  async function postFile(target, key, filePath) {
    const ext = key.split('.').pop();
    const buf = await fs.promises.readFile(filePath);
    const form = new FormData();
    for (const p of target.parameters) form.append(p.name, p.value);
    form.append('file', new Blob([buf], { type: MIME[ext] || 'application/octet-stream' }), safeName(names.get(key), key));
    let lastStatus = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetchImpl(target.url, { method: 'POST', body: form });
      lastStatus = res.status;
      if (res.ok) return;
      if (res.status < 500 && res.status !== 429) break; // not retryable
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
    throw new Error(`No se pudo subir la imagen "${names.get(key) || key}" a Shopify (HTTP ${lastStatus}).`);
  }

  /** files: ProductSetInput `files` entries. Returns the same list with upload: sources replaced by URLs. */
  async function resolveFiles(files, client) {
    const pending = [...new Set(files.map((f) => f.originalSource).filter(isUpload).map((s) => s.slice(PREFIX.length)))]
      .filter((k) => !cache.has(k));

    for (let i = 0; i < pending.length; i += BATCH) {
      const keys = pending.slice(i, i + BATCH);
      const stat = keys.map((k) => ({ k, p: path.join(dir, k) }));
      for (const { k, p } of stat) if (!fs.existsSync(p)) throw new Error(`Falta el archivo de imagen "${names.get(k) || k}" en el servidor.`);
      const input = stat.map(({ k, p }) => ({
        resource: 'IMAGE', filename: safeName(names.get(k), k), mimeType: MIME[k.split('.').pop()] || 'image/jpeg',
        httpMethod: 'POST', fileSize: String(fs.statSync(p).size),
      }));
      const { data } = await client.request(STAGED_UPLOADS_CREATE, { input });
      const res = data.stagedUploadsCreate;
      if (res.userErrors && res.userErrors.length) throw new Error('No se pudieron reservar las subidas de imágenes: ' + res.userErrors.map((e) => e.message).join('; '));
      if (res.stagedTargets.length !== keys.length) throw new Error('Shopify devolvió una cantidad inesperada de destinos de subida.');
      for (let j = 0; j < keys.length; j++) {
        await postFile(res.stagedTargets[j], keys[j], stat[j].p);
        cache.set(keys[j], res.stagedTargets[j].resourceUrl);
      }
    }
    return files.map((f) => (isUpload(f.originalSource) ? { ...f, originalSource: cache.get(f.originalSource.slice(PREFIX.length)) } : f));
  }

  return { resolveFiles, cache };
}

module.exports = { createStagedUploader, isUpload, PREFIX };
