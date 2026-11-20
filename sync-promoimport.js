// Usage: node sync-promoimport.js [--dry-run|--apply] [--refresh] [--verbose|--quiet] [--limit N] [--only ID] [--grace-runs N] [--hard-delete]
require('./sync/cli').cli(require('./sync/providers/promoimport'));
