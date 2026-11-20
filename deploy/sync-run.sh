#!/usr/bin/env bash
# Usage: deploy/sync-run.sh <provider> [extra sync args]   (adds --apply --quiet; pass --dry-run to override --apply)
# One run per provider at a time (flock). Optional failure alert: ALERT_WEBHOOK_URL (gets a JSON POST).
set -uo pipefail
provider="${1:?usage: sync-run.sh <zecat|promoimport|stocksur|globalpromoitems> [args]}"; shift
APP_DIR="${APP_DIR:-/opt/shopify-sync}"
LOG_DIR="${LOG_DIR:-/var/log/shopify-sync}"
LOCK_DIR="${LOCK_DIR:-$APP_DIR/data/locks}"
[ -f "$APP_DIR/sync-$provider.js" ] || { echo "unknown provider: $provider" >&2; exit 2; }
mkdir -p "$LOCK_DIR"
mkdir -p "$LOG_DIR" 2>/dev/null || { LOG_DIR="$APP_DIR/data/logs"; mkdir -p "$LOG_DIR"; }
cd "$APP_DIR" || exit 2
[ -f .env ] && [ "$(stat -c %a .env 2>/dev/null || stat -f %Lp .env)" != "600" ] && echo "warning: .env should be chmod 600" >&2

echo "=== $(date -u +%FT%TZ) start $provider $*" >> "$LOG_DIR/$provider.log"
flock -n -E 75 "$LOCK_DIR/$provider.lock" node "sync-$provider.js" --apply --quiet "$@" >> "$LOG_DIR/$provider.log" 2>&1
rc=$?
if [ $rc -eq 75 ]; then
  echo "=== $(date -u +%FT%TZ) skipped $provider: previous run still active" >> "$LOG_DIR/$provider.log"
  exit 0
fi
echo "=== $(date -u +%FT%TZ) end $provider rc=$rc" >> "$LOG_DIR/$provider.log"
if [ $rc -ne 0 ] && [ -n "${ALERT_WEBHOOK_URL:-}" ]; then
  curl -fsS -m 15 -X POST -H 'Content-Type: application/json' \
    -d "{\"text\":\"shopify-sync $provider failed (rc=$rc) on $(hostname)\"}" "$ALERT_WEBHOOK_URL" >/dev/null 2>&1 || true
fi
exit $rc
