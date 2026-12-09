-- Link ProseLab accounts to Whop users independently of who bills them.
--
-- `subscriptions` holds one row per user, so a Stripe subscriber's Whop
-- identity (needed for community chat) has nowhere to live there, and a Whop
-- buyer with no app account has nothing to attach to. This table is the link.
--
-- Service-role only: RLS is on with no policies, so users can never point
-- their account at someone else's Whop identity.

create table public.whop_user_links (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  whop_user_id text not null unique check (whop_user_id like 'user\_%'),
  source text not null check (source in ('checkout', 'webhook', 'admin', 'backfill')),
  linked_at timestamptz not null default now()
);

alter table public.whop_user_links enable row level security;

comment on table public.whop_user_links is
  'Service-role-only map from ProseLab users to Whop users (user_…).';

-- Backfill from existing Whop subscriptions.
insert into public.whop_user_links (user_id, whop_user_id, source)
select s.user_id, s.external_customer_id, 'backfill'
from public.subscriptions s
where s.billing_provider = 'whop'
  and s.external_customer_id like 'user\_%'
on conflict do nothing;

-- auth.users is not exposed over the API; webhooks and admin tooling need an
-- exact, case-insensitive email lookup without paging through every user.
create or replace function public.find_user_id_by_email(p_email text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select id from auth.users where lower(email) = lower(trim(p_email)) limit 1
$$;

revoke all on function public.find_user_id_by_email(text) from public, anon, authenticated;
grant execute on function public.find_user_id_by_email(text) to service_role;
