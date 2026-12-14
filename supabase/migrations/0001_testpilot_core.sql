-- TestPilot core schema (ARD "Data model": twelve core tables).
-- The Phase 1 MVP runs on local SQLite (src/lib/db.ts) with the same table and
-- column names; apply this when moving to Supabase Postgres.

create extension if not exists pgcrypto;

create type severity as enum ('critical', 'high', 'medium', 'low');
create type finding_status as enum ('open', 'prompt_copied', 'fixed', 'ignored');
create type scan_trigger as enum ('manual', 'push', 'pr', 'schedule');
create type run_status as enum ('queued', 'running', 'done', 'failed');

create table organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  plan text not null default 'internal',
  created_at timestamptz not null default now()
);

create table users (
  id uuid primary key references auth.users on delete cascade,
  org_id uuid not null references organizations on delete cascade,
  email text not null,
  role text not null check (role in ('owner', 'dev', 'viewer')),
  created_at timestamptz not null default now()
);

create table github_installations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  installation_id bigint not null unique,
  account_login text not null,
  created_at timestamptz not null default now()
);

create table repositories (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  installation_id bigint references github_installations (installation_id),
  github_repo_id bigint unique,
  full_name text not null,
  language text,
  default_branch text,
  private boolean not null default true,
  staging_url text,
  detected_stack jsonb,
  created_at timestamptz not null default now()
);

create table verified_targets (
  id uuid primary key default gen_random_uuid(),
  repo_id uuid not null references repositories on delete cascade,
  host text not null,
  method text not null check (method in ('dns', 'file')),
  token text not null,
  verified_at timestamptz,
  unique (repo_id, host)
);

-- Test logins and test API keys only. Values are encrypted with Supabase Vault;
-- this table holds the vault secret id, never plaintext.
create table secrets_vault (
  id uuid primary key default gen_random_uuid(),
  repo_id uuid not null references repositories on delete cascade,
  name text not null,
  vault_secret_id uuid not null,
  created_at timestamptz not null default now(),
  unique (repo_id, name)
);

create table scans (
  id uuid primary key default gen_random_uuid(),
  repo_id uuid not null references repositories on delete cascade,
  commit_sha text,
  branch text,
  trigger scan_trigger not null,
  status run_status not null default 'queued',
  score smallint check (score between 0 and 100),
  error text,
  claude_tokens integer not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);
create index scans_repo_created on scans (repo_id, created_at desc);

create table module_runs (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null references scans on delete cascade,
  module text not null,
  status run_status not null,
  duration_ms integer,
  raw_report_url text
);

create table findings (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null references scans on delete cascade,
  repo_id uuid not null references repositories on delete cascade,
  module text not null,
  rule_id text not null,
  severity severity not null,
  title text not null,
  file text,
  line integer,
  commit_sha text,
  in_history_only boolean not null default false,
  evidence text not null, -- masked (first 3 + last 4 characters), never a raw secret
  fingerprint text not null,
  status finding_status not null default 'open'
);
create index findings_repo_fingerprint on findings (repo_id, fingerprint);

create table fix_prompts (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null references scans on delete cascade,
  finding_ids uuid[] not null,
  title text not null,
  severity severity not null,
  prompt_text text not null,
  source text not null check (source in ('claude', 'template')),
  copied_at timestamptz,
  pr_url text
);

create table load_results (
  id uuid primary key default gen_random_uuid(),
  module_run_id uuid not null references module_runs on delete cascade,
  profile text not null check (profile in ('smoke', 'load', 'stress', 'spike', 'soak')),
  vus integer not null,
  p50 numeric, p95 numeric, p99 numeric, rps numeric, error_rate numeric
);

create table artifacts (
  id uuid primary key default gen_random_uuid(),
  module_run_id uuid not null references module_runs on delete cascade,
  type text not null check (type in ('video', 'trace', 'screenshot', 'har')),
  storage_url text not null,
  expires_at timestamptz -- videos/traces: 30 days by default
);

-- Audit log of every scan, export and prompt copy (ARD: platform security).
create table audit_log (
  id bigint generated always as identity primary key,
  org_id uuid references organizations on delete cascade,
  user_id uuid references users on delete set null,
  action text not null,
  detail jsonb,
  at timestamptz not null default now()
);

-- Row level security: members read only their organization's data. Runners never
-- connect to the database; they post results through the signed internal API,
-- which uses the service role on the server only.
do $$
declare t text;
begin
  foreach t in array array['organizations','users','github_installations','repositories','verified_targets',
    'secrets_vault','scans','module_runs','findings','fix_prompts','load_results','artifacts','audit_log']
  loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

create function public.my_org() returns uuid language sql stable security definer set search_path = public as
  $$ select org_id from users where id = auth.uid() $$;

create policy org_read on organizations for select using (id = my_org());
create policy org_read on users for select using (org_id = my_org());
create policy org_read on github_installations for select using (org_id = my_org());
create policy org_read on repositories for select using (org_id = my_org());
create policy org_read on verified_targets for select using (repo_id in (select id from repositories where org_id = my_org()));
create policy org_read on scans for select using (repo_id in (select id from repositories where org_id = my_org()));
create policy org_read on module_runs for select using (scan_id in (select s.id from scans s join repositories r on r.id = s.repo_id where r.org_id = my_org()));
create policy org_read on findings for select using (repo_id in (select id from repositories where org_id = my_org()));
create policy org_read on fix_prompts for select using (scan_id in (select s.id from scans s join repositories r on r.id = s.repo_id where r.org_id = my_org()));
create policy org_read on load_results for select using (module_run_id in (select m.id from module_runs m join scans s on s.id = m.scan_id join repositories r on r.id = s.repo_id where r.org_id = my_org()));
create policy org_read on artifacts for select using (module_run_id in (select m.id from module_runs m join scans s on s.id = m.scan_id join repositories r on r.id = s.repo_id where r.org_id = my_org()));
create policy org_read on audit_log for select using (org_id = my_org());
-- secrets_vault has no select policy: only server code reads it.
