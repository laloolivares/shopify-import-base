// Turns each product's raw provider categories into Shopify tags, using the global mapping
// (table category_map, edited from the dashboard). Runs before hashing, so a mapping change
// makes the affected products "update" on the next run.
const FALLBACK_LABEL = 'Otros';

const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

/** Normalizes a raw list (or delimited string) of category names: trimmed, non-empty, unique. */
function cleanCategories(values, delimiter) {
  const list = typeof values === 'string' ? values.split(delimiter) : (values || []);
  return [...new Set(list.map(clean).filter(Boolean))];
}

// Shopify tags cannot contain commas; the legacy importers swapped them for a low comma.
const safeTag = (label) => clean(label).replace(/,/g, '‚');

/**
 * Mutates every item: sets input.tags and the custom.product_category metafield.
 * @param items  adapter output ({ providerId, categories, input })
 * @param map    Map(categoryName -> { label, ignored }) from state.loadCategoryMap
 * @returns { seen: Map(name -> productCount), unmapped: Map(name -> productCount) }
 */
function applyCategories(items, map) {
  const seen = new Map();
  const unmapped = new Map();
  for (const item of items) {
    const tags = [];
    for (const name of item.categories || []) {
      seen.set(name, (seen.get(name) || 0) + 1);
      const m = map.get(name);
      if (!m) { unmapped.set(name, (unmapped.get(name) || 0) + 1); continue; }
      if (m.ignored || !m.label) continue;
      const tag = safeTag(m.label);
      if (tag && !tags.includes(tag)) tags.push(tag);
    }
    const finalTags = tags.length ? tags : [FALLBACK_LABEL];
    item.input.tags = finalTags;
    // Same metafield the legacy importers wrote (no `type`: relies on the store's definition).
    item.input.metafields = [
      ...(item.input.metafields || []).filter((f) => !(f.namespace === 'custom' && f.key === 'product_category')),
      { namespace: 'custom', key: 'product_category', value: JSON.stringify(finalTags) },
    ];
  }
  return { seen, unmapped };
}

module.exports = { applyCategories, cleanCategories, FALLBACK_LABEL };
