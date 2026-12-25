// Diff + execute engine.
//
// Adapter contract:  { provider: string, load(opts) => Promise<Array<{ providerId, handle, input }>> }
// `input` is a complete ProductSetInput (title, handle, vendor, status, variants, productOptions,
// files, metafields...). The engine decides per product whether to create, update, skip or archive.
//
// Optional adapter flags / hooks (used by file imports):
//   additive: true            never archive/delete products that are missing from the source (partial sources)
//   keepSnapshots: true       remember the last input per product and report the previous state via opts.onItem
//   prepareFiles(files, client)  async; turns local-file placeholders into real URLs just before files are sent
const crypto = require('crypto');
const { createShopifyClient } = require('./client');
const { openState } = require('./state');
const { createRunLogger } = require('./logger');
const { PRODUCT_SET, PRODUCT_UPDATE_STATUS, PRODUCT_DELETE, PRODUCT_MEDIA } = require('./queries');
const { sha256, timestampForFile } = require('./utils');
const { applyCategories } = require('./categories');

/** Shopify caps variant creation per day for big stores (non-Plus, 50k+ variants); every further write fails until it resets. */
const isVariantLimit = (err) => /daily variant creation limit|VARIANT_THROTTLE_EXCEEDED/i.test(
  [err && err.message, ...(((err && err.details) || []).map((d) => `${d.message || ''} ${(d.extensions && d.extensions.code) || ''}`))].join(' '));

function hashes(input) {
  const { files, ...rest } = input;
  return {
    contentHash: sha256(rest),
    imagesHash: sha256((files || []).map((f) => f.originalSource)),
  };
}

/**
 * @param adapter  provider adapter (see contract above)
 * @param opts     { apply, refresh, graceRuns, hardDelete, minFeedRatio, limit, only, quiet, state, stateOptions }
 */
async function runSync(adapter, opts = {}) {
  const {
    apply = false, refresh = false, graceRuns = 3, hardDelete = false,
    minFeedRatio = 0.5, limit = Infinity, only = null, quiet = false, verbose = false, state: sharedState, stateOptions,
    onRunStart = null, onProgress = null, onItem = null, // optional callbacks (file imports)
  } = opts;
  const provider = adapter.provider;
  const runId = `${timestampForFile()}-${crypto.randomBytes(3).toString('hex')}`;
  const log = createRunLogger(provider, runId, { quiet, verbose });
  const state = sharedState || openState(stateOptions); // an open state is reused (and left open); else { url, schema }, defaults from the environment
  const totals = { created: 0, updated: 0, unchanged: 0, archived: 0, deleted: 0, failed: 0 };
  let note = null;
  let unmapped = [];

  log.info('run_start', { runId, mode: apply ? 'apply' : 'dry-run' });

  let started = false;
  try {
    await state.startRun(runId, provider, apply ? 'apply' : 'dry-run');
    started = true;
    if (onRunStart) await onRunStart(runId);

    // 1. feed ------------------------------------------------------------
    let feed = await adapter.load({ refresh });
    if (!Array.isArray(feed) || feed.length === 0) throw new Error('Provider feed is empty; aborting (nothing changed).');
    log.debug('feed_loaded', { count: feed.length, refresh });

    const excluded = require('./exclusions').load(provider);
    if (excluded.size) {
      const before = feed.length;
      feed = feed.filter((f) => !excluded.has(f.providerId));
      if (feed.length !== before) log.info('excluded', { count: before - feed.length, message: 'feed items skipped by data/exclusions.json' });
    }
    if (feed.length === 0) throw new Error('Provider feed is empty after exclusions; aborting (nothing changed).');

    const byId = new Map();
    for (const item of feed) {
      if (byId.has(item.providerId)) {
        log.warn('duplicate_provider_id', { providerId: item.providerId, handle: item.handle });
        continue;
      }
      byId.set(item.providerId, item);
    }
    feed = [...byId.values()];

    // Provider categories -> Shopify tags (global mapping edited in the dashboard).
    // Must happen before hashing so mapping changes propagate as product updates.
    const cats = applyCategories(feed, await state.loadCategoryMap(provider));
    // Full feed only (merge for partial/additive sources); feeds the dashboard's mapping page.
    if (!only) await state.recordCategoriesSeen(provider, cats.seen, { merge: !!adapter.additive });
    unmapped = [...cats.unmapped];
    if (cats.unmapped.size) {
      log.warn('unmapped_categories', { count: cats.unmapped.size, sample: [...cats.unmapped.keys()].slice(0, 10) });
    }
    if (only) feed = feed.filter((f) => f.providerId === only);

    // 2. classify ----------------------------------------------------------
    const known = await state.loadProvider(provider);
    const plan = [];
    for (const item of feed) {
      const row = known.get(item.providerId);
      const h = hashes(item.input);
      let action, reason;
      if (!row || !row.shopify_product_gid) { action = 'create'; reason = row ? 'no shopify gid' : 'not tracked'; }
      else if (row.status !== 'synced') { action = 'update'; reason = `status ${row.status}`; }
      else if (row.content_hash !== h.contentHash || row.images_hash !== h.imagesHash) {
        action = 'update';
        reason = [row.content_hash !== h.contentHash && 'content', row.images_hash !== h.imagesHash && 'images'].filter(Boolean).join('+') + ' changed';
      } else { action = 'unchanged'; reason = 'hashes match'; }
      log.debug('classified', { providerId: item.providerId, handle: item.handle, action, reason });
      plan.push({ item, row, action, ...h });
    }

    // 3. removals ------------------------------------------------------------
    const liveRows = [...known.values()].filter((r) => r.status !== 'archived' && r.status !== 'deleted');
    const feedFull = !only && !adapter.additive;
    const ratioOk = liveRows.length === 0 || (feed.length / liveRows.length) >= minFeedRatio;
    const missing = feedFull ? liveRows.filter((r) => !byId.has(r.provider_product_id)) : [];
    if (missing.length && !ratioOk) {
      log.warn('removals_skipped', { message: `feed has ${feed.length} items vs ${liveRows.length} tracked (< ${minFeedRatio}); suspicious, no removals`, count: missing.length });
      note = 'removals skipped by feed-size guard';
    }

    // 4. execute ---------------------------------------------------------------
    const client = apply ? (opts.client || createShopifyClient()) : null; // opts.client: injectable for tests
    let processed = 0;
    const toProcess = Math.min(limit, plan.filter((p) => p.action !== 'unchanged').length);

    let limitHit = null;
    if (apply) await state.touchSeen(provider, plan.filter((p) => p.action === 'unchanged').map((p) => p.item.providerId));
    for (const p of plan) {
      const { item, row, action } = p;
      if (action === 'unchanged') {
        totals.unchanged++;
        continue;
      }
      if (processed >= limit) continue;
      processed++;

      if (!apply) {
        totals[action === 'create' ? 'created' : 'updated']++;
        log.info(`would_${action}`, { providerId: item.providerId, handle: item.handle, images: (item.input.files || []).length });
        continue;
      }

      try {
        const input = { ...item.input };
        // Skip media upload when images did not change (omitting `files` leaves media intact).
        const sendFiles = action === 'create' || !row || row.images_hash !== p.imagesHash || row.status !== 'synced';
        if (!sendFiles) delete input.files;
        // The supplier renamed the product: keep the old storefront URL working with a 301 to the new one.
        if (action === 'update' && row && row.shopify_product_gid && row.handle && row.handle !== item.handle) input.redirectNewHandle = true;

        // Before overwriting an existing product, remember how to undo it (file imports).
        let prev = null;
        if (adapter.keepSnapshots && action === 'update' && row && row.shopify_product_gid) {
          prev = {
            input: await state.getLastInput(provider, item.providerId),
            media: null,
            contentHash: row.content_hash, imagesHash: row.images_hash, status: row.status,
          };
          if (sendFiles) {
            try {
              const { data: md } = await client.request(PRODUCT_MEDIA, { id: row.shopify_product_gid });
              prev.media = ((md.product && md.product.media.nodes) || [])
                .filter((m) => m.image && m.image.url).map((m) => ({ url: m.image.url, alt: m.alt || '' }));
              // Shopify drops the old files once the media is replaced: keep our own copy while the urls still work.
              if (adapter.backupMedia && prev.media.length) prev.media = await adapter.backupMedia(prev.media);
            } catch (e) {
              log.warn('prev_media_unavailable', { providerId: item.providerId, handle: item.handle, message: e.message });
            }
          }
        }
        if (sendFiles && input.files && adapter.prepareFiles) input.files = await adapter.prepareFiles(input.files, client);

        const identifier = row && row.shopify_product_gid ? { id: row.shopify_product_gid } : { handle: item.handle };
        const t0 = Date.now();
        const { data, cost } = await client.request(PRODUCT_SET, { productSet: input, identifier });
        log.debug('shopify_request', { providerId: item.providerId, handle: item.handle, ms: Date.now() - t0,
          cost: cost && cost.actualQueryCost, available: cost && cost.throttleStatus && cost.throttleStatus.currentlyAvailable, sentFiles: sendFiles });
        const result = data.productSet;
        if (result.userErrors && result.userErrors.length) {
          throw new Error('userErrors: ' + JSON.stringify(result.userErrors));
        }
        const product = result.product;
        await state.recordVariants(provider, product.id, product.variants.nodes);
        // Persist images_hash only if files were actually sent, otherwise keep the old one.
        await state.recordSynced(provider, item.providerId, {
          handle: product.handle || item.handle, gid: product.id, contentHash: p.contentHash,
          imagesHash: sendFiles ? p.imagesHash : row.images_hash,
        });
        if (adapter.keepSnapshots) {
          const { files, ...withoutFiles } = item.input;
          await state.saveLastInput(provider, item.providerId, withoutFiles);
          if (onItem) await onItem({ providerId: item.providerId, action, gid: product.id, prev });
        }
        const failedMedia = (product.media ? product.media.nodes : []).filter((m) => m.status === 'FAILED').length;
        totals[action === 'create' ? 'created' : 'updated']++;
        await state.event(runId, item.providerId, action, true, null, cost && cost.actualQueryCost);
        log.info(action, { providerId: item.providerId, handle: item.handle, gid: product.id,
          cost: cost && cost.actualQueryCost, mediaFailed: failedMedia || undefined });
      } catch (err) {
        if (err.isDatabaseError) throw err; // not the product's fault: stop the run
        if (isVariantLimit(err)) {
          // Not this product's fault and not worth retrying today: leave it (and everything after it) pending for the next run.
          limitHit = { providerId: item.providerId, pending: toProcess - processed + 1 };
          await state.event(runId, item.providerId, action, false, 'Daily variant creation limit reached');
          log.warn('variant_limit', { providerId: item.providerId, handle: item.handle, pending: limitHit.pending,
            message: 'Shopify daily variant creation limit reached; stopping. Run again after it resets (24 h).' });
          break;
        }
        totals.failed++;
        await state.recordFailed(provider, item.providerId, item.handle, err.message);
        await state.event(runId, item.providerId, action, false, err.message);
        log.error('failed', { providerId: item.providerId, handle: item.handle, action, message: err.message });
      }
      if (onProgress) await onProgress({ done: processed, total: toProcess });
    }

    if (limitHit) note = `stopped: Shopify daily variant creation limit reached; ${limitHit.pending} product(s) still pending, run again after 24 h`;

    // 5. removals (missing from feed) ------------------------------------------------
    if (ratioOk) {
      for (const r of missing) {
        const nextCount = r.missing_count + 1;
        const due = nextCount >= graceRuns;
        if (!apply) {
          log.info(due ? (hardDelete ? 'would_delete' : 'would_archive') : 'would_mark_missing',
            { providerId: r.provider_product_id, handle: r.handle, missingRuns: nextCount, graceRuns });
          if (due) totals[hardDelete ? 'deleted' : 'archived']++;
          continue;
        }
        await state.setMissing(provider, r.provider_product_id, nextCount);
        if (!due) {
          log.info('missing', { providerId: r.provider_product_id, handle: r.handle, missingRuns: nextCount, graceRuns });
          continue;
        }
        try {
          if (r.shopify_product_gid) {
            const client2 = client || createShopifyClient();
            if (hardDelete) {
              const { data } = await client2.request(PRODUCT_DELETE, { input: { id: r.shopify_product_gid } });
              if (data.productDelete.userErrors.length) throw new Error(JSON.stringify(data.productDelete.userErrors));
            } else {
              const { data } = await client2.request(PRODUCT_UPDATE_STATUS, { product: { id: r.shopify_product_gid, status: 'ARCHIVED' } });
              if (data.productUpdate.userErrors.length) throw new Error(JSON.stringify(data.productUpdate.userErrors));
            }
          }
          await state.setStatus(provider, r.provider_product_id, hardDelete ? 'deleted' : 'archived');
          totals[hardDelete ? 'deleted' : 'archived']++;
          await state.event(runId, r.provider_product_id, hardDelete ? 'delete' : 'archive', true);
          log.info(hardDelete ? 'delete' : 'archive', { providerId: r.provider_product_id, handle: r.handle });
        } catch (err) {
          if (err.isDatabaseError) throw err;
          totals.failed++;
          await state.event(runId, r.provider_product_id, 'remove', false, err.message);
          log.error('remove_failed', { providerId: r.provider_product_id, handle: r.handle, message: err.message });
        }
      }
    }

    log.info('run_end', { runId, ...totals, logFile: log.file });
    return { runId, totals, logFile: log.file, note, unmapped };
  } catch (err) {
    log.error('run_aborted', { message: err.message });
    note = `aborted: ${err.message}`;
    throw err;
  } finally {
    // must not hide the original error when the database itself is what failed
    if (started) await state.finishRun(runId, totals, note).catch((e) => log.error('run_not_closed', { message: e.message }));
    if (!sharedState) await state.close();
  }
}

module.exports = { runSync, hashes, isVariantLimit };
