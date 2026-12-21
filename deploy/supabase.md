# Supabase (database and dashboard login)

Sync state lives in Supabase Postgres (schema `sync`) and dashboard accounts in Supabase Auth. The app, the supplier files, uploads, run logs and `data/exclusions.json` stay on the server.

## 1. Create the cloud project (once)
1. In the customer's Supabase organization: new project in the region closest to the VPS. Use the **Pro** plan for production (Free projects pause after a week of low activity and have no automatic backups).
2. **Authentication -> Sign In / Providers**: turn **off** "Allow new users to sign up". Keep the Email provider on. Set the minimum password length to 10.
3. Create the tables and the application role, from a clone of this repository:
   ```bash
   supabase login
   supabase link --project-ref <ref>
   supabase db push                    # applies supabase/migrations/
   ```
4. In the SQL editor, give the application role a long random password (letters and digits, so it needs no escaping in a URL):
   ```sql
   alter role sync_app password '<generated>';
   ```
5. **Project Settings -> Database**: download the SSL certificate. Do not add `sync` to the Data API's exposed schemas.

## 2. Settings for the app's `.env`
```bash
# Connect -> Session pooler (port 5432, works over IPv4), with the user changed to sync_app.<ref>
DATABASE_URL=postgresql://sync_app.<ref>:<password>@<pooler-host>:5432/postgres
DATABASE_CA_CERT=data/supabase-ca.crt        # relative to the app folder, so the same line works locally and on the server
SUPABASE_URL=https://<ref>.supabase.co
SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```
`node sync/preflight.js` checks the database connection, the login service and that sign-up is off.

## 3. Dashboard accounts
There is no sign-up page. Accounts are managed with `dashboard/users.js`, which needs the project's **secret key**. Do not leave that key in the server's `.env`; run the script from your own machine with a separate file that you do not commit (`.env*` is ignored by git):
```bash
# .env.admin: SUPABASE_URL=...  SUPABASE_SECRET_KEY=sb_secret_...
DOTENV_PATH=.env.admin node dashboard/users.js add person@example.com     # the person types their password
DOTENV_PATH=.env.admin node dashboard/users.js list | reset <email> | remove <email>
```
A removed or reset user keeps an open session for at most 8 hours. To end every session now, change `SESSION_SECRET` and restart the dashboard.

## 4. Category mapping (once)
```bash
node sync/import-legacy-categories.js                                           # decisions made in the old SQLite state, if any
node sync/import-legacy-categories.js --from data/databases/shared.sqlite3      # the 282 legacy categories
```
Existing rows are never overwritten.

## 5. Backups and restore
`deploy/backup-state.sh` (daily timer) writes `sync-<date>.sql.gz` and `exclusions-<date>.json`. The Pro plan also keeps its own daily backups, which include the accounts.

To restore into an empty database (the `sync_app` role must exist: `create role sync_app login;`):
```bash
gunzip -c sync-<date>.sql.gz | psql "<owner (postgres) connection string>" -v ON_ERROR_STOP=1 --single-transaction
```
On the existing project, drop the schema first (`drop schema sync cascade;`) with the syncs stopped, then run the statements in `supabase/migrations/*_sync_role.sql` for the grants if `psql` reports them missing.

## 6. Development and tests
Needs Docker (OrbStack) and the Supabase CLI. Keep one env file per purpose, all ignored by git:

| File | Store | Supabase |
|---|---|---|
| `.env`, `.env.dev` | dev store | local |
| `.env.prod` (becomes the server's `.env`) | production | cloud |
| `.env.admin` | | cloud URL and secret key, for `dashboard/users.js` |

```bash
supabase start          # local database and auth; applies the migrations
npm test                # uses throwaway schemas in the local database
supabase status         # local URL and keys, for .env
supabase db reset       # start over
```
Local values: `DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres`, `SUPABASE_URL=http://127.0.0.1:54321`, no certificate needed. Demo data for the dashboard: `node dashboard/seed-demo.js`, then `DB_SCHEMA=demo DASHBOARD_DEMO=1 npm run dashboard`.
