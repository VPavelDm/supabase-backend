-- Treddy without an app: Claude or ChatGPT is the whole interface.
--
-- DELETES EVERYTHING the old Treddy kept: accounts and their Threads tokens,
-- voices (accounts.settings), planned posts, devices, assistants' access. The
-- owner decided this on 2026-12-29: nobody else used it, and Threads itself
-- still has every published post. Only the `treddy` schema, its cron jobs and
-- its two app_config rows go; the other apps on this project aren't touched.
--
-- What replaces it:
--   * users            an owner; several Threads accounts belong to one.
--   * accounts         a Threads account. Disconnecting drops the token and
--                      keeps the history, so connecting again carries on.
--   * account_briefs   goal, instructions and thoughts per account. Every edit
--                      is a new row; the highest version is the current one.
--   * voices           how a kind of post should look. Content lives in
--                      voice_versions, so statistics can tell an edited voice
--                      from what it was before. Removing one archives it.
--   * plans, planned_posts   what was written in a chat, and with which voice.
--                      Nothing here is ever published by Treddy.
--   * published_posts  what Threads says is live on the account. planned_post_id
--                      ties a post to its plan; without one it has no voice.
--   * post_stats_daily the numbers as they stood each day. Threads only gives
--                      lifetime totals, so "views after 7 days" exists only
--                      because this table does.
--   * account_stats_daily    followers per day, which Threads has no history of.
--   * mcp_clients, mcp_grants, login_flows   the connector's OAuth. Only
--                      SHA-256 hashes of tokens and secrets are stored.
--
-- The schema is not exposed through PostgREST: it holds Threads tokens.

select cron.unschedule(jobname) from cron.job where jobname like 'treddy-%';

drop schema if exists treddy cascade;
create schema treddy;

delete from public.app_config
where key in ('treddy_ios_minimum_version', 'treddy_ios_recommended_version');

-- MARK: Accounts

create table treddy.users (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now()
);

create table treddy.accounts (
  threads_user_id text primary key,
  user_id uuid not null references treddy.users (id) on delete cascade,
  username text not null,
  -- Null while disconnected.
  access_token text,
  token_expires_at timestamptz,
  -- Set when Threads rejects the token; cleared by connecting again.
  needs_reauth boolean not null default false,
  -- IANA name. Null until the owner says it in a chat.
  time_zone text,
  -- The last time posts and numbers were read from Threads, and how far back.
  synced_at timestamptz,
  synced_from timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index accounts_user_idx on treddy.accounts (user_id);

create table treddy.account_briefs (
  threads_user_id text not null
    references treddy.accounts (threads_user_id) on delete cascade,
  version int not null,
  goal text not null default '',
  instructions text not null default '',
  thoughts text not null default '',
  created_at timestamptz not null default now(),
  primary key (threads_user_id, version)
);

-- MARK: Voices

create table treddy.voices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references treddy.users (id) on delete cascade,
  name text not null,
  current_version int not null default 1,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- An archived voice keeps its name without blocking a new one.
create unique index voices_name_key on treddy.voices (user_id, lower(name))
  where archived_at is null;

create table treddy.voice_versions (
  voice_id uuid not null references treddy.voices (id) on delete cascade,
  version int not null,
  instructions text not null,
  notes text not null default '',
  templates jsonb not null default '[]'::jsonb check (jsonb_typeof(templates) = 'array'),
  examples jsonb not null default '[]'::jsonb check (jsonb_typeof(examples) = 'array'),
  created_at timestamptz not null default now(),
  primary key (voice_id, version)
);

-- MARK: Plans

create table treddy.plans (
  id uuid primary key default gen_random_uuid(),
  threads_user_id text not null
    references treddy.accounts (threads_user_id) on delete cascade,
  name text not null default '',
  days int,
  posts_per_day int,
  created_at timestamptz not null default now()
);
create index plans_account_idx on treddy.plans (threads_user_id);

create table treddy.planned_posts (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references treddy.plans (id) on delete cascade,
  threads_user_id text not null
    references treddy.accounts (threads_user_id) on delete cascade,
  voice_id uuid,
  voice_version int,
  text text not null,
  follow_ups jsonb not null default '[]'::jsonb check (jsonb_typeof(follow_ups) = 'array'),
  scheduled_at timestamptz not null,
  -- What the post was before each edit, oldest first.
  history jsonb not null default '[]'::jsonb check (jsonb_typeof(history) = 'array'),
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (voice_id, voice_version)
    references treddy.voice_versions (voice_id, version),
  check ((voice_id is null) = (voice_version is null))
);
create index planned_posts_account_idx on treddy.planned_posts (threads_user_id, scheduled_at);
create index planned_posts_voice_idx on treddy.planned_posts (voice_id, voice_version);
create index planned_posts_plan_idx on treddy.planned_posts (plan_id);

-- MARK: What is live on Threads

create table treddy.published_posts (
  media_id text primary key,
  threads_user_id text not null
    references treddy.accounts (threads_user_id) on delete cascade,
  text text not null,
  permalink text,
  media_type text not null default '',
  is_quote_post boolean not null default false,
  published_at timestamptz not null,
  planned_post_id uuid unique references treddy.planned_posts (id) on delete set null,
  -- exact: Treddy, on identical text. chat: the owner confirmed it in a chat.
  -- none: the owner said it comes from no plan, so it isn't brought up again.
  link_source text check (link_source in ('exact', 'chat', 'none')),
  -- Threads stopped listing it: deleted or hidden there.
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((planned_post_id is null) or (link_source in ('exact', 'chat')))
);
create index published_posts_account_idx
  on treddy.published_posts (threads_user_id, published_at desc);

create table treddy.post_stats_daily (
  media_id text not null references treddy.published_posts (media_id) on delete cascade,
  day date not null,
  captured_at timestamptz not null,
  views int not null default 0,
  likes int not null default 0,
  replies int not null default 0,
  reposts int not null default 0,
  quotes int not null default 0,
  shares int not null default 0,
  primary key (media_id, day)
);

create table treddy.account_stats_daily (
  threads_user_id text not null
    references treddy.accounts (threads_user_id) on delete cascade,
  day date not null,
  followers int not null,
  captured_at timestamptz not null default now(),
  primary key (threads_user_id, day)
);

-- MARK: The connector's OAuth

create table treddy.mcp_clients (
  client_id text primary key,
  client_name text not null,
  redirect_uris jsonb not null check (jsonb_typeof(redirect_uris) = 'array'),
  -- The host of an https client_id we fetched (claude.ai). Clients that
  -- registered themselves picked their own name, so they never have one.
  verified_host text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table treddy.mcp_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references treddy.users (id) on delete cascade,
  client_id text not null references treddy.mcp_clients (client_id) on delete cascade,
  resource text not null,
  access_token_hash text not null unique,
  access_expires_at timestamptz not null,
  refresh_token_hash text not null unique,
  previous_refresh_hash text,
  refreshed_at timestamptz,
  refresh_expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index mcp_grants_user_idx on treddy.mcp_grants (user_id);
create index mcp_grants_client_idx on treddy.mcp_grants (client_id);
create index mcp_grants_previous_refresh_idx on treddy.mcp_grants (previous_refresh_hash);

-- One trip through Threads' sign-in, ten minutes long.
--   authorize: an assistant connecting. pending → issued (its authorization
--              code went to the browser) → used (exchanged for tokens).
--   connect:   the owner adding a Threads account from a one-time link made
--              in a chat. pending → used.
create table treddy.login_flows (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('authorize', 'connect')),
  status text not null default 'pending' check (status in ('pending', 'issued', 'used')),
  -- Sent to Threads and back.
  state_hash text unique,
  -- In a cookie: whoever returns from Threads must be who left for it.
  browser_hash text,
  -- connect only: the one-time link, and whose it is.
  link_hash text unique,
  user_id uuid references treddy.users (id) on delete cascade,
  -- authorize only: the assistant's OAuth request.
  client_id text references treddy.mcp_clients (client_id) on delete cascade,
  redirect_uri text,
  code_challenge text,
  client_state text,
  resource text,
  auth_code_hash text unique,
  auth_code_expires_at timestamptz,
  grant_id uuid references treddy.mcp_grants (id) on delete set null,
  expires_at timestamptz not null default now() + interval '10 minutes',
  created_at timestamptz not null default now()
);

-- MARK: Housekeeping

create table treddy.daily_counts (
  caller text not null,
  day date not null default current_date,
  count int not null default 0,
  primary key (caller, day)
);

create table treddy.job_runs (
  id bigint generated always as identity primary key,
  job text not null,
  started_at timestamptz not null,
  finished_at timestamptz not null default now(),
  ok_count int not null default 0,
  fail_count int not null default 0,
  error text
);
create index job_runs_job_idx on treddy.job_runs (job, finished_at desc);

do $$
declare
  t text;
begin
  foreach t in array array['accounts', 'voices', 'planned_posts', 'published_posts', 'mcp_clients'] loop
    execute format(
      'create trigger treddy_set_updated_at before update on treddy.%I
         for each row execute function shared.set_updated_at()', t);
  end loop;
  for t in select tablename from pg_tables where schemaname = 'treddy' loop
    execute format('alter table treddy.%I enable row level security', t);
  end loop;
end $$;

-- The secret the first Treddy migration made is still in the Vault.
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'treddy_cron_secret') then
    perform vault.create_secret(
      encode(extensions.gen_random_bytes(24), 'hex'),
      'treddy_cron_secret',
      'Authorizes pg_cron calls to the treddy edge function'
    );
  end if;
end $$;

select cron.schedule('treddy-refresh-tokens', '43 3 * * *', $$
  select net.http_post(
    url := 'https://ttjzshiaatqvszckjlhw.supabase.co/functions/v1/treddy/refresh-tokens',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-treddy-cron-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'treddy_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 50000
  )
$$);

select cron.schedule('treddy-collect-stats', '53 3 * * *', $$
  select net.http_post(
    url := 'https://ttjzshiaatqvszckjlhw.supabase.co/functions/v1/treddy/collect-stats',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-treddy-cron-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'treddy_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 140000
  )
$$);

-- Posts, plans, voices and numbers are kept for good.
select cron.schedule('treddy-cleanup', '17 4 * * *', $$
  delete from treddy.login_flows where expires_at < now() - interval '1 day';
  delete from treddy.mcp_grants
  where revoked_at < now() - interval '30 days'
     or refresh_expires_at < now() - interval '30 days';
  delete from treddy.mcp_clients c
  where c.created_at < now() - interval '7 days'
    and not exists (select 1 from treddy.mcp_grants g where g.client_id = c.client_id)
    and not exists (select 1 from treddy.login_flows f where f.client_id = c.client_id);
  delete from treddy.daily_counts where day < current_date - 30;
  delete from treddy.job_runs where finished_at < now() - interval '30 days';
$$);
