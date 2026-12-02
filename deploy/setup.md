# VPS setup for the Shopify sync

Target: Ubuntu 24.04, 1 vCPU, 1 GB RAM (+1 GB swap), 20 GB disk. Scheduler: systemd timers.
Before going live, validate `--apply --limit 3` against the dev store.

## 1. Server
```bash
adduser --disabled-password --gecos "" sync
# SSH keys only; firewall: SSH only
ufw allow OpenSSH && ufw enable
apt update && apt install -y git sqlite3 util-linux build-essential python3 unattended-upgrades
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt install -y nodejs
fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
timedatectl set-timezone <your/Timezone>
```

## 2. Code and secrets
```bash
git clone <repo-url> /opt/shopify-sync && chown -R sync:sync /opt/shopify-sync
sudo -u sync bash -c 'cd /opt/shopify-sync && npm ci --omit=dev'
# .env with PRODUCTION values (never reuse the dev-store file here)
sudo -u sync nano /opt/shopify-sync/.env && chmod 600 /opt/shopify-sync/.env
mkdir -p /var/log/shopify-sync /var/backups/shopify-sync
chown sync:sync /var/log/shopify-sync /var/backups/shopify-sync
cp /opt/shopify-sync/deploy/logrotate.conf /etc/logrotate.d/shopify-sync
```
Optional `/etc/shopify-sync.env` (read by the units): `ALERT_WEBHOOK_URL=...` (POSTed `{"text": ...}` when a run fails), `BACKUP_RCLONE_REMOTE=remote:bucket/path` (off-server copy of backups).

## 3. First run (by hand, inside tmux)
A full first import can take hours under Shopify throttling.
```bash
sudo -u sync tmux new -s sync
APP_DIR=/opt/shopify-sync /opt/shopify-sync/deploy/sync-run.sh zecat --dry-run --limit 3   # check
APP_DIR=/opt/shopify-sync /opt/shopify-sync/deploy/sync-run.sh zecat                       # real run
```
`sync-run.sh` adds `--apply --quiet`; pass `--dry-run` to override `--apply`. Extra flags (`--limit`, `--only`, `--refresh`, `--grace-runs`) are passed through. Logs: `/var/log/shopify-sync/<provider>.log`; per-run JSONL in `data/<provider>/runs/`.

## 4. Schedule
```bash
cp /opt/shopify-sync/deploy/systemd/* /etc/systemd/system/
systemctl daemon-reload
for p in zecat promoimport stocksur globalpromoitems; do systemctl enable --now shopify-sync-$p.timer; done
systemctl enable --now shopify-sync-backup.timer
systemctl list-timers 'shopify-sync*'
```
Times (server TZ): zecat 02:00, promoimport 02:30, stocksur 03:00, globalpromoitems 03:30, backup + cleanup 04:30. Skip `globalpromoitems` if you don't maintain its file: `systemctl disable --now shopify-sync-globalpromoitems.timer`.

`globalpromoitems` has no API. Upload the feed before its run:
`scp product_data.json sync@host:/opt/shopify-sync/data/globalpromoitems/`

## 4b. Client dashboard (read-only)
Web UI over `sync.sqlite3`: latest run per provider, run history, failed events, product status.
```bash
cd /opt/shopify-sync && sudo -u sync npm ci --omit=dev
node dashboard/hash-password.js '<client password>'      # prints scrypt$... hash
openssl rand -hex 32                                      # SESSION_SECRET
# add to /etc/shopify-sync.env (chmod 600):
#   DASHBOARD_USER=client
#   DASHBOARD_PASSWORD_HASH='scrypt$...'      (quote it: it contains $)
#   SESSION_SECRET=<hex>
#   SHOPIFY_STORE_DOMAIN=<store>.myshopify.com   (for product links)
cp deploy/systemd/shopify-dashboard.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now shopify-dashboard
```
It listens on 127.0.0.1:3000 only. Put Caddy (or nginx) in front for HTTPS: see `deploy/Caddyfile.example`. Open 80/443 in the firewall. The dashboard writes only the category → label mapping (`/categories`) and the file-import jobs (`/imports`); runs, events and products are read through a read-only connection. An 8h session cookie keeps the client logged in, and login is limited to 5 failures per 15 min per IP. Note: systemd sees `$` in `EnvironmentFile` values as plain text, but double-check the hash survives with `systemctl show shopify-dashboard -p Environment` if login fails.

### Category → Shopify tag mapping
Every sync turns each product's supplier categories into Shopify **tags** via the global mapping (unmapped categories add no tag; a product with no tags gets `Otros`). The client edits the mapping at `/categories`; Shopify smart collections use the rule *Product tag is equal to <label>*. Changes reach products on the next run (the tags are part of the content hash).
```bash
# one-off, after the first deploy: seed the mapping from the old importers' table (safe to re-run, never overwrites)
sudo -u sync node sync/import-legacy-categories.js --legacy data/databases/shared.sqlite3
# lists the categories to map without touching Shopify:
sudo -u sync ./deploy/sync-run.sh zecat --dry-run --limit 1
```
Heads-up: `productSet` **replaces** a product's tags, so tags added by hand in Shopify are removed on the next update of that product (same as the legacy importers).

### Testing against a development store
1. Create the dev store (country Chile, currency CLP) and a Dev Dashboard app with scopes `write_products`, `write_inventory`, `write_files` (and `write_locations`); release it and install it on the store.
2. Put `SHOPIFY_STORE_DOMAIN`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `SHOPIFY_LOCATION_ID`, `SHOPIFY_API_VERSION` in `.env.dev`, then `cp .env.dev .env`. Keep production credentials only in `.env.prod` / on the VPS.
3. **Tokens renew themselves.** With `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` set, every script and the dashboard request an Admin API token on demand (client credentials grant, ~24 h lifetime), keep it in `data/shopify-token.json` (mode 600, shared by all processes of the `sync` user, safe to delete) and renew it before it expires or when Shopify answers 401. No `SHOPIFY_STORE_TOKEN` is needed; if one is present it is only a fallback when the exchange fails. A legacy permanent token (only `SHOPIFY_STORE_TOKEN`) keeps working unchanged. `SHOPIFY_TOKEN_CACHE` overrides the cache path.
   `node sync/get-token.js --env .env.dev` is only a manual check of the credentials (`--no-write` to not save anything). It refuses `*prod*` files unless `--allow-prod`.
4. `node sync/preflight.js --require-dev` (read-only) checks the store, currency, token mode, API version (must be one Shopify still supports), granted scopes, location id and the `custom.product_category` metafield definition, and refuses to call a non-development store ready.

### Importar productos desde un archivo (CSV / Excel)
The client uploads a file at `/imports` in the dashboard: **upload → preview → confirm → result → (optional) rollback**.
- **Template** (downloadable from the page): `sku`*, `nombre`*, `precio`*, `stock`*, `descripcion`, `categorias` (`|` or `;`), `imagenes` (https URLs and/or file names from the ZIP, `|` or `;`), `marca`. One row = one product with the standard 9 print variants. Header spelling is flexible (accents/case, a few aliases). CSV: UTF-8 or Windows-1252, `;` or `,`.
- **Images**: optional ZIP (JPG/PNG/GIF/WEBP, ≤ 20 MB each, ≤ 2,000 files, ≤ 1 GB unzipped). Images are uploaded to Shopify's own storage (`stagedUploadsCreate`); an unchanged image is never uploaded again.
- **Additive**: a file only creates/updates the SKUs it lists; it never archives anything. **Changing a SKU creates a new product.** Products are tracked as provider `fileimport`; results appear in `/runs`.
- **Rollback** (up to `ROLLBACK_DAYS`, default 30): created products are **archived**, updated products get their previous values and images back. A product is skipped if a later import touched it. Edits made directly in Shopify after the import are overwritten.
- **Execution**: each step runs as a detached `node sync-fileimport.js --job <id> --dry-run|--apply|--rollback` started by the dashboard (same user and `/etc/shopify-sync.env`). Only one runs at a time; a job whose process dies is marked failed after ~2 min without heartbeat. Logs: `data/uploads/<job>/*.log`.
- **Limits** (env): `FILE_IMPORT_MAX_ROWS` (5000), `FILE_IMPORT_UPLOAD_MB` (200), `FILE_IMPORT_ZIP_MAX_MB` (1024 unzipped), `FILE_IMPORT_VENDOR` (default brand), `ROLLBACK_DAYS` (30).
- **Reverse proxy**: raise the upload limit. nginx: `client_max_body_size 220m;`. Caddy has no limit by default (add `request_body { max_size 220MB }` to cap it).
- **Retention**: `cleanup-data.sh` removes uploaded files after `KEEP_DAYS` (14) and rollback data after `ROLLBACK_DAYS`. Uploads live in `data/uploads/`. Before an update replaces a product's images, a copy of the old ones is kept in `data/rollback-media/<job>/` (Shopify deletes the originals), so a rollback can put them back; it is pruned with the rollback data.
- Manual run of a job (e.g. to debug): `node sync-fileimport.js --job <id> --dry-run --state data/databases/sync.sqlite3`.

## 5. Operations
- Status: `systemctl list-timers`, `journalctl -u 'shopify-sync@*' -n 100`, `tail /var/log/shopify-sync/zecat.log`.
- Last runs: `sqlite3 /opt/shopify-sync/data/databases/sync.sqlite3 "select provider,mode,started_at,created,updated,failed,note from sync_run order by started_at desc limit 10"`.
- Overlap: a run is skipped (logged, exit 0) if the same provider is still running.
- Restore state: `systemctl stop 'shopify-sync-*.timer'`, `gunzip -c /var/backups/shopify-sync/sync-<date>.sqlite3.gz > /opt/shopify-sync/data/databases/sync.sqlite3`, delete `sync.sqlite3-wal` and `-shm`, start timers.
- Update: `sudo -u sync bash -c 'cd /opt/shopify-sync && git pull && npm ci --omit=dev'`, then a `--dry-run --limit 3` before the next scheduled run.
- Keep the defaults `--grace-runs 3` and `--min-feed-ratio 0.5` in production; they stop a bad feed day from archiving products.
- Retention: `cleanup-data.sh` deletes dated feed folders and run logs older than 14 days (`KEEP_DAYS`). It never touches `data/databases/` or `data/globalpromoitems/product_data.json`.

## Shopify's daily variant creation limit

Stores that are not on Shopify Plus and have 50,000+ variants can only *create* about 1,000 variants per day (updates of existing variants are not limited). Every product here has 9 variants, so about 110 new or converted products per day. When Shopify answers with "Daily variant creation limit reached" the run stops cleanly: nothing is marked failed, `sync_run.note` says how many products are still pending, and the next run (after ~24 h) continues where it stopped. For a big first load, run each provider daily (e.g. `--apply --limit 100`) until the pending count reaches zero.

## Excluding and retiring products

- `data/exclusions.json` (`{ "<provider>": { "<providerId>": "reason" } }`, override with `EXCLUSIONS_FILE`) lists feed items the sync must ignore. It is tracked in git (like `data/retired/`), so a `git pull` on the VPS brings it along; commit it after every change. A broken file stops the run instead of silently re-enabling products.
- `node sync/retire-products.js --env <file> --provider <name> [--status UNLISTED]` is a dry-run that lists the store products of a provider with that status. With `--apply` it adds them to the exclusions and ARCHIVES them in Shopify (nothing is deleted), and writes a manifest in `data/retired/`. `--restore <manifest> --apply` undoes it.
