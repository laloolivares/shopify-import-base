# VPS checklist (production, in order)

Details and the reasoning are in `setup.md` (section numbers below point to it). Do the steps in this order and tick them off.
`APP=/opt/shopify-sync`; every app command runs as the `novasync` user from `$APP` (`cd $APP && sudo -u novasync ...`) because the scripts read `.env` from the current directory.

## A. On your machine, before touching the server
- [ ] Supabase project set up (`supabase.md` sections 1 and 3): tables pushed, sign-up off, `sync_app` password set, certificate downloaded, at least one dashboard account created.
- [ ] `.env.prod` passes: `node sync/preflight.js --env .env.prod` -> "Ready to import" (3 warnings are expected: not a dev store, static token, no `write_files`).
- [x] Decisions taken (setup.md 3b "Decisions"): the 6 matched drafts stay hidden (excluded); the 46 renamed products get automatic redirects; the Zecat ~3% price difference is expected (the theme shows no prices); `write_files` is added when the customer makes you an administrator (only needed for ZIP image uploads).
- [ ] Shopify admin -> Products -> **Export all products** (CSV), saved somewhere safe. It is the only way back to the legacy data.
- [ ] `git status` clean and `git push` done (the exclusions and retire manifests are in git).
- [ ] Files that are **not** in git and must be copied to the server (step C):
  - `.env.prod` (becomes `$APP/.env`, production values only, including the four Supabase settings of `supabase.md` section 2; **leave `SHOPIFY_CLIENT_ID/SECRET` out**, this store refuses token renewal)
  - `data/databases/shared.sqlite3` (the 282 legacy categories, imported once)
  - `data/globalpromoitems/globalcatalogwoo.csv` (the WooCommerce export; `product_data.json` in the same folder also works, the newest file wins; that provider has no API, refresh the file before each run, from the dashboard page *Catálogo Global* or with scp)
  - the Supabase SSL certificate (`$APP/data/supabase-ca.crt`)
  - do **not** copy `shopify-import-base-v2/data` (its logs contain a plaintext token).
- [ ] A domain name for the dashboard, DNS record pointing at the VPS IP.

## B-D shortcut: `deploy/install.sh`
Steps B, C (except copying the files), and D below are automated by one script. Log in as root on the fresh server, SSH keys only, then:
```
git clone <repo-url> /opt/shopify-sync        # private repo: use a deploy key or a token
/opt/shopify-sync/deploy/install.sh --domain dashboard.example.com     # --user NAME (default novasync), --timezone, --no-firewall, --no-swap, --no-caddy
```
It installs the packages, `pg_dump` 17 and Node 22, creates the user, sets the time zone, adds swap on small servers, opens ssh/80/443 in ufw, runs `npm ci`, writes `/etc/shopify-sync.env` (session secret), installs the systemd units for your user, starts the dashboard if `.env` is already there, enables the daily backup timer, and sets up Caddy (HTTPS + `/zimg` mirror). It is safe to re-run, never enables the sync timers and never touches `.env`. Then continue with the file copy in C, the `IMAGE_PROXY` line (D) and sections E-G. Tested in a clean Ubuntu 24.04 container (not on a real VPS with systemd and ufw). The manual steps below remain the reference.

## B. Server (setup.md 1)
- [ ] Ubuntu 24.04, 1 vCPU / 1 GB (+1 GB swap) / 20 GB. Create the `novasync` user, SSH keys only, `ufw allow OpenSSH && ufw enable`.
- [ ] `apt install -y git util-linux unattended-upgrades tmux`, `postgresql-client-17` (setup.md 1), Node 22 (NodeSource), swap file, `timedatectl set-timezone America/Santiago` (or yours; the timers use server time).
- [ ] `ufw allow 80 && ufw allow 443` (for Caddy, step F).

## C. Code and secrets (setup.md 2)
- [ ] `git clone <repo-url> $APP && chown -R novasync:novasync $APP`, then `sudo -u novasync bash -c 'cd $APP && npm ci --omit=dev'`.
- [ ] Copy the files from A: `scp .env.prod root@host:$APP/.env`, `scp data/databases/shared.sqlite3 ...:$APP/data/databases/`, `scp data/globalpromoitems/globalcatalogwoo.csv ...:$APP/data/globalpromoitems/`; then `chown novasync:novasync` them and `chmod 600 $APP/.env`.
- [ ] `mkdir -p /var/log/shopify-sync /var/backups/shopify-sync && chown novasync:novasync` both; `cp $APP/deploy/logrotate.conf /etc/logrotate.d/shopify-sync`.
- [ ] `/etc/shopify-sync.env` (chmod 600), read by the units:
  ```
  SHOPIFY_STORE_DOMAIN=0171ih-c1.myshopify.com
  SESSION_SECRET=<openssl rand -hex 32>
  ALERT_WEBHOOK_URL=...                    # optional: POSTed {"text": ...} when a run fails
  BACKUP_RCLONE_REMOTE=remote:bucket/path  # optional: off-server copy of the backups
  ```
- [ ] `cd $APP && sudo -u novasync node sync/preflight.js` -> Ready to import (same 3 warnings).

## D. Dashboard (setup.md 4b)
- [ ] `cp $APP/deploy/systemd/shopify-dashboard.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable --now shopify-dashboard`.
- [ ] Caddy: install it, copy `deploy/Caddyfile.example` to `/etc/caddy/Caddyfile` with your domain (keep the 220 MB body limit and the `/zimg` image mirror), `systemctl reload caddy`.
- [ ] Zecat image mirror (setup.md "Zecat images"): add `IMAGE_PROXY=https://<your domain>/zimg` to `$APP/.env` (replace the old Supabase URL; it no longer exists). Check it: `curl -sI https://<your domain>/zimg/generic_products/JockeyGorroONEVERDEFrente-1727442353.webp` must answer `200` and `content-type: image/webp`. Without it, about 64% of Zecat's image URLs fail in Shopify.
- [ ] Open the site over HTTPS, log in, check `/` and `/categories` load (empty for now).

## E. Rollout of the existing catalog (setup.md 3b), still in tmux, timers OFF
```bash
cd $APP
sudo -u novasync node sync/import-legacy-categories.js --from data/databases/shared.sqlite3   # 282 rows
sudo -u novasync node sync/seed-from-shopify.js              # dry-run: compare with the expected numbers in setup.md 3b
sudo -u novasync node sync/seed-from-shopify.js --apply      # writes the sync state only
```
- [ ] Seed numbers match (zecat 347 matched / 68 new, promoimport 1,182 / 88, stocksur 424 / 120, globalpromoitems 3,201 / 0). Big deviations: stop and look.
- [ ] `/categories` in the dashboard: nothing important unmapped.
- [ ] For each provider, smallest first (zecat, stocksur, promoimport, globalpromoitems), inside `tmux`:
  ```bash
  sudo -u novasync env APP_DIR=$APP $APP/deploy/sync-run.sh zecat --dry-run      # created/updated match the seed report
  sudo -u novasync env APP_DIR=$APP $APP/deploy/sync-run.sh zecat --limit 3      # real
  ```
  Check those 3 products in Shopify admin against the legacy export: title, handle, **price**, tags, 9 variants and SKUs, images, status. Then `--limit 100`, then the full run (no `--limit`).
  After the first run that renames a product (zecat has 37, e.g. `01005000251-lapiz-golden`), check the redirect: `curl -sI https://<store>/products/<old-handle>` must answer `301` to the new handle.
- [ ] Daily variant limit: if `sync_run.note` says "stopped: ... daily variant creation limit", run the same command again the next day. Updates are not limited, only the ~276 new products (~2,500 variants).
- [ ] Every provider: last run `failed = 0` and nothing pending:
  check `/runs` in the dashboard.

## F. Turn on the schedule (setup.md 4) - only after E is finished
- [ ] `cp $APP/deploy/systemd/* /etc/systemd/system/ && systemctl daemon-reload` (the dashboard unit is already installed).
- [ ] `for p in zecat promoimport stocksur globalpromoitems; do systemctl enable --now shopify-sync-$p.timer; done; systemctl enable --now shopify-sync-backup.timer`.
- [ ] `systemctl list-timers 'shopify-sync*'` shows five timers (02:00, 02:30, 03:00, 03:30, backup 04:30).
- [ ] Do not enable `shopify-sync-globalpromoitems.timer` unless someone keeps `globalcatalogwoo.csv` fresh.

## G. Next day
- [ ] `journalctl -u 'shopify-sync@*' -n 100` and `tail /var/log/shopify-sync/*.log`: no failures, runs finished.
- [ ] A backup file exists in `/var/backups/shopify-sync/`; test the restore recipe once (supabase.md 5).
- [ ] Dashboard shows the runs; give the client the URL; create their account with `dashboard/users.js` (supabase.md 3).
- [ ] Keep `--grace-runs 3` and `--min-feed-ratio 0.5` (defaults): they protect against a bad feed day.

## If something goes wrong
- Stop everything: `systemctl stop 'shopify-sync-*.timer'` (a running sync can be interrupted; state is saved per product).
- Undo a retirement: `node sync/retire-products.js --restore data/retired/<manifest>.json --apply`.
- Bad seed for one provider: stop, delete that provider's `product_sync` rows (or restore the backup, supabase.md 5) and seed again.
- Product data: re-import from the CSV export taken in A.
