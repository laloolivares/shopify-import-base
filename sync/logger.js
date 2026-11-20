// Per-run structured JSONL logger. One line per event, secrets redacted.
const fs = require('fs');
const path = require('path');
const { ensureDir } = require('./utils');

const SECRET_PATTERNS = [/shpat_[A-Za-z0-9]+/g, /shpca_[A-Za-z0-9]+/g, /Bearer\s+[A-Za-z0-9._~+\/=-]+/g, /(auth_?token|token|access_?token)=([^&\s"]+)/gi];

function redact(text) {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out;
}

function createRunLogger(provider, runId, { quiet = false, verbose = false } = {}) {
  const dir = ensureDir(path.join('data', provider, 'runs'));
  const file = path.join(dir, `${runId}.jsonl`);

  const write = (level, event, fields = {}) => {
    const line = redact(JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }));
    fs.appendFileSync(file, line + '\n');
    const show = level === 'error' || (level === 'debug' ? verbose : !quiet);
    if (show) {
      const tag = fields.handle ? ` ${fields.handle}` : '';
      const msg = fields.message ? ` ${fields.message}` : '';
      let extra = '';
      if (verbose) {
        const { handle, message, ...rest } = fields;
        if (Object.keys(rest).length) extra = ' ' + redact(JSON.stringify(rest));
      }
      (level === 'error' ? console.error : console.log)(redact(`[${level}] ${event}${tag}${msg}${extra}`));
    }
  };

  return {
    file,
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}

module.exports = { createRunLogger, redact };
