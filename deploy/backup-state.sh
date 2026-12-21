#!/usr/bin/env bash
# Daily backup of the sync data: pg_dump of the database schema plus data/exclusions.json. Keeps KEEP_DAYS days.
# Optional off-server copy: BACKUP_RCLONE_REMOTE (e.g. b2:bucket/shopify-sync). Restore: deploy/supabase.md.
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/shopify-sync}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/shopify-sync}"
KEEP_DAYS="${KEEP_DAYS:-14}"
mkdir -p "$BACKUP_DIR"
day=$(date +%F)
out="$BACKUP_DIR/sync-$day.sql.gz"
(cd "$APP_DIR" && node sync/backup.js "$out")
files=("$out")
if [ -f "$APP_DIR/data/exclusions.json" ]; then
  cp "$APP_DIR/data/exclusions.json" "$BACKUP_DIR/exclusions-$day.json"
  files+=("$BACKUP_DIR/exclusions-$day.json")
fi
find "$BACKUP_DIR" \( -name 'sync-*.sql.gz' -o -name 'exclusions-*.json' \) -mtime +"$KEEP_DAYS" -delete
if [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
  for f in "${files[@]}"; do rclone copy "$f" "$BACKUP_RCLONE_REMOTE"; done
fi
echo "backup ok: $out"
