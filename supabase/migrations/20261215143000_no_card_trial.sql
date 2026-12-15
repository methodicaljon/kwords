-- 30-day no-card trial, and funnel columns on kw_events.
-- Safe to run again. A parent cannot set status or trial_end themselves:
-- kw_start_trial() grants one 30-day trial, and a guard trigger rejects
-- writes from the anon and authenticated roles.

create schema if not exists kw_private;
revoke all on schema kw_private from public, anon, authenticated;

-- ---------- subscriptions: one trial per user ----------

create or replace function kw_private.guard_subscriptions()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- The trial RPC and the Stripe webhook run as the function owner or
  -- service_role. A signed-in browser session must not write this table.
  if current_user in ('anon', 'authenticated', 'authenticator')
     and current_setting('kwords.trial_write', true) is distinct from '1' then
    raise exception 'subscriptions are managed by Kwords' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function kw_private.guard_subscriptions() from public, anon, authenticated;

drop trigger if exists subscriptions_guard on public.subscriptions;
create trigger subscriptions_guard
  before insert or update on public.subscriptions
  for each row execute function kw_private.guard_subscriptions();

create or replace function public.kw_start_trial()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  row public.subscriptions%rowtype;
  ends timestamptz;
  n int := 0;
begin
  if uid is null then
    raise exception 'Sign in first.' using errcode = '28000';
  end if;

  select * into row from public.subscriptions where user_id = uid;
  if found then
    if row.stripe_subscription_id is not null
       or row.trial_end is not null
       or row.status in ('active', 'trialing', 'past_due', 'unpaid', 'paused', 'canceled') then
      return jsonb_build_object(
        'granted', false,
        'status', row.status,
        'trial_end', row.trial_end,
        'current_period_end', row.current_period_end,
        'cancel_at_period_end', row.cancel_at_period_end,
        'stripe_customer_id', row.stripe_customer_id,
        'stripe_subscription_id', row.stripe_subscription_id,
        'price_id', row.price_id,
        'currency', row.currency
      );
    end if;
  end if;

  ends := now() + interval '30 days';
  perform set_config('kwords.trial_write', '1', true);
  insert into public.subscriptions as s (user_id, status, trial_end, current_period_end)
  values (uid, 'trialing', ends, ends)
  on conflict (user_id) do update
    set status = 'trialing',
        trial_end = excluded.trial_end,
        current_period_end = excluded.current_period_end
    where s.stripe_subscription_id is null
      and s.trial_end is null
      and s.status in ('incomplete', 'none');
  get diagnostics n = row_count;

  select * into row from public.subscriptions where user_id = uid;
  return jsonb_build_object(
    'granted', n > 0 and row.status = 'trialing',
    'status', row.status,
    'trial_end', row.trial_end,
    'current_period_end', row.current_period_end,
    'cancel_at_period_end', row.cancel_at_period_end,
    'stripe_customer_id', row.stripe_customer_id,
    'stripe_subscription_id', row.stripe_subscription_id,
    'price_id', row.price_id,
    'currency', row.currency
  );
end;
$$;

revoke all on function public.kw_start_trial() from public, anon;
grant execute on function public.kw_start_trial() to authenticated;

-- ---------- anonymous funnel columns ----------

create table if not exists public.kw_events (
  id bigint generated always as identity primary key,
  event text not null,
  created_at timestamptz not null default now()
);

alter table public.kw_events add column if not exists referrer text;
alter table public.kw_events add column if not exists utm_source text;
alter table public.kw_events add column if not exists utm jsonb not null default '{}'::jsonb;
alter table public.kw_events add column if not exists is_internal boolean not null default false;
alter table public.kw_events add column if not exists days_since integer;
alter table public.kw_events add column if not exists user_id uuid;

alter table public.kw_events drop constraint if exists kw_events_days_since_check;
alter table public.kw_events add constraint kw_events_days_since_check
  check (days_since is null or days_since between 0 and 4000);

alter table public.kw_events drop constraint if exists kw_events_event_check;
alter table public.kw_events add constraint kw_events_event_check
  check (event = any (array[
    'visit'::text,
    'name_entered'::text,
    'level1_start'::text,
    'level1_finish'::text,
    'play_more'::text,
    'gate_pass'::text,
    'signup_view'::text,
    'signup_submit'::text,
    'checkout_start'::text,
    'word_1_hear'::text,
    'word_1_trace'::text,
    'word_1_spell'::text,
    'word_1_done'::text,
    'word_2_done'::text,
    'word_3_done'::text,
    'hero_tap'::text,
    'hero_hear'::text,
    'hero_play'::text,
    'trial_started_no_card'::text,
    'return_visit'::text
  ]));

create or replace function kw_private.flag_internal_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  em text;
begin
  -- The browser may claim is_internal. These addresses are always internal,
  -- and user_id is taken from the session, never from the request body.
  new.user_id := auth.uid();
  if new.user_id is not null then
    select lower(email) into em from auth.users where id = new.user_id;
    if em in ('jonzormann@gmail.com', 'jon@getkwords.com')
       or em ~ '^cursor-[^@]+@getkwords\.com$' then
      new.is_internal := true;
    end if;
  end if;
  if new.referrer is not null then
    new.referrer := left(new.referrer, 500);
  end if;
  if new.utm_source is not null then
    new.utm_source := left(new.utm_source, 200);
  end if;
  if new.utm is null or pg_column_size(new.utm) > 2000 then
    new.utm := '{}'::jsonb;
  end if;
  return new;
end;
$$;

revoke all on function kw_private.flag_internal_event() from public;
grant execute on function kw_private.flag_internal_event() to anon, authenticated;

drop trigger if exists kw_events_flag on public.kw_events;
create trigger kw_events_flag
  before insert on public.kw_events
  for each row execute function kw_private.flag_internal_event();

alter table public.kw_events enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'kw_events' and cmd = 'INSERT' and 'anon' = any (roles)
  ) then
    execute $pol$
      create policy kw_events_insert_anon
        on public.kw_events
        for insert
        to anon
        with check (true)
    $pol$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'kw_events' and cmd = 'INSERT' and 'authenticated' = any (roles)
  ) then
    execute $pol$
      create policy kw_events_insert_authenticated
        on public.kw_events
        for insert
        to authenticated
        with check (true)
    $pol$;
  end if;
end $$;

grant insert on table public.kw_events to anon, authenticated;
