// Shopify Admin client: no request logging (so the token is never written anywhere),
// throws on any error, retries throttling / 5xx, and paces by GraphQL cost.
const { createAdminApiClient } = require('@shopify/admin-api-client');
const { sleep, requireEnv } = require('./utils');
const { createTokenProvider } = require('./shopify-token');

/** opts: maxRetries; tokens / createAdmin are injectable for tests. */
function createShopifyClient({ maxRetries = 5, tokens, createAdmin = createAdminApiClient } = {}) {
  requireEnv('SHOPIFY_STORE_DOMAIN', 'SHOPIFY_API_VERSION');
  tokens = tokens || createTokenProvider(); // throws a clear message when no credentials are configured

  // admin-api-client takes a fixed token, so it is rebuilt whenever the (renewed) token changes
  let admin = null;
  let adminToken = null;
  async function getAdmin() {
    const token = await tokens.get();
    if (!admin || token !== adminToken) {
      admin = createAdmin({ storeDomain: process.env.SHOPIFY_STORE_DOMAIN, apiVersion: process.env.SHOPIFY_API_VERSION, accessToken: token });
      adminToken = token;
    }
    return admin;
  }
  const isUnauthorized = (res) => !!(res.errors && res.errors.networkStatusCode === 401);

  let lastCost = null; // extensions.cost from the previous call

  /** Wait until the bucket has enough points for the next call. */
  async function pace() {
    if (!lastCost || !lastCost.throttleStatus) return;
    const { currentlyAvailable, restoreRate } = lastCost.throttleStatus;
    const needed = lastCost.requestedQueryCost || 100;
    if (currentlyAvailable < needed && restoreRate > 0) {
      await sleep(Math.ceil(((needed - currentlyAvailable) / restoreRate) * 1000) + 100);
    }
  }

  const isThrottled = (res) =>
    (res.errors && (res.errors.networkStatusCode === 429 || res.errors.networkStatusCode >= 500)) ||
    (res.errors && Array.isArray(res.errors.graphQLErrors) &&
      res.errors.graphQLErrors.some((e) => (e.extensions && e.extensions.code === 'THROTTLED')));

  /**
   * @returns {Promise<{data:any, cost:any}>}
   * @throws Error with `.retryable=false` on a non-recoverable failure.
   */
  async function request(query, variables) {
    let attempt = 0;
    let reauthed = false;
    for (;;) {
      await pace();
      let res;
      try {
        res = await (await getAdmin()).request(query, { variables });
      } catch (err) {
        if (!reauthed && err && err.status === 401 && tokens.mode === 'managed') { reauthed = true; tokens.invalidate(); continue; }
        if (attempt++ >= maxRetries) throw err;
        await sleep(Math.min(30000, 1000 * 2 ** attempt));
        continue;
      }
      if (res.extensions && res.extensions.cost) lastCost = res.extensions.cost;
      if (res.errors) {
        if (!reauthed && isUnauthorized(res) && tokens.mode === 'managed') { reauthed = true; tokens.invalidate(); continue; } // renew once, then retry
        if (isThrottled(res) && attempt++ < maxRetries) {
          await sleep(Math.min(30000, 1000 * 2 ** attempt));
          continue;
        }
        const e = new Error(`Shopify request failed: ${res.errors.message || 'unknown error'}`);
        e.details = res.errors.graphQLErrors || null;
        throw e;
      }
      return { data: res.data, cost: res.extensions && res.extensions.cost };
    }
  }

  return { request };
}

module.exports = { createShopifyClient };
