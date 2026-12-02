// Undoes an applied file import:
//   created products  -> archived in Shopify (reversible; history and orders untouched)
//   updated products  -> previous values re-applied (productSet with the saved input; images from the saved CDN urls)
// Items are processed independently and marked as done one by one, so an interrupted rollback can simply be run again.
const crypto = require('crypto');
const { PRODUCT_SET, PRODUCT_UPDATE_STATUS } = require('../queries');
const { timestampForFile } = require('../utils');
const jobs = require('./jobs');
const { rollbackMediaDir } = require('./media-backup');
const { createStagedUploader } = require('../staged-upload');

const PROVIDER = 'fileimport';

async function archiveProduct(client, gid) {
  const { data } = await client.request(PRODUCT_UPDATE_STATUS, { product: { id: gid, status: 'ARCHIVED' } });
  if (data.productUpdate.userErrors.length) throw new Error('userErrors: ' + JSON.stringify(data.productUpdate.userErrors));
}

async function restoreProduct(client, state, item, fetchImpl) {
  const prevInput = JSON.parse(item.prev_input_json);
  const input = { ...prevInput };
  const row = state.loadProvider(PROVIDER).get(item.provider_product_id);
  let imagesRestored = true;
  if (item.prev_media_json) {
    // images were changed by the import: put the previous ones back
    // our own copy (re-uploaded) when we have it; the old CDN url only as a fallback, it usually no longer works
    const media = JSON.parse(item.prev_media_json);
    input.files = media.map((m) => ({ contentType: 'IMAGE', originalSource: m.sha256 ? `upload:${m.sha256}.${m.ext}` : m.url, alt: m.alt || '' }));
    if (media.some((m) => m.sha256)) {
      // keep the original file name (Shopify adds "_<uuid>" on re-uploads; strip it)
      const names = new Map(media.filter((m) => m.sha256).map((m) => [`${m.sha256}.${m.ext}`,
        decodeURIComponent(new URL(m.url).pathname.split('/').pop()).replace(/\.[^.]+$/, '').replace(/_[0-9a-f-]{36}$/, '') + `.${m.ext}`]));
      input.files = await createStagedUploader({ dir: rollbackMediaDir(item.job_id), names, ...(fetchImpl ? { fetchImpl } : {}) }).resolveFiles(input.files, client);
    }
    if (media.some((m) => !m.sha256)) imagesRestored = false;
  } else {
    delete input.files; // leave media alone
    imagesRestored = !row || row.images_hash === item.prev_images_hash;
  }
  const { data } = await client.request(PRODUCT_SET, { productSet: input, identifier: { id: item.shopify_gid } });
  const res = data.productSet;
  if (res.userErrors && res.userErrors.length) throw new Error('userErrors: ' + JSON.stringify(res.userErrors));
  const product = res.product;
  state.recordVariants(PROVIDER, product.id, product.variants.nodes);
  const wasArchived = item.prev_status === 'archived' || item.prev_status === 'deleted';
  if (wasArchived) await archiveProduct(client, product.id);
  state.recordSynced(PROVIDER, item.provider_product_id, {
    handle: product.handle || prevInput.handle, gid: product.id, contentHash: item.prev_content_hash,
    imagesHash: imagesRestored ? item.prev_images_hash : (row ? row.images_hash : null),
    status: wasArchived ? 'archived' : 'synced',
  });
  state.saveLastInput(PROVIDER, item.provider_product_id, prevInput);
  return { imagesRestored };
}

/**
 * @param opts { state, client, jobId, log?(event, fields), fetchImpl? (image re-uploads; tests) }
 * @returns {{ runId, totals, remaining }}
 */
async function runRollback({ state, client, jobId, log = () => {}, fetchImpl }) {
  const db = state.db;
  const plan = jobs.planRollback(db, jobId);
  const runId = `${timestampForFile()}-${crypto.randomBytes(3).toString('hex')}`;
  const totals = { created: 0, updated: 0, unchanged: 0, archived: 0, deleted: 0, failed: 0 };
  state.startRun(runId, PROVIDER, 'rollback');
  jobs.updateJob(db, jobId, { rollback_run_id: runId });
  const done = db.prepare('UPDATE import_job_item SET rolled_back = 1, rollback_error = ? WHERE job_id = ? AND provider_product_id = ?');
  const failItem = db.prepare('UPDATE import_job_item SET rollback_error = ? WHERE job_id = ? AND provider_product_id = ?');
  let note = null;
  try {
    for (const it of plan.toArchive) {
      try {
        await archiveProduct(client, it.shopify_gid);
        state.setStatus(PROVIDER, it.provider_product_id, 'archived');
        done.run(null, jobId, it.provider_product_id);
        totals.archived++;
        state.event(runId, it.provider_product_id, 'rollback_archive', true);
        log('rollback_archive', { providerId: it.provider_product_id });
      } catch (err) {
        totals.failed++;
        failItem.run(err.message.slice(0, 500), jobId, it.provider_product_id);
        state.event(runId, it.provider_product_id, 'rollback_archive', false, err.message);
      }
      jobs.heartbeat(db, jobId);
    }
    for (const it of plan.toRestore) {
      try {
        const { imagesRestored } = await restoreProduct(client, state, it, fetchImpl);
        done.run(imagesRestored ? null : 'Valores restaurados; las imágenes anteriores no estaban disponibles.', jobId, it.provider_product_id);
        totals.updated++;
        state.event(runId, it.provider_product_id, 'rollback_restore', true);
        log('rollback_restore', { providerId: it.provider_product_id, imagesRestored });
      } catch (err) {
        totals.failed++;
        failItem.run(err.message.slice(0, 500), jobId, it.provider_product_id);
        state.event(runId, it.provider_product_id, 'rollback_restore', false, err.message);
      }
      jobs.heartbeat(db, jobId);
    }
    if (plan.skipped.length) note = `${plan.skipped.length} productos omitidos (modificados después o sin estado previo)`;
  } finally {
    state.finishRun(runId, totals, note);
  }
  const remaining = db.prepare('SELECT COUNT(*) AS n FROM import_job_item WHERE job_id = ? AND rolled_back = 0').get(jobId).n;
  return { runId, totals, remaining, skipped: plan.skipped.length };
}

module.exports = { runRollback, PROVIDER };
