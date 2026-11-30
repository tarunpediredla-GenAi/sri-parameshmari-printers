-- Sri Parameshmari Printers — Supabase data schema
-- Run this file ONCE in the Supabase SQL Editor (Dashboard → SQL Editor)
-- for the project whose URL / service-role key are set as SUPABASE_URL and
-- SUPABASE_SERVICE_ROLE_KEY on the server.
--
-- Design: one table per old Cloud Firestore collection. Every table stores
-- the full document in a `data jsonb` column (same shape as the Firestore
-- document), keyed by the document id. A few generated columns are lifted
-- out of `data` for the filters/sorts the server performs.
--
-- Row Level Security is ENABLED on every table with NO public policies:
-- anonymous/public access is denied, and the server's service-role key
-- bypasses RLS, so only the server can read or write these tables.

create table if not exists public.categories (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  sort_order numeric generated always as (((data->>'sortOrder')::numeric)) stored
);

create table if not exists public.products (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.settings (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.artwork_uploads (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.orders (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  user_id text generated always as ((data->>'userId')) stored,
  created_at_text text generated always as ((data->>'createdAt')) stored,
  razorpay_order_id text generated always as ((data->>'razorpayOrderId')) stored
);

create table if not exists public.payment_events (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.quotes (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  user_id text generated always as ((data->>'userId')) stored,
  created_at_text text generated always as ((data->>'createdAt')) stored
);

create table if not exists public.users (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.admins (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

-- Lookup indexes for the generated columns used in filters/sorts.
create index if not exists orders_user_id_idx on public.orders (user_id);
create index if not exists orders_created_at_text_idx on public.orders (created_at_text desc);
create index if not exists orders_razorpay_order_id_idx on public.orders (razorpay_order_id);
create index if not exists quotes_user_id_idx on public.quotes (user_id);
create index if not exists quotes_created_at_text_idx on public.quotes (created_at_text desc);
create index if not exists categories_sort_order_idx on public.categories (sort_order);

-- Lock every table down: RLS on, no public policies (service role bypasses).
alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.settings enable row level security;
alter table public.artwork_uploads enable row level security;
alter table public.orders enable row level security;
alter table public.payment_events enable row level security;
alter table public.quotes enable row level security;
alter table public.users enable row level security;
alter table public.admins enable row level security;

-- The API server connects as service_role (which bypasses RLS), but table
-- privileges are separate from RLS: without this grant every query fails
-- with Postgres 42501 "permission denied for table ...". (Learned live on
-- 2026-11-30 — the storefront returned 503 until this was run.)
grant select, insert, update, delete on all tables in schema public to service_role;
