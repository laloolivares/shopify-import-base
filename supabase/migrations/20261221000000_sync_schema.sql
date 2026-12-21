-- Sync state. A private schema: it is not listed in the Data API's exposed schemas.
-- The tests apply this file under a throwaway schema name, so keep the schema name in the first two statements only.
create schema if not exists sync;
set local search_path to sync;

create table product_sync (
  provider text not null,
  provider_product_id text not null,
  handle text not null,
  shopify_product_gid text,
  content_hash text,
  images_hash text,
  status text not null default 'pending',   -- pending | synced | failed | archived | deleted
  missing_count integer not null default 0,
  last_synced_at timestamptz,
  last_seen_at timestamptz,
  last_error text,
  primary key (provider, provider_product_id)
);

create table variant_sync (
  provider text not null,
  sku text not null,
  product_gid text,
  shopify_variant_gid text,
  inventory_item_gid text,
  primary key (provider, sku)
);

create table sync_run (
  run_id text primary key,
  provider text not null,
  mode text not null,
  started_at timestamptz not null,
  finished_at timestamptz,
  created integer default 0, updated integer default 0, unchanged integer default 0,
  archived integer default 0, deleted integer default 0, failed integer default 0,
  note text
);

create table sync_event (
  id bigint generated always as identity primary key,
  run_id text not null,
  provider_product_id text,
  action text not null,
  ok integer not null,
  error text,
  cost integer,
  ts timestamptz not null
);

-- Global provider-category -> Shopify tag mapping, edited from the dashboard.
-- ignored = 1: the category is deliberately not turned into a tag.
create table category_map (
  provider text not null,
  category_name text not null,
  label text,
  ignored integer not null default 0,
  updated_at timestamptz not null,
  primary key (provider, category_name)
);

-- Every raw category seen in a full feed, with how many products carry it.
create table category_seen (
  provider text not null,
  category_name text not null,
  product_count integer not null default 0,
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null,
  primary key (provider, category_name)
);

-- File imports (CSV / Excel uploaded from the dashboard). See sync/file-import/jobs.js.
create table import_job (
  id text primary key,
  created_at timestamptz not null,
  filename text not null,
  -- uploaded | previewing | previewed | queued | running | done | failed | cancelled
  -- | rolling_back | rolled_back | rollback_partial
  status text not null,
  rows_total integer default 0, rows_valid integer default 0, rows_invalid integer default 0,
  preview_created integer, preview_updated integer, preview_unchanged integer, preview_unmapped integer,
  has_images_zip integer not null default 0,
  warnings text,            -- JSON array of strings
  run_id text,              -- sync_run of the apply
  rollback_run_id text,     -- sync_run of the rollback
  error text,
  progress_done integer default 0, progress_total integer default 0,
  heartbeat_at timestamptz,
  finished_at timestamptz
);

create table import_row_error (
  id bigint generated always as identity primary key,
  job_id text not null,
  row_number integer not null,
  column_name text,
  message text not null
);

-- One row per product touched by an applied job: what is needed to undo it.
create table import_job_item (
  job_id text not null,
  provider_product_id text not null,
  action text not null,              -- create | update
  shopify_gid text,
  applied_at timestamptz not null,
  prev_input_json text,
  prev_media_json text,
  prev_content_hash text,
  prev_images_hash text,
  prev_status text,
  rolled_back integer not null default 0,
  rollback_error text,
  primary key (job_id, provider_product_id)
);

-- Last input sent to Shopify per product (only for adapters with keepSnapshots).
create table product_last_input (
  provider text not null,
  provider_product_id text not null,
  input_json text not null,
  updated_at timestamptz not null,
  primary key (provider, provider_product_id)
);

create index idx_sync_event_run on sync_event (run_id, ok);
create index idx_sync_run_provider on sync_run (provider, started_at);
create index idx_import_row_error_job on import_row_error (job_id, row_number);
create index idx_import_item_product on import_job_item (provider_product_id, applied_at);
