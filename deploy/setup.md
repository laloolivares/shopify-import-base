# VPS setup for the Shopify sync

Target: Ubuntu 24.04, 1 vCPU, 1 GB RAM (+1 GB swap), 20 GB disk. Scheduler: systemd timers.
Step-by-step checklist for the production go-live: `vps-checklist.md`. Sections 1, 2 and 4b below are automated by `deploy/install.sh` (the service user defaults to `novasync`; any name works with `--user`).
A Docker alternative (Dockerfile + docker-compose.yml) exists for reproducible deploys: `docker.md`. The VPS with systemd stays the main method.
Database and dashboard login are in Supabase: set the project up first (`supabase.md`). The server keeps the code, supplier files, uploads, run logs and `data/exclusions.json`; it holds no database.
Before going live, validate `--apply --limit 3` against the dev store.

## 1. Server
```bash
adduser --disabled-password --gecos "" novasync
# SSH keys only; firewall: SSH only
ufw allow OpenSSH && ufw enable
apt update && apt install -y git util-linux unattended-upgrades postgresql-common
/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y && apt install -y postgresql-client-17   # pg_dump for backups
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt install -y nodejs
fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
timedatectl set-timezone <your/Timezone>
```

## 2. Code and secrets
```bash
git clone <repo-url> /opt/shopify-sync && chown -R novasync:novasync /opt/shopify-sync
sudo -u novasync bash -c 'cd /opt/shopify-sync && npm ci --omit=dev'
# .env with PRODUCTION values (never reuse the dev-store file here), including the Supabase settings below
sudo -u novasync nano /opt/shopify-sync/.env && chmod 600 /opt/shopify-sync/.env
# the database certificate (Supabase dashboard -> Database -> Settings -> SSL Configuration), copied from your machine
install -d -o novasync -g novasync /opt/shopify-sync/data && install -o novasync -g novasync -m 644 supabase-ca.crt /opt/shopify-sync/data/supabase-ca.crt
mkdir -p /var/log/shopify-sync /var/backups/shopify-sync
chown novasync:novasync /var/log/shopify-sync /var/backups/shopify-sync
cp /opt/shopify-sync/deploy/logrotate.conf /etc/logrotate.d/shopify-sync
```
Supabase settings in `.env` (details in `supabase.md` section 2):
```bash
DATABASE_URL=postgresql://sync_app.<ref>:<password>@<pooler-host>:5432/postgres   # session pooler, user sync_app
DATABASE_CA_CERT=data/supabase-ca.crt        # relative to the app folder
SUPABASE_URL=https://<ref>.supabase.co
SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```
Do **not** put `SUPABASE_SECRET_KEY` on the server: it is only for managing accounts (`supabase.md` section 3).

Optional `/etc/shopify-sync.env` (read by the units): `ALERT_WEBHOOK_URL=...` (POSTed `{"text": ...}` when a run fails), `BACKUP_RCLONE_REMOTE=remote:bucket/path` (off-server copy of backups).

## 3. First run (by hand, inside tmux)
A full first import can take hours under Shopify throttling.
```bash
sudo -u novasync tmux new -s sync
APP_DIR=/opt/shopify-sync /opt/shopify-sync/deploy/sync-run.sh zecat --dry-run --limit 3   # check
APP_DIR=/opt/shopify-sync /opt/shopify-sync/deploy/sync-run.sh zecat                       # real run (only for an EMPTY store: see 3b for the existing one)
```
`sync-run.sh` adds `--apply --quiet`; pass `--dry-run` to override `--apply`. Extra flags (`--limit`, `--only`, `--refresh`, `--grace-runs`) are passed through. Logs: `/var/log/shopify-sync/<provider>.log`; per-run JSONL in `data/<provider>/runs/`.

## 3b. Production rollout (the store already has ~6,300 products)

The production store `0171ih-c1` was filled by the legacy importers (same SKU scheme `zct-`/`pi-`/`ssr-`/`glbl-`, same 9 print variants, no state kept). A first full run with an empty state would still *update those products by handle* (not duplicate them), but would also create duplicates for products the supplier renamed. So the state is **seeded from the store first**, and the first apply is done in small, checked batches. Figures below are from the read-only checks of 2026-12-02; the commands re-print the current ones.

### Before anything (Shopify side)
- App scopes: `write_products` and `write_inventory` are required (the production app already has them, plus `write_locations` and the customer scopes). **`write_files` is optional**: the provider syncs send image *URLs* inside `productSet`, which only needs `write_products` (the legacy importers did the same with this token). Add `write_files` (release a new app version, reinstall) only if the client will upload a ZIP of images in the dashboard's file import; without it preflight shows a warning and ZIP uploads fail.
- `.env` on the VPS: `SHOPIFY_API_VERSION=2026-10` (`2025-04` is no longer supported), the production `SHOPIFY_LOCATION_ID`, and the permanent `SHOPIFY_STORE_TOKEN`. This store refuses the client-credentials renewal (`shop_not_permitted`), so **leave `SHOPIFY_CLIENT_ID/SECRET` out** of the VPS `.env` to avoid the fallback warning on every run.
- Rotate the production token if the old v2 import logs (they contain it) were ever shared or committed.
- Metafield definition `custom.product_category` (list of single line text) exists on the store.
- Take a **safety export**: Shopify admin -> Products -> Export (all products, CSV). Supplier syncs have no undo (only file imports and `retire-products` do), so this is the only way back to the legacy data.

### Steps
1. **Preflight** (read-only): `sudo -u novasync node sync/preflight.js`. Must show no failures, including the database, the login service and "public sign-up is off". Expected warnings: "NOT a development store" and, if a static token is used, "not renewed".
2. **Categories** (once per Supabase project; done for the current one on 2026-12-21): `node sync/import-legacy-categories.js --from data/databases/shared.sqlite3` (282 rows; it can run on your machine, as it writes straight to the database). Then open `/categories` and check that nothing important is unmapped, or run a dry-run (`sync-run.sh <provider> --dry-run --limit 1`).
3. **Exclusions** are already in the repo (`data/exclusions.json`: 647 Globalpromoitems products with the old single-variant SKU scheme, archived on 2026-12-02; undo manifests in `data/retired/`). Do not delete that file: without it the sync would bring them back as new ACTIVE products.
4. **Seed the state** (`product_sync`) from the store so existing products are updated in place. The database must hold no rows from another store (see "Testing against a development store"):
   ```bash
   sudo -u novasync node sync/seed-from-shopify.js            # dry-run: prints a report per provider, writes nothing
   sudo -u novasync node sync/seed-from-shopify.js --apply    # writes the sync state only; Shopify is only read
   ```
   Expected (2026-12-02): matched by SKU / new in feed / handle changes / drafts: zecat 347 / 68 / 37 / 0, promoimport 1,182 / 88 / 7 / 5, stocksur 424 / 120 / 2 / 1, globalpromoitems 3,201 / 0 / 0 / 0. `--images keep` (default) assumes the existing images are current, so images are not re-uploaded; use `--images resend` only if you want every image replaced. Seeded rows have an empty content hash, so the first run updates every one of them.
5. **First batch per provider** (smallest first: zecat, stocksur, promoimport, globalpromoitems):
   ```bash
   APP_DIR=/opt/shopify-sync deploy/sync-run.sh zecat --dry-run          # expected: created = "new in feed", updated = "matched"
   APP_DIR=/opt/shopify-sync deploy/sync-run.sh zecat --limit 3          # real, 3 products
   ```
   Compare those 3 products in the Shopify admin with their legacy export row: title, handle, **price**, tags, 9 variants and their SKUs, images, status. Zecat prices differ by ~3% on every sampled product (feed vs store). This is expected and confirmed: the store is B2B, works by quotation and the theme does not show prices. Then `--limit 100`, then the full run.
6. **Daily variant limit**: only *creating* variants counts (about 1,000/day on a store with 50,000+ variants and no Plus; see the section below). Updates of seeded products are not limited; the ~276 new products (~2,500 variants) are. The run stops cleanly when Shopify says so (`sync_run.note` shows how many are pending): just run again the next day until nothing is pending.
7. **Timers**: do **not** enable the systemd timers (section 4) until every provider has completed a full run with `failed = 0` and nothing pending. Then enable them; the nightly runs then only apply feed changes.

### Decisions that change the plan
- **Draft products** (decided: stay hidden): the 6 matched drafts (promoimport L46, U12, D11, M78, U13; stocksur C578) are already in `data/exclusions.json`, so the sync never publishes them, and the seed step skips them. For any other draft later, add its provider id to that file (commit it) or run the seed with `--exclude-drafts`.
- **Renamed products** (decided: redirect; 46: zecat 37, promoimport 7, stocksur 2): the existing product is updated in place and its handle changes. The engine sends `redirectNewHandle: true` whenever a tracked product's handle changes, so Shopify creates the 301 from the old URL to the new one itself (no extra scope; Shopify accepted it on the dev store). It could not be seen working there (the dev storefront is password-protected), so after the `--limit 3` batch check a renamed product in production: `curl -sI https://<store>/products/<old-handle>` must answer 301. Redirects are listed in Online Store -> Navigation -> URL redirects.
- **Products in the store but not in a feed** (about 586 from other sources, plus ~29/31/39 with our SKU prefix that are no longer in today's feed): left alone (seeding does not track them; `--include-missing` would make them subject to the 3-run archive rule).

### If something goes wrong
- Stop: `systemctl stop 'shopify-sync-*.timer'`; a run in progress can be interrupted (state is saved per product).
- Archived-by-retirement products: `node sync/retire-products.js --restore data/retired/<manifest>.json --apply`.
- Wrongly seeded state: stop, restore the backup (`supabase.md` section 5), or delete the `product_sync` rows of that provider and seed again.
- Product data itself: re-import from the safety export taken in "Before anything".

## 4. Schedule
Enable the timers only after the rollout in 3b has finished.
```bash
cp /opt/shopify-sync/deploy/systemd/* /etc/systemd/system/
systemctl daemon-reload
for p in zecat promoimport stocksur globalpromoitems; do systemctl enable --now shopify-sync-$p.timer; done
systemctl enable --now shopify-sync-backup.timer
systemctl list-timers 'shopify-sync*'
```
Times (server TZ): zecat 02:00, promoimport 02:30, stocksur 03:00, globalpromoitems 03:30, backup + cleanup 04:30. Skip `globalpromoitems` if you don't maintain its file: `systemctl disable --now shopify-sync-globalpromoitems.timer`.

`globalpromoitems` has no API. Upload the feed before its run:
`scp globalcatalogwoo.csv novasync@host:/opt/shopify-sync/data/globalpromoitems/`
The feed is the WooCommerce export, as `globalcatalogwoo.csv` or `product_data.json` (same columns). If both are in the folder the **newest** file is used (the run log prints which); `GLOBALPROMOITEMS_FEED=<path>` forces one. A file missing the SKU/NAME/IMAGES/SUBCATEGORIES/SHORT_DESCRIPTION columns, or empty, stops the run before anything is sent. Remove the old file when you switch, so the choice is never ambiguous.

**Uploading from the dashboard:** the page *Catálogo Global* (`/feeds/globalpromoitems`) replaces the file without server access: upload the CSV, review the comparison with the active file (new / changed / unchanged / no longer present, duplicates, rows without SKU or images, products already excluded), confirm. If more than 10% of the active products (minimum 10) are missing from the new file, an explicit checkbox is required, because they are archived after 3 runs without appearing. The upload does not touch Shopify; the next sync reads the file. The previous CSV is kept in `data/globalpromoitems/backups/` (last 5; to go back, copy one over `globalcatalogwoo.csv`), the history is in `data/globalpromoitems/uploads.jsonl`, pending uploads in `.staging/` are removed after 24 h. Limit: `FEED_UPLOAD_MB` (default 60). Not available when `GLOBALPROMOITEMS_FEED` pins a fixed file.

## 4b. Client dashboard
Web UI over the sync state: latest run per provider, run history, failed events, product status. People sign in with their own Supabase account (`supabase.md` section 3).
```bash
cd /opt/shopify-sync
openssl rand -hex 32                                      # SESSION_SECRET
# add to /etc/shopify-sync.env (chmod 600):
#   SESSION_SECRET=<hex>
#   SHOPIFY_STORE_DOMAIN=<store>.myshopify.com   (for product links)
# DATABASE_URL, DATABASE_CA_CERT, SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY are in the app's .env (supabase.md section 2)
cp deploy/systemd/shopify-dashboard.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now shopify-dashboard
```
It listens on 127.0.0.1:3000 only. Put Caddy (or nginx) in front for HTTPS: see `deploy/Caddyfile.example`. Open 80/443 in the firewall. The dashboard writes only the category → label mapping (`/categories`), the file-import jobs (`/imports`) and the supplier CSV. An 8h session cookie keeps the client logged in, and login is limited to 5 failures per 15 min per IP.

There is no sign-up page. Create each account from your own machine, with the secret key in a file that is never copied to the server: `DOTENV_PATH=.env.admin node dashboard/users.js add <email>`.

### Category → Shopify tag mapping
Every sync turns each product's supplier categories into Shopify **tags** via the global mapping (unmapped categories add no tag; a product with no tags gets `Otros`). The client edits the mapping at `/categories`; Shopify smart collections use the rule *Product tag is equal to <label>*. Changes reach products on the next run (the tags are part of the content hash).
```bash
# one-off per Supabase project: seed the mapping from the old importers' table (safe to re-run, never overwrites)
sudo -u novasync node sync/import-legacy-categories.js --from data/databases/shared.sqlite3
# lists the categories to map without touching Shopify:
sudo -u novasync ./deploy/sync-run.sh zecat --dry-run --limit 1
```
Heads-up: `productSet` **replaces** a product's tags, so tags added by hand in Shopify are removed on the next update of that product (same as the legacy importers).

### Testing against a development store
1. Create the dev store (country Chile, currency CLP) and a Dev Dashboard app with scopes `write_products`, `write_inventory`, `write_files` (and `write_locations`); release it and install it on the store.
2. Put `SHOPIFY_STORE_DOMAIN`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `SHOPIFY_LOCATION_ID`, `SHOPIFY_API_VERSION` in `.env.dev`, plus the **local** Supabase settings (`supabase start`, then `supabase.md` section 6), then `cp .env.dev .env`. Keep production credentials only in `.env.prod` / on the VPS.
   **Never sync the dev store into the production database.** The sync state maps feed items to the product ids of one store; rows from the dev store would make production runs target products that do not exist there. If it happened, delete the sync rows before seeding (`truncate sync.product_sync, sync.variant_sync, sync.product_last_input, sync.sync_run, sync.sync_event;` in the SQL editor; this keeps the category mapping).
3. **Tokens renew themselves.** With `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` set, every script and the dashboard request an Admin API token on demand (client credentials grant, ~24 h lifetime), keep it in `data/shopify-token.json` (mode 600, shared by all processes of the service user, safe to delete) and renew it before it expires or when Shopify answers 401. No `SHOPIFY_STORE_TOKEN` is needed; if one is present it is only a fallback when the exchange fails. A legacy permanent token (only `SHOPIFY_STORE_TOKEN`) keeps working unchanged. `SHOPIFY_TOKEN_CACHE` overrides the cache path.
   `node sync/get-token.js --env .env.dev` is only a manual check of the credentials (`--no-write` to not save anything). It refuses `*prod*` files unless `--allow-prod`.
4. `node sync/preflight.js --require-dev` (read-only) checks the store, currency, token mode, API version (must be one Shopify still supports), granted scopes, location id and the `custom.product_category` metafield definition, plus the database and login service, and refuses to call a non-development store ready.

### Importar productos desde un archivo (CSV / Excel)
The client uploads a file at `/imports` in the dashboard: **upload → preview → confirm → result → (optional) rollback**.
- **Template** (downloadable from the page): `sku`*, `nombre`*, `precio`*, `stock`*, `descripcion`, `categorias` (`|` or `;`), `imagenes` (https URLs and/or file names from the ZIP, `|` or `;`), `marca`. One row = one product with the standard 9 print variants. Header spelling is flexible (accents/case, a few aliases). CSV: UTF-8 or Windows-1252, `;` or `,`.
- **Images**: optional ZIP (JPG/PNG/GIF/WEBP, ≤ 20 MB each, ≤ 2,000 files, ≤ 1 GB unzipped). Images are uploaded to Shopify's own storage (`stagedUploadsCreate`); an unchanged image is never uploaded again.
- **Additive**: a file only creates/updates the SKUs it lists; it never archives anything. **Changing a SKU creates a new product.** Products are tracked as provider `fileimport`; results appear in `/runs`.
- **Rollback** (up to `ROLLBACK_DAYS`, default 30): created products are **archived**, updated products get their previous values and images back. A product is skipped if a later import touched it. Edits made directly in Shopify after the import are overwritten.
- **Execution**: each step runs as a detached `node sync-fileimport.js --job <id> --dry-run|--apply|--rollback` started by the dashboard (same user and environment). Job state is in the database. Only one runs at a time; a job whose process dies is marked failed after ~2 min without heartbeat. Logs: `data/uploads/<job>/*.log`.
- **Limits** (env): `FILE_IMPORT_MAX_ROWS` (5000), `FILE_IMPORT_UPLOAD_MB` (200), `FILE_IMPORT_ZIP_MAX_MB` (1024 unzipped), `FILE_IMPORT_VENDOR` (default brand), `ROLLBACK_DAYS` (30).
- **Reverse proxy**: raise the upload limit. nginx: `client_max_body_size 220m;`. Caddy has no limit by default (add `request_body { max_size 220MB }` to cap it).
- **Retention**: `cleanup-data.sh` removes uploaded files after `KEEP_DAYS` (14) and rollback data after `ROLLBACK_DAYS`. Uploads live in `data/uploads/`. Before an update replaces a product's images, a copy of the old ones is kept in `data/rollback-media/<job>/` (Shopify deletes the originals), so a rollback can put them back; it is pruned with the rollback data.

### Zecat images (`IMAGE_PROXY`)
`images-cdn.zecat.cl` serves most of its images (about 64% of the sampled ones, 4,499 of Zecat's 5,155 image URLs are on that host) with the wrong `Content-Type` (`application/x-www-form-urlencoded`) although the bytes are valid webp/png/jpg. Shopify rejects them ("unsupported file type", media status FAILED; verified on the dev store). The other Zecat host (`d2xqp1jvb71b9m.cloudfront.net`) is fine and is used directly.
- The Caddy rule in `deploy/Caddyfile.example` (and `deploy/docker/Caddyfile`) mirrors that one host under `/zimg/` and sets the type from the file extension (webp, png, jpg/jpeg; GET/HEAD only; nothing else is forwarded).
- In the app's `.env` (not `/etc/shopify-sync.env`; the syncs read `.env`): `IMAGE_PROXY=https://<dashboard domain>/zimg`. `https://images-cdn.zecat.cl/generic_products/a.webp` becomes `<IMAGE_PROXY>/generic_products/a.webp`. Leave it empty to send the original URLs.
- It replaces the old Supabase function (`...supabase.co/functions/v1/proxy-by-extension`), which no longer exists (404 "Requested function was not found"). An old `?url=` style value must not be used any more.
- The domain must be live over HTTPS **before** the first Zecat apply: Shopify downloads each image from it once, when the product is created or its images change. The URL is part of the product's image hash, so set `IMAGE_PROXY` **before** the seed step; changing it later makes the next run re-send every Zecat image.
- A dev store cannot reach a local machine, so a local run cannot use the mirror: leave `IMAGE_PROXY` empty there and expect FAILED media on the mislabeled images.
- Manual run of a job (e.g. to debug): `node sync-fileimport.js --job <id> --dry-run`.

## 5. Operations
- Status: `systemctl list-timers`, `journalctl -u 'shopify-sync@*' -n 100`, `tail /var/log/shopify-sync/zecat.log`.
- Last runs: the dashboard (`/runs`), or in the Supabase SQL editor `select provider,mode,started_at,created,updated,failed,note from sync.sync_run order by started_at desc limit 10;`.
- Overlap: a run is skipped (logged, exit 0) if the same provider is still running.
- Database unreachable: the run stops and is not counted against any product; the next run continues. The dashboard shows an error until the connection is back.
- Backups: `deploy/backup-state.sh` (daily timer) writes `sync-<date>.sql.gz` (`pg_dump` of the `sync` schema) and `exclusions-<date>.json` to `/var/backups/shopify-sync/`, kept 14 days. Accounts are covered only by Supabase's own backups (Pro plan).
- Restore state: `systemctl stop 'shopify-sync-*.timer'`, then `supabase.md` section 5.
- Update: if the new code adds files in `supabase/migrations/`, first run `supabase db push --remote` from your machine. Then `sudo -u novasync bash -c 'cd /opt/shopify-sync && git pull && npm ci --omit=dev'`, `systemctl restart shopify-dashboard`, and a `--dry-run --limit 3` before the next scheduled run.
- Keep the defaults `--grace-runs 3` and `--min-feed-ratio 0.5` in production; they stop a bad feed day from archiving products.
- Retention: `cleanup-data.sh` deletes dated feed folders and run logs older than 14 days (`KEEP_DAYS`). It also prunes old file-import data in the database, and never touches the Globalpromoitems feed file in `data/globalpromoitems/`.

## Shopify's daily variant creation limit

Stores that are not on Shopify Plus and have 50,000+ variants can only *create* about 1,000 variants per day (updates of existing variants are not limited). Every product here has 9 variants, so about 110 new or converted products per day. When Shopify answers with "Daily variant creation limit reached" the run stops cleanly: nothing is marked failed, `sync_run.note` says how many products are still pending, and the next run (after ~24 h) continues where it stopped. For a big first load, run each provider daily (e.g. `--apply --limit 100`) until the pending count reaches zero.

## Excluding and retiring products

- `data/exclusions.json` (`{ "<provider>": { "<providerId>": "reason" } }`, override with `EXCLUSIONS_FILE`) lists feed items the sync must ignore. It is tracked in git (like `data/retired/`), so a `git pull` on the VPS brings it along; commit it after every change. A broken file stops the run instead of silently re-enabling products.
- `node sync/retire-products.js --env <file> --provider <name> [--status UNLISTED]` is a dry-run that lists the store products of a provider with that status. With `--apply` it adds them to the exclusions and ARCHIVES them in Shopify (nothing is deleted), and writes a manifest in `data/retired/`. `--restore <manifest> --apply` undoes it.
