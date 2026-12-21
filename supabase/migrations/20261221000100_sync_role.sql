-- The application connects as sync_app, which can only read and write the sync schema.
-- No password here: set it once per project with  alter role sync_app password '...';  (deploy/supabase.md).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'sync_app') then
    create role sync_app login;
  end if;
end $$;

grant usage on schema sync to sync_app;
grant select, insert, update, delete on all tables in schema sync to sync_app;
grant usage, select on all sequences in schema sync to sync_app;
alter default privileges in schema sync grant select, insert, update, delete on tables to sync_app;
alter default privileges in schema sync grant usage, select on sequences to sync_app;

-- Row level security on every table: only sync_app (and the owner) get rows.
do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname = 'sync' loop
    execute format('alter table sync.%I enable row level security', t.tablename);
    execute format('create policy sync_app_all on sync.%I for all to sync_app using (true) with check (true)', t.tablename);
  end loop;
end $$;
