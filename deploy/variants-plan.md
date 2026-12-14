# Plan: one Shopify variant per product; the print type moves to the theme

## Context
Every product from the four suppliers and the file import is created with the same 9 "Tipo de Impresión" variants (`buildPrintVariants`, `sync/utils.js:75`), all with identical price, stock and SKU suffix `-00..-08`. That is about 57,000 variants for ~6,300 products, which (a) puts the store over Shopify's 50,000-variant threshold, so only ~1,000 variants can be *created* per day (~110 products/day; this stopped the March run and shapes the whole production rollout), and (b) multiplies the size of every `productSet` and the inventory writes by 9. The 9 values carry no data (the variants don't differ in price or stock); they exist only so the customer can pick a print type, which today the theme's variant picker and a quote plugin (skips the cart) read.

Decisions (confirmed with the user): keep the print choice for customers; the theme can be edited by the user; the suppliers' real colour/size variants are **out of scope** for now.

Goal: products have **one variant**; the theme offers the print type from a shop-wide list and sends it with the quote. This takes the store far below 50,000 variants (~6,300), so the daily creation limit stops applying, and syncs get lighter.

## Approach

### 1. Sync: a variant mode (`sync/utils.js` + the 5 adapters)
- New `buildVariants({skuPrefix, providerId, price, quantity, locationId})` that returns `buildPrintVariants(...)` when `VARIANT_MODE=print9` (default, today's behaviour) and a **single variant** when `VARIANT_MODE=single`: SKU `<prefix>-<id>-00` (same as today's first variant, so seeding by first-variant SKU keeps working), one price, one inventory quantity, option `Title` / `Default Title` (see Experiment A; the alternative is keeping option "Tipo de Impresión" with only "Sin impresión").
- Switch the call sites to `buildVariants`: `sync/providers/{zecat,promoimport,stocksur,globalpromoitems,fileimport}.js` (one-line change each). `buildPrintVariants` and `printTypesArray` stay exported (tests, `print9` mode).
- `sync/state.js` `recordVariants`: after a successful `productSet`, delete `variant_sync` rows of that product whose SKU is no longer returned (write-only bookkeeping, nothing reads it; avoids stale rows).
- Variants are part of the content hash, so no extra migration pass: seeded products have an empty `content_hash`, the **first apply already updates every product**, and with `VARIANT_MODE=single` that same update converts it (productSet deletes the 8 other variants; deleting is not limited).
- `deploy/setup.md` (3b step 6 and "Shopify's daily variant creation limit": note it no longer applies once converted), `vps-checklist.md`, the file-import template text ("standard 9 print variants" in `sync/file-import/template.js` and setup.md), `.env` example line `VARIANT_MODE`.
- Preflight: one informational line "Variant mode: single|print9".

### 2. Theme (user edits; spec to hand over)
- Theme setting (Customizer, textarea, one value per line) "Tipos de impresión" with the 9 current values. No API scopes needed and no sync change when the list changes.
- Product page: if the product has the 9-value option, show the existing variant picker (**theme works with both modes, so it ships first**); if it has a single variant, show a `<select name="properties[Tipo de Impresión]">` built from the setting.
- Quote form/plugin: make sure the property reaches the quote. This is the one unknown: if the plugin sends only the variant, fall back to appending the choice to the quote's message/note field in the theme JS. Confirm with the plugin vendor or a test.
- Test on a duplicate (unpublished) theme first.

### 3. Rollout (order matters)
1. Experiments A and B below (dev store / one production product on the preview theme).
2. Theme change live, supporting both modes.
3. Code merged with `VARIANT_MODE=print9` default (no behaviour change).
4. Production seed as planned, then the first rollout batches with `VARIANT_MODE=single` in the VPS `.env` (the same `--limit 3` → check storefront and a quote → `--limit 100` → full run).
5. If anything is wrong: set `VARIANT_MODE=print9` and run again; below 50,000 variants there is no creation cap, so re-creating the 8 variants is quick.

## Experiments before building (read-only on production)
- **A (dev store, scripted):** create a product with 9 variants, then `productSet` with one. Check: variant `-00` keeps its gid (updated, not recreated), the other 8 are deleted, `Default Title` vs keeping the option, inventory quantity, handle unchanged. Decides the exact single-variant shape.
- **B (quote plugin):** on the duplicate theme, with one converted product, send a quote with the print type as a line-item property and check what the plugin delivers. Decides property vs note fallback.
- **C (limit):** watch the first batch: whether a conversion (1 variant created, 8 deleted) counts against the daily cap while the store is still above 50,000. The engine already stops cleanly and resumes next day.

## Files
Modify: `sync/utils.js`, `sync/providers/zecat.js`, `promoimport.js`, `stocksur.js`, `globalpromoitems.js`, `fileimport.js`, `sync/state.js`, `sync/preflight.js`, `sync/file-import/template.js`, `deploy/setup.md`, `deploy/vps-checklist.md`, `test/file-import.test.js` (asserts 9 variants, line 124), new `test/variants.test.js`.
Reuse: `buildPrintVariants`, `engine.js` variant-limit stop (`isVariantLimit`), seed script (matches by first-variant SKU, unchanged).

## Verification
1. `npm test`: new tests for both modes (SKU `-00`, price, one inventory quantity, option shape; `print9` identical to today), `recordVariants` pruning, file import in both modes.
2. Dev store: run one provider with `single` after a `print9` run: variants shrink to one, ids/handles/images unchanged, second run `unchanged`, switching back to `print9` restores 9.
3. Production (after the VPS exists): `--limit 3` per provider, check in Shopify admin (1 variant, SKU `…-00`, stock, price), on the preview theme (print select shows, quote arrives with the print type), then `--limit 100` and the full run; confirm the store's total variant count drops below 50,000.
