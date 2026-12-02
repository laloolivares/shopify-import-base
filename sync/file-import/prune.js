// Retention for file imports (run from deploy/cleanup-data.sh):
//   - uploaded files / extracted images of jobs older than KEEP_DAYS (default 14) are deleted
//   - rollback data older than ROLLBACK_DAYS (default 30) is deleted, so rollback is no longer offered
// Job rows themselves are kept as history. Rollback never depends on the local files.
const fs = require('fs');
const path = require('path');
const { openState } = require('../state');
const jobs = require('./jobs');

const keepDays = parseInt(process.env.KEEP_DAYS, 10) || 14;
const state = openState(process.env.SYNC_DB || undefined);
jobs.pruneOld(state.db, { keepDays, rollbackDays: jobs.ROLLBACK_DAYS });
// leftovers of interrupted uploads
const tmp = path.join(jobs.UPLOADS_ROOT, '_tmp');
if (fs.existsSync(tmp)) {
  for (const f of fs.readdirSync(tmp)) {
    const p = path.join(tmp, f);
    if (Date.now() - fs.statSync(p).mtimeMs > 86400000) fs.rmSync(p, { recursive: true, force: true });
  }
}
state.close();
