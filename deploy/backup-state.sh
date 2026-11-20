#!/usr/bin/env bash
# Online-safe backup of the sync state DB (WAL-aware). Keeps KEEP_DAYS days. Optional off-server copy: BACKUP_RCLONE_REMOTE (e.g. b2:bucket/shopify-sync).
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/shopify-sync}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/shopify-sync}"
KEEP_DAYS="${KEEP_DAYS:-14}"
DB="$APP_DIR/data/databases/sync.sqlite3"
[ -f "$DB" ] || { echo "no state DB yet: $DB"; exit 0; }
mkdir -p "$BACKUP_DIR"
out="$BACKUP_DIR/sync-$(date +%F).sqlite3"
rm -f "$out" "$out.gz"
sqlite3 "$DB" ".backup '$out'"
sqlite3 "$out" "PRAGMA integrity_check;" | grep -qx ok || { echo "integrity check failed for $out" >&2; exit 1; }
gzip -f "$out"
find "$BACKUP_DIR" -name 'sync-*.sqlite3.gz' -mtime +"$KEEP_DAYS" -delete
[ -n "${BACKUP_RCLONE_REMOTE:-}" ] && rclone copy "$out.gz" "$BACKUP_RCLONE_REMOTE"
echo "backup ok: $out.gz"
