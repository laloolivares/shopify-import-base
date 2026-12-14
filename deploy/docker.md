# Running with Docker (secondary method)

The main way to run this app in production is the VPS with systemd ([setup.md](setup.md), [vps-checklist.md](vps-checklist.md)). The Docker files are an alternative for reproducible deploys, moving between servers, or running a second instance. They use the same code, the same `data/` layout and the same scripts (`sync-run.sh`, `backup-state.sh`).

Files: `Dockerfile`, `docker-compose.yml`, `deploy/docker/Caddyfile`, `.dockerignore`. Tested locally (OrbStack): image build, dashboard health check, preflight, a sync dry-run, the state backup and the cleanup script, all against the dev store. Not tested: a public domain with real HTTPS, and a real apply from a container.

## What runs
- `dashboard`: the web dashboard (port 3000 inside the network, not published).
- `caddy`: HTTPS in front of the dashboard, 220 MB upload limit for file imports, and the `/zimg` mirror for Zecat's mislabeled images (set `IMAGE_PROXY=https://<DASHBOARD_DOMAIN>/zimg` in `.env`; see setup.md "Zecat images").
- `sync`: one-off runs, never started by `up` (profile `tools`).

`./data` on the host is mounted at `/app/data`, exactly like the VPS: state DB (`data/databases/`), run logs, uploads, rollback media, the token cache, and the tracked `exclusions.json`. Back it up like on the VPS.

## Set up
1. Clone the repo on the server and put the same untracked files as the VPS in `data/` (`databases/shared.sqlite3`, `globalpromoitems/globalcatalogwoo.csv`, see vps-checklist.md section A).
2. Create `.env` next to `docker-compose.yml` (`chmod 600`; it is never copied into the image). It holds the Shopify and supplier variables (as `.env.prod`) plus:
   ```
   DASHBOARD_DOMAIN=dashboard.example.com
   DASHBOARD_USER=...
   DASHBOARD_PASSWORD_HASH=...      # docker compose run --rm --no-deps --entrypoint node dashboard dashboard/hash-password.js '<password>'
   SESSION_SECRET=...               # long random string
   ```
   In `.env`, write every `$` of the password hash as `$$`.
3. The container user must own `data/`: `export APP_UID=$(id -u) APP_GID=$(id -g)` (or put both in `.env`) and `chown -R $APP_UID:$APP_GID data`.
4. `docker compose up -d --build`. Check `docker compose ps` (dashboard `healthy`) and open `https://<DASHBOARD_DOMAIN>`.

## Commands
```
docker compose run --rm --entrypoint node sync sync/preflight.js
docker compose run --rm --entrypoint node sync sync/seed-from-shopify.js            # dry-run; add --apply
docker compose run --rm sync zecat --dry-run --limit 3                            # adds --apply unless --dry-run
docker compose run --rm sync zecat --limit 3
docker compose run --rm --entrypoint /app/deploy/backup-state.sh -e BACKUP_DIR=/app/data/backups sync
docker compose logs -f dashboard
```
Follow the same rollout order as setup.md section 3b / vps-checklist.md section E; only the command prefix changes. Logs of `sync` runs are in `data/logs/<provider>.log`.

## Scheduling
Containers do not schedule anything. Use the host's systemd timers or cron to call `docker compose run --rm sync <provider>` (the `flock` in `sync-run.sh` still prevents two runs of one provider, the lock lives in `data/locks`). Example cron line (zecat, 03:00):
```
0 3 * * *  cd /opt/shopify-sync && docker compose run --rm -T sync zecat
```
Enable schedules only after the first full manual run of every provider, like in the VPS checklist.

## Differences from the VPS setup
- **File imports and restarts.** The dashboard starts file imports as child processes inside its own container. `docker compose restart dashboard` (or a redeploy) kills an import in progress; the job is then marked failed and can be re-applied or rolled back. Avoid restarting during an import. On the VPS `KillMode=process` prevents this.
- **Update:** `git pull && docker compose up -d --build`, then a `--dry-run --limit 3`.
- **Not in Docker:** `cleanup-data.sh` and logrotate. Run `docker compose run --rm --entrypoint /app/deploy/cleanup-data.sh sync` from cron instead; sync logs in `data/logs` are not rotated automatically.
- Keep `data/` on a local disk, never network storage (SQLite WAL).
- Image size is about 580 MB (Debian slim, `sqlite3`, `curl`, `tini`).
