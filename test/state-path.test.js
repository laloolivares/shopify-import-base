const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { openState } = require('../sync/state');
const { tmpDir } = require('./helpers');

test('openState uses SYNC_DB when no file is given (same setting as the dashboard)', () => {
  const file = path.join(tmpDir('state-path-'), 'custom.sqlite3');
  const prev = process.env.SYNC_DB;
  process.env.SYNC_DB = file;
  try {
    openState().close();
    assert.ok(fs.existsSync(file));
  } finally {
    if (prev === undefined) delete process.env.SYNC_DB; else process.env.SYNC_DB = prev;
  }
});
