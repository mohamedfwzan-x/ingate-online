create table if not exists public.events (
  id text primary key,
  data jsonb not null,
  version integer not null default 0,
  updated_at timestamptz not null default now()
);
create table if not exists public.app_state (
  key text primary key,
  value jsonb not null
);
alter table public.events enable row level security;
alter table public.app_state enable row level security;
-- no policies on purpose: only the server (service role key) can read/write

insert into public.app_state(key, value) values
  ('meta', '{"rev": 1}'::jsonb),
  ('current', '{"eventId": null}'::jsonb)
on conflict (key) do nothing;

create or replace function public.bump_rev() returns bigint
language sql security invoker set search_path = public as $$
  update app_state
     set value = jsonb_build_object('rev', (value->>'rev')::bigint + 1)
   where key = 'meta'
  returning (value->>'rev')::bigint;
$$;
revoke all on function public.bump_rev() from public, anon, authenticated;
grant execute on function public.bump_rev() to service_role;
