#!/usr/bin/env bash
# Deletes dated feed folders (data/<provider>/YYYY-MM-DD) and run logs older than KEEP_DAYS. Never touches data/databases or hand-maintained feeds.
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/shopify-sync}"
KEEP_DAYS="${KEEP_DAYS:-14}"
DATA="$APP_DIR/data"
[ -d "$DATA" ] || exit 0
find "$DATA" -mindepth 2 -maxdepth 2 -type d -regex '.*/[0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\}' -mtime +"$KEEP_DAYS" -print -exec rm -rf {} +
find "$DATA" -mindepth 3 -maxdepth 3 -path '*/runs/*.jsonl' -type f -mtime +"$KEEP_DAYS" -print -delete
# File imports (dashboard uploads): delete uploaded files after KEEP_DAYS, rollback data after ROLLBACK_DAYS (default 30)
if [ -f "$APP_DIR/sync/file-import/prune.js" ]; then
  (cd "$APP_DIR" && KEEP_DAYS="$KEEP_DAYS" node sync/file-import/prune.js)
fi
