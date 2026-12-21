#!/usr/bin/env bash
# One-shot installer for a fresh Ubuntu 24.04 VPS. Run as root from the cloned repository:
#
#   git clone <repo-url> /opt/shopify-sync
#   sudo /opt/shopify-sync/deploy/install.sh --domain dashboard.example.com
#
# What it does (safe to re-run; it never overwrites an existing /etc/shopify-sync.env, .env or Caddyfile without a backup):
#   packages, Node 22, the service user, timezone, swap (small servers), firewall, npm ci, log/backup folders, logrotate,
#   /etc/shopify-sync.env (session secret), systemd units rendered for your user and path,
#   the dashboard service, the daily backup timer, and Caddy (HTTPS + the /zimg image mirror) when --domain is given.
# What it does NOT do: copy .env / data files, run any sync, or enable the sync timers (do those by hand: vps-checklist.md E/F).
#
# Options (or the same-named environment variables):
#   --user NAME        service user (default: novasync); created if missing
#   --domain HOST      public host name of the dashboard (DNS must already point to this server); installs and configures Caddy
#   --timezone TZ      server time zone (default: America/Santiago); the timers run in server time
#   --no-firewall      do not touch ufw
#   --no-swap          do not create a swap file
#   --no-caddy         do not install Caddy even if --domain is given
# The database and the dashboard accounts live in Supabase (deploy/supabase.md); DATABASE_URL and the keys go in the app's .env.
set -euo pipefail

APP_USER="${APP_USER:-novasync}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$(dirname "$SCRIPT_DIR")}"
DOMAIN="${DOMAIN:-}"
TIMEZONE="${TIMEZONE:-America/Santiago}"
DO_FIREWALL=1; DO_SWAP=1; DO_CADDY=1
ENV_FILE=/etc/shopify-sync.env

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --user) APP_USER="${2:?--user needs a value}"; shift 2 ;;
    --domain) DOMAIN="${2:?--domain needs a value}"; shift 2 ;;
    --timezone) TIMEZONE="${2:?--timezone needs a value}"; shift 2 ;;
    --no-firewall) DO_FIREWALL=0; shift ;;
    --no-swap) DO_SWAP=0; shift ;;
    --no-caddy) DO_CADDY=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

step() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '    ! %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
HAVE_SYSTEMD=0; [ -d /run/systemd/system ] && HAVE_SYSTEMD=1

[ "$(id -u)" -eq 0 ] || die "run as root (sudo $0 ...)"
[ -f "$APP_DIR/package.json" ] && [ -d "$APP_DIR/sync" ] || die "$APP_DIR is not the application folder (clone the repository first and run this script from it)"
[[ "$APP_USER" =~ ^[a-z_][a-z0-9_-]{0,30}$ ]] || die "invalid user name: $APP_USER"
[[ "$APP_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "APP_DIR must be a plain absolute path (letters, digits, . _ - /): $APP_DIR"
case "$APP_DIR" in /root/*|/home/*) warn "$APP_DIR is inside a home folder: the service user may not be able to read it. /opt/shopify-sync is the usual place." ;; esac
if [ -r /etc/os-release ]; then . /etc/os-release; [ "${ID:-}" = ubuntu ] || warn "this script was written for Ubuntu 24.04, found ${PRETTY_NAME:-unknown}"; fi

as_user() { # run a command as the service user with a throw-away HOME (the user may be a system user without one)
  local h="/tmp/${APP_USER}-home"; mkdir -p "$h"; chown "$APP_USER" "$h"
  runuser -u "$APP_USER" -- env HOME="$h" npm_config_cache="$h/.npm" PATH="$PATH" "$@"
}

step "Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git util-linux curl ca-certificates gnupg openssl tmux unattended-upgrades postgresql-common >/dev/null
note "ok"

step "PostgreSQL client (backups)"
# pg_dump must not be older than the Supabase server (17); Ubuntu 24.04 ships 16
if command -v /usr/lib/postgresql/17/bin/pg_dump >/dev/null; then
  note "already installed"
else
  /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y >/dev/null
  apt-get install -y -qq postgresql-client-17 >/dev/null
  note "installed: $(pg_dump --version)"
fi

step "Node.js 22"
if command -v node >/dev/null && node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)'; then
  note "already installed: $(node -v)"
else
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
  note "installed: $(node -v)"
fi

step "Service user: $APP_USER"
if id "$APP_USER" >/dev/null 2>&1; then
  note "already exists (uid $(id -u "$APP_USER"))"
else
  adduser --disabled-password --gecos "" "$APP_USER" >/dev/null
  note "created"
fi

step "Time zone: $TIMEZONE"
if [ "$HAVE_SYSTEMD" = 1 ]; then timedatectl set-timezone "$TIMEZONE" && note "set"
else ln -sf "/usr/share/zoneinfo/$TIMEZONE" /etc/localtime && note "set (no systemd running)"; fi

step "Swap"
mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$DO_SWAP" = 0 ]; then note "skipped (--no-swap)"
elif [ -n "$(swapon --show --noheadings 2>/dev/null)" ]; then note "swap already active"
elif [ "$mem_mb" -ge 2000 ]; then note "skipped: ${mem_mb} MB of RAM is enough"
elif fallocate -l 1G /swapfile 2>/dev/null && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile 2>/dev/null; then
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  note "1 GB swap file created"
else warn "could not create swap (container?); continuing"; fi

step "Firewall"
if [ "$DO_FIREWALL" = 0 ]; then note "skipped (--no-firewall)"
elif ! command -v ufw >/dev/null; then warn "ufw is not installed; skipped"
else
  ssh_ports=$( (sshd -T 2>/dev/null | awk '$1=="port" {print $2}') || true)
  for p in ${ssh_ports:-22}; do ufw allow "$p/tcp" >/dev/null; done
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
  ufw --force enable >/dev/null
  note "open: ssh (${ssh_ports:-22}), 80, 443; everything else incoming is blocked"
fi

step "Folders and permissions"
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
install -d -o "$APP_USER" -g "$APP_USER" "$APP_DIR/data" "$APP_DIR/data/globalpromoitems"
install -d -o "$APP_USER" -g "$APP_USER" /var/log/shopify-sync /var/backups/shopify-sync
[ -f "$APP_DIR/.env" ] && chmod 600 "$APP_DIR/.env"
note "$APP_DIR, /var/log/shopify-sync and /var/backups/shopify-sync belong to $APP_USER"

step "App settings: $APP_DIR/.env"
env_value() { sed -nE "s/^(export )?$1=//p" "$APP_DIR/.env" | tail -1 | tr -d "\"'\r"; }
if [ ! -f "$APP_DIR/.env" ]; then
  note "not there yet: copy .env.prod to it (see the end of this script), then run this script again to check it"
else
  problems=0
  for k in DATABASE_URL DATABASE_CA_CERT SUPABASE_URL SUPABASE_PUBLISHABLE_KEY; do
    [ -n "$(env_value "$k")" ] || { warn "$k is missing (deploy/supabase.md section 2)"; problems=1; }
  done
  case "$(env_value DATABASE_URL)" in *@localhost*|*@127.0.0.1*) warn "DATABASE_URL points at this machine: this looks like a development .env, not .env.prod"; problems=1 ;; esac
  [ -z "$(env_value SUPABASE_SECRET_KEY)" ] || { warn "remove SUPABASE_SECRET_KEY: it manages accounts and does not belong on the server"; problems=1; }
  ca="$(env_value DATABASE_CA_CERT)"
  if [ -n "$ca" ]; then
    case "$ca" in /*) ;; *) ca="$APP_DIR/$ca" ;; esac
    if [ -f "$ca" ]; then chown "$APP_USER:$APP_USER" "$ca"; chmod 644 "$ca"
    else warn "the database certificate is missing: $ca"; problems=1; fi
  fi
  [ "$problems" = 0 ] && note "database and login settings are present"
fi
[ ! -f "$APP_DIR/.env.admin" ] || warn "$APP_DIR/.env.admin holds the secret key: delete it from the server"

step "Dependencies (npm ci)"
as_user bash -c "cd '$APP_DIR' && npm ci --omit=dev --no-audit --no-fund" >/dev/null
note "ok"

step "Log rotation"
install -m 644 "$APP_DIR/deploy/logrotate.conf" /etc/logrotate.d/shopify-sync
note "ok"

step "Dashboard settings: $ENV_FILE"
if [ -f "$ENV_FILE" ]; then
  note "already exists: left untouched"
else
  store=""
  [ -f "$APP_DIR/.env" ] && store=$(sed -n 's/^SHOPIFY_STORE_DOMAIN=//p' "$APP_DIR/.env" | head -1 | tr -d '"'"'")
  (umask 077
  {
    echo "# Read by the systemd units (dashboard, syncs, backup). chmod 600."
    echo "SESSION_SECRET=$(openssl rand -hex 32)"
    if [ -n "$store" ]; then echo "SHOPIFY_STORE_DOMAIN=$store"; else echo "#SHOPIFY_STORE_DOMAIN=<store>.myshopify.com   # for product links in the dashboard"; fi
    echo "#ALERT_WEBHOOK_URL="
    echo "#BACKUP_RCLONE_REMOTE="
  } > "$ENV_FILE")
  chmod 600 "$ENV_FILE"
  note "created"
fi

step "systemd units"
unit_dir=/etc/systemd/system; mkdir -p "$unit_dir"
for f in "$APP_DIR"/deploy/systemd/*; do
  sed -e "s|^User=.*|User=$APP_USER|" -e "s|/opt/shopify-sync|$APP_DIR|g" "$f" > "$unit_dir/$(basename "$f")"
done
note "installed in $unit_dir for user $APP_USER, path $APP_DIR"
if [ "$HAVE_SYSTEMD" = 1 ]; then
  systemctl daemon-reload
  if grep -q '^DATABASE_URL=' "$APP_DIR/.env" 2>/dev/null; then systemctl enable --now shopify-dashboard >/dev/null 2>&1 && note "dashboard started on 127.0.0.1:3000" || warn "the dashboard did not start: journalctl -u shopify-dashboard"
  else systemctl enable shopify-dashboard >/dev/null 2>&1; warn "dashboard not started: add .env (with DATABASE_URL), then 'systemctl start shopify-dashboard'"; fi
  systemctl enable --now shopify-sync-backup.timer >/dev/null 2>&1 && note "daily backup timer enabled (04:30)"
  note "the sync timers are NOT enabled: do that only after the first full runs (vps-checklist.md F)"
else
  warn "systemd is not running here: units written but nothing enabled"
fi

step "Caddy (HTTPS)"
if [ "$DO_CADDY" = 0 ]; then note "skipped (--no-caddy)"
elif [ -z "$DOMAIN" ]; then note "skipped: no --domain. Re-run with --domain <host> when its DNS points to this server."
else
  if ! command -v caddy >/dev/null; then
    curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    chmod 644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt -o /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq
    apt-get install -y -qq caddy >/dev/null
    note "installed"
  fi
  mkdir -p /etc/caddy
  new="$(mktemp)"; sed "s/dashboard\.example\.com/$DOMAIN/g" "$APP_DIR/deploy/Caddyfile.example" > "$new"
  if [ -f /etc/caddy/Caddyfile ] && ! cmp -s "$new" /etc/caddy/Caddyfile; then cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date +%s)"; note "previous Caddyfile saved as /etc/caddy/Caddyfile.bak-*"; fi
  install -m 644 "$new" /etc/caddy/Caddyfile; rm -f "$new"
  caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 && note "Caddyfile for $DOMAIN is valid" || die "the generated Caddyfile is not valid"
  if [ "$HAVE_SYSTEMD" = 1 ]; then systemctl enable caddy >/dev/null 2>&1; systemctl reload-or-restart caddy && note "Caddy running: https://$DOMAIN"; fi
fi

cat <<EOF

Done. Installed for user '$APP_USER' in $APP_DIR.

Next (from $APP_DIR, see deploy/vps-checklist.md):
  1. Copy the files that are not in git (from your machine, in the project folder):
       scp .env.prod root@<server>:$APP_DIR/.env
       scp data/supabase-ca.crt root@<server>:$APP_DIR/data/
       scp data/globalpromoitems/globalcatalogwoo.csv root@<server>:$APP_DIR/data/globalpromoitems/
     (never .env.admin). Then on the server:
       chown -R $APP_USER:$APP_USER $APP_DIR && chmod 600 $APP_DIR/.env
     In $APP_DIR/.env set IMAGE_PROXY=https://${DOMAIN:-<your domain>}/zimg, run this script again (it checks .env and
     starts the dashboard), and create the dashboard accounts from your machine (deploy/supabase.md section 3).
  2. cd $APP_DIR && sudo -u $APP_USER node sync/preflight.js
  3. Roll out provider by provider (checklist section E), enable the sync timers only afterwards (section F).
EOF
