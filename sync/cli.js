// Shared CLI for the sync-<provider>.js entry points.
require('dotenv').config();
const { runSync } = require('./engine');

function parseArgs(argv) {
  const o = { apply: false, refresh: false, hardDelete: false, graceRuns: 3, minFeedRatio: 0.5, limit: Infinity, only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--dry-run') o.apply = false;
    else if (a === '--refresh') o.refresh = true;
    else if (a === '--hard-delete') o.hardDelete = true;
    else if (a === '--grace-runs') o.graceRuns = parseInt(argv[++i], 10);
    else if (a === '--min-feed-ratio') o.minFeedRatio = parseFloat(argv[++i]);
    else if (a === '--limit') o.limit = parseInt(argv[++i], 10);
    else if (a === '--only') o.only = argv[++i];
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--verbose') o.verbose = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (o.quiet && o.verbose) throw new Error('--quiet and --verbose cannot be used together');
  return o;
}

async function main(adapter) {
  const opts = parseArgs(process.argv.slice(2));
  console.log(`${adapter.provider}: ${opts.apply ? 'APPLY' : 'dry-run (no Shopify calls; pass --apply to write)'}`);
  const { totals, logFile, note } = await runSync(adapter, opts);
  console.log('\nSummary', JSON.stringify(totals), note ? `(${note})` : '');
  console.log('Run log:', logFile);
}

function cli(adapter) {
  main(adapter).catch((err) => { console.error(err.message); process.exit(1); });
}

module.exports = { cli, parseArgs };
