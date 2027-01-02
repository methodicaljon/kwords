-- Kwords database setup.
-- Paste this whole file into the Supabase SQL editor and press Run.
-- Safe to run again: tables stay, functions are replaced.
--
-- Before the first real use, edit the passcode on the line marked CHANGE ME.
-- Lesson rows are written only by the functions below. Families cannot read
-- each other's rows. The subscriptions table is readable by the signed-in
-- parent and writable only by the Stripe webhook (the service role).

create schema if not exists kw_private;
revoke all on schema kw_private from public, anon, authenticated;

create table if not exists kw_private.owner (
  id int primary key check (id = 1),
  passcode text not null
);

insert into kw_private.owner (id, passcode)
values (1, 'change-me-please')
on conflict (id) do nothing;

-- CHANGE ME: put a long private passcode between the quotes, then run this file
-- (or run just this line). The internal report refuses the default.
update kw_private.owner set passcode = 'change-me-please' where id = 1;

-- ---------- lessons, comparisons, feedback ----------

create table if not exists public.kw_kids (
  id text primary key,
  family_id uuid not null,
  age smallint not null check (age between 3 and 6),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Databases created before age 6 existed still have check (age between 3 and 5).
do $$
declare r record;
begin
  for r in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public'
      and rel.relname = 'kw_kids'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%age%'
  loop
    execute format('alter table public.kw_kids drop constraint %I', r.conname);
  end loop;
end $$;
alter table public.kw_kids add constraint kw_kids_age_check check (age between 3 and 6);

create table if not exists public.kw_sessions (
  session_id uuid primary key,
  family_id uuid not null,
  kid_id text not null references public.kw_kids (id) on delete cascade,
  session_date date not null,
  word text not null,
  level smallint not null,
  mastered boolean not null default false,
  stars smallint,
  trace_accuracy numeric,
  first_try boolean,
  build_errors smallint,
  seconds integer,
  created_at timestamptz not null default now()
);

create table if not exists public.kw_feedback (
  id bigint generated always as identity primary key,
  family_id uuid not null,
  category text not null check (category in ('idea', 'words', 'colouring', 'problem', 'other')),
  title text not null check (char_length(title) between 1 and 120),
  details text,
  email text,
  status text not null default 'new' check (status in ('new', 'planned', 'building', 'done', 'declined')),
  admin_note text,
  created_at timestamptz not null default now()
);

create table if not exists public.kw_votes (
  feedback_id bigint not null references public.kw_feedback (id) on delete cascade,
  family_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (feedback_id, family_id)
);

create index if not exists kw_kids_family_idx on public.kw_kids (family_id);
create index if not exists kw_kids_age_idx on public.kw_kids (age);
create index if not exists kw_sessions_kid_date_idx on public.kw_sessions (kid_id, session_date);
create index if not exists kw_sessions_date_idx on public.kw_sessions (session_date);
create index if not exists kw_feedback_family_idx on public.kw_feedback (family_id);
create index if not exists kw_feedback_status_idx on public.kw_feedback (status);

alter table public.kw_kids enable row level security;
alter table public.kw_sessions enable row level security;
alter table public.kw_feedback enable row level security;
alter table public.kw_votes enable row level security;

revoke all on table public.kw_kids, public.kw_sessions, public.kw_feedback, public.kw_votes from public, anon, authenticated;

-- ---------- subscriptions (Stripe) ----------
-- One row per parent. status trialing or active unlocks the app.
-- Parents can read their own row. They cannot write it.
-- kw_start_trial() grants one 30-day no-card trial. Stripe webhooks
-- write paid rows. A guard trigger blocks anon and authenticated writes.

create table if not exists public.subscriptions (
  user_id uuid primary key references auth.users (id) on delete cascade,
  stripe_customer_id text,
  stripe_subscription_id text,
  status text not null default 'incomplete',
  price_id text,
  currency text,
  current_period_end timestamptz,
  trial_end timestamptz,
  cancel_at_period_end boolean not null default false,
  last_event_created bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists subscriptions_customer_uidx
  on public.subscriptions (stripe_customer_id) where stripe_customer_id is not null;
create unique index if not exists subscriptions_subscription_uidx
  on public.subscriptions (stripe_subscription_id) where stripe_subscription_id is not null;

alter table public.subscriptions enable row level security;

drop policy if exists subscriptions_select_own on public.subscriptions;
create policy subscriptions_select_own
  on public.subscriptions
  for select
  to authenticated
  using (auth.uid() = user_id);

revoke all on table public.subscriptions from public, anon, authenticated;
grant select on table public.subscriptions to authenticated;

-- The trial length is fixed here. The caller cannot pass a date or a status.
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

create or replace function kw_private.guard_subscriptions()
returns trigger
language plpgsql
set search_path = public
as $$
begin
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

create or replace function kw_private.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists subscriptions_touch on public.subscriptions;
create trigger subscriptions_touch
  before update on public.subscriptions
  for each row execute function kw_private.touch_updated_at();

revoke all on function kw_private.touch_updated_at() from public, anon, authenticated;

-- ---------- helpers ----------

create or replace function kw_private.pass_ok(p_pass text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from kw_private.owner o
    where o.id = 1
      and p_pass is not null
      and length(p_pass) > 0
      and o.passcode = p_pass
  );
$$;

revoke all on function kw_private.pass_ok(text) from public, anon, authenticated;

-- Average mastered words by day-of-journey for one age group.
-- Each point is [day, average]. Day 0 is each child's first mastered word.
create or replace function kw_private.age_curve(p_age int)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with learned as (
    select s.kid_id, s.word, min(s.session_date) as learned_on
    from public.kw_sessions s
    join public.kw_kids k on k.id = s.kid_id
    where k.age = p_age and s.mastered
    group by s.kid_id, s.word
  ),
  bounds as (
    select kid_id, min(learned_on) as first_day, max(learned_on) as last_day
    from learned
    group by kid_id
  ),
  days as (
    select b.kid_id, b.first_day, gs.d::int as day
    from bounds b
    cross join lateral generate_series(0, least((b.last_day - b.first_day), 180)) as gs(d)
  ),
  counts as (
    select d.day, d.kid_id,
      (select count(*)::numeric from learned l
        where l.kid_id = d.kid_id
          and (l.learned_on - d.first_day) <= d.day) as words
    from days d
  ),
  avgd as (
    select day, round(avg(words), 2) as avg_words
    from counts
    group by day
  )
  select coalesce(jsonb_agg(jsonb_build_array(day, avg_words) order by day), '[]'::jsonb)
  from avgd;
$$;

revoke all on function kw_private.age_curve(int) from public, anon, authenticated;

-- ---------- app functions (anon key may call these; tables stay locked) ----------

create or replace function public.kw_log_sessions(
  p_family uuid,
  p_kid text,
  p_age int,
  p_sessions jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id text;
  v_item jsonb;
  v_word text;
  v_date text;
begin
  if p_age is null or p_age < 3 or p_age > 6 then
    raise exception 'invalid age';
  end if;
  if p_kid is null or p_kid !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'invalid child id';
  end if;
  if p_sessions is null then
    p_sessions := '[]'::jsonb;
  end if;
  if jsonb_typeof(p_sessions) <> 'array' then
    raise exception 'sessions must be a list';
  end if;
  if jsonb_array_length(p_sessions) > 50 then
    raise exception 'too many sessions';
  end if;

  insert into public.kw_kids as k (id, family_id, age)
  values (p_kid, p_family, p_age)
  on conflict (id) do update
    set age = excluded.age, updated_at = now()
    where k.family_id = excluded.family_id
  returning id into v_id;

  if v_id is null then
    raise exception 'kid belongs to another family';
  end if;

  for v_item in select value from jsonb_array_elements(p_sessions)
  loop
    begin
      v_word := lower(coalesce(v_item->>'word', ''));
      v_date := coalesce(v_item->>'session_date', '');
      if coalesce(v_item->>'session_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        continue;
      end if;
      if v_word !~ '^[a-z]{2,16}$' then
        continue;
      end if;
      if v_date !~ '^\d{4}-\d{2}-\d{2}$' then
        continue;
      end if;
      if (v_date::date) > current_date + 1 or (v_date::date) < date '2020-01-01' then
        continue;
      end if;

      insert into public.kw_sessions (
        session_id, family_id, kid_id, session_date, word, level, mastered,
        stars, trace_accuracy, first_try, build_errors, seconds
      ) values (
        (v_item->>'session_id')::uuid,
        p_family,
        p_kid,
        v_date::date,
        v_word,
        least(4, greatest(1, coalesce((v_item->>'level')::int, 1))),
        coalesce((v_item->>'mastered')::boolean, false),
        least(5, greatest(0, coalesce((v_item->>'stars')::int, 0))),
        case
          when nullif(v_item->>'trace_accuracy', '') is null then null
          when (v_item->>'trace_accuracy')::numeric < 0 then null
          when (v_item->>'trace_accuracy')::numeric > 1 then null
          else (v_item->>'trace_accuracy')::numeric
        end,
        case
          when v_item->'first_try' is null or jsonb_typeof(v_item->'first_try') = 'null' then null
          when v_item->>'first_try' = 'true' then true
          when v_item->>'first_try' = 'false' then false
          else null
        end,
        least(100, greatest(0, coalesce((v_item->>'build_errors')::int, 0))),
        least(7200, greatest(0, coalesce((v_item->>'seconds')::int, 0)))
      )
      on conflict (session_id) do nothing;
    exception when others then
      -- one bad lesson should not block the rest of the batch
      null;
    end;
  end loop;
end;
$$;

create or replace function public.kw_delete_kid(p_family uuid, p_kid text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_kid is null or char_length(p_kid) > 64 then
    raise exception 'invalid child id';
  end if;
  delete from public.kw_kids where id = p_kid and family_id = p_family;
end;
$$;

create or replace function public.kw_submit_feedback(
  p_family uuid,
  p_category text,
  p_title text,
  p_details text,
  p_email text
)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id bigint;
  v_title text := left(btrim(coalesce(p_title, '')), 120);
  v_details text := nullif(left(btrim(coalesce(p_details, '')), 2000), '');
  v_email text := nullif(left(btrim(coalesce(p_email, '')), 200), '');
begin
  if p_category not in ('idea', 'words', 'colouring', 'problem', 'other') then
    raise exception 'invalid category';
  end if;
  if char_length(v_title) < 1 then
    raise exception 'title required';
  end if;
  if v_email is not null and v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    v_email := null;
  end if;
  insert into public.kw_feedback (family_id, category, title, details, email)
  values (p_family, p_category, v_title, v_details, v_email)
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.kw_my_feedback(p_family uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', f.id,
    'status', f.status,
    'admin_note', f.admin_note
  ) order by f.created_at desc), '[]'::jsonb)
  from public.kw_feedback f
  where f.family_id = p_family;
$$;

create or replace function public.kw_board(p_family uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', b.id,
    'title', b.title,
    'status', b.status,
    'votes', b.votes,
    'voted', b.voted,
    'mine', b.mine,
    'admin_note', b.admin_note
  ) order by b.votes desc, b.created_at desc), '[]'::jsonb)
  from (
    select f.id, f.title, f.status, f.admin_note, f.created_at,
      (select count(*) from public.kw_votes v where v.feedback_id = f.id) as votes,
      exists (
        select 1 from public.kw_votes v
        where v.feedback_id = f.id and v.family_id = p_family
      ) as voted,
      (f.family_id = p_family) as mine
    from public.kw_feedback f
    where f.status in ('planned', 'building', 'done')
  ) b;
$$;

create or replace function public.kw_vote(p_family uuid, p_feedback bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_voted boolean;
  v_votes int;
begin
  if not exists (
    select 1 from public.kw_feedback
    where id = p_feedback and status in ('planned', 'building', 'done')
  ) then
    raise exception 'idea not on the board';
  end if;
  if exists (select 1 from public.kw_votes where feedback_id = p_feedback and family_id = p_family) then
    delete from public.kw_votes where feedback_id = p_feedback and family_id = p_family;
    v_voted := false;
  else
    insert into public.kw_votes (feedback_id, family_id) values (p_feedback, p_family);
    v_voted := true;
  end if;
  select count(*) into v_votes from public.kw_votes where feedback_id = p_feedback;
  return jsonb_build_object('voted', v_voted, 'votes', v_votes);
end;
$$;

-- Percentiles are the share of same-age children with a lower number.
-- curve is [[day, average words], ...] for that age.
create or replace function public.kw_compare(p_family uuid, p_kid text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_age int;
  v_has boolean;
  v_words numeric;
  v_days numeric;
  v_trace numeric;
  v_first numeric;
  v_n int;
  v_mean_words numeric;
  v_mean_days numeric;
  v_mean_trace numeric;
  v_mean_first numeric;
  v_below_words int;
  v_below_days int;
  v_below_trace int;
  v_below_first int;
  v_n_trace int;
  v_n_first int;
  v_pct_words numeric;
  v_pct_days numeric;
  v_pct_trace numeric;
  v_pct_first numeric;
  v_overall numeric;
  v_curve jsonb;
begin
  if p_kid is null or p_kid !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return jsonb_build_object(
      'n', 0,
      'metrics', jsonb_build_object('words', jsonb_build_object('value', null)),
      'overall', jsonb_build_object('pct', null),
      'curve', '[]'::jsonb
    );
  end if;

  select age into v_age from public.kw_kids where id = p_kid and family_id = p_family;
  if v_age is null then
    return jsonb_build_object(
      'n', 0,
      'metrics', jsonb_build_object('words', jsonb_build_object('value', null)),
      'overall', jsonb_build_object('pct', null),
      'curve', '[]'::jsonb
    );
  end if;

  select kw_private.age_curve(v_age) into v_curve;

  select
    count(*) > 0,
    count(distinct word) filter (where mastered),
    count(distinct session_date),
    avg(trace_accuracy),
    avg(case when first_try then 1.0 when first_try is false then 0.0 end)
  into v_has, v_words, v_days, v_trace, v_first
  from public.kw_sessions
  where kid_id = p_kid;

  select count(*) into v_n
  from public.kw_kids k
  where k.age = v_age
    and exists (select 1 from public.kw_sessions s where s.kid_id = k.id);

  if not coalesce(v_has, false) then
    return jsonb_build_object(
      'n', coalesce(v_n, 0),
      'metrics', jsonb_build_object('words', jsonb_build_object('value', null)),
      'overall', jsonb_build_object('pct', null),
      'curve', coalesce(v_curve, '[]'::jsonb)
    );
  end if;

  with peers as (
    select k.id,
      count(distinct s.word) filter (where s.mastered)::numeric as words,
      count(distinct s.session_date)::numeric as days,
      avg(s.trace_accuracy) as trace,
      avg(case when s.first_try then 1.0 when s.first_try is false then 0.0 end) as first_try
    from public.kw_kids k
    join public.kw_sessions s on s.kid_id = k.id
    where k.age = v_age
    group by k.id
  )
  select
    count(*),
    avg(words), avg(days), avg(trace), avg(first_try),
    count(*) filter (where words < v_words),
    count(*) filter (where days < v_days),
    count(*) filter (where trace is not null and v_trace is not null and trace < v_trace),
    count(*) filter (where first_try is not null and v_first is not null and first_try < v_first),
    count(*) filter (where trace is not null),
    count(*) filter (where first_try is not null)
  into v_n, v_mean_words, v_mean_days, v_mean_trace, v_mean_first,
       v_below_words, v_below_days, v_below_trace, v_below_first, v_n_trace, v_n_first
  from peers;

  v_pct_words := case when v_n > 0 then round(100.0 * v_below_words / v_n, 1) else null end;
  v_pct_days := case when v_n > 0 then round(100.0 * v_below_days / v_n, 1) else null end;
  v_pct_trace := case when v_trace is not null and v_n_trace > 0 then round(100.0 * v_below_trace / v_n_trace, 1) else null end;
  v_pct_first := case when v_first is not null and v_n_first > 0 then round(100.0 * v_below_first / v_n_first, 1) else null end;

  select round(avg(p), 1) into v_overall
  from (values (v_pct_words), (v_pct_days), (v_pct_trace), (v_pct_first)) as v(p)
  where p is not null;

  return jsonb_build_object(
    'n', coalesce(v_n, 0),
    'overall', jsonb_build_object('pct', v_overall),
    'metrics', jsonb_build_object(
      'words', jsonb_build_object('value', v_words, 'mean', round(coalesce(v_mean_words, 0), 2), 'pct', v_pct_words),
      'days', jsonb_build_object('value', v_days, 'mean', round(coalesce(v_mean_days, 0), 2), 'pct', v_pct_days),
      'trace', jsonb_build_object('value', v_trace, 'mean', v_mean_trace, 'pct', v_pct_trace),
      'first_try', jsonb_build_object('value', v_first, 'mean', v_mean_first, 'pct', v_pct_first)
    ),
    'curve', coalesce(v_curve, '[]'::jsonb)
  );
end;
$$;

create or replace function public.kw_admin_report(p_pass text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_default boolean;
  v_totals jsonb;
  v_by_age jsonb;
  v_hist jsonb;
  v_curves jsonb;
  v_daily jsonb;
  v_feedback jsonb;
  v_kids jsonb;
begin
  if not kw_private.pass_ok(p_pass) then
    raise exception 'Wrong passcode';
  end if;
  select passcode = 'change-me-please' into v_default from kw_private.owner where id = 1;

  select jsonb_build_object(
    'families', (select count(distinct family_id) from public.kw_kids),
    'kids', (select count(*) from public.kw_kids),
    'active7', (select count(distinct kid_id) from public.kw_sessions where session_date >= current_date - 6),
    'active30', (select count(distinct kid_id) from public.kw_sessions where session_date >= current_date - 29),
    'lessons7', (select count(*) from public.kw_sessions where session_date >= current_date - 6),
    'lessons', (select count(*) from public.kw_sessions),
    'feedback_new', (select count(*) from public.kw_feedback where status = 'new')
  ) into v_totals;

  select coalesce(jsonb_agg(jsonb_build_object(
    'age', age, 'kids', kids, 'active7', active7,
    'words', round(words::numeric, 2), 'days', round(days::numeric, 2),
    'trace', trace, 'first_try', first_try
  ) order by age), '[]'::jsonb)
  into v_by_age
  from (
    select age,
      count(*) as kids,
      count(*) filter (where last_day >= current_date - 6) as active7,
      avg(words) as words,
      avg(days) as days,
      avg(trace) as trace,
      avg(first_try) as first_try
    from (
      select k.id, k.age,
        count(distinct s.word) filter (where s.mastered)::numeric as words,
        count(distinct s.session_date)::numeric as days,
        avg(s.trace_accuracy) as trace,
        avg(case when s.first_try then 1.0 when s.first_try is false then 0.0 end) as first_try,
        max(s.session_date) as last_day
      from public.kw_kids k
      left join public.kw_sessions s on s.kid_id = k.id
      group by k.id, k.age
    ) per
    group by age
  ) ages;

  select coalesce(jsonb_agg(jsonb_build_object(
    'age', age, 'bin', bin, 'kids', kids
  ) order by age, bin), '[]'::jsonb)
  into v_hist
  from (
    select age, (floor(words / 5) * 5)::int as bin, count(*) as kids
    from (
      select k.age, count(distinct s.word) filter (where s.mastered)::numeric as words
      from public.kw_kids k
      left join public.kw_sessions s on s.kid_id = k.id
      group by k.id, k.age
    ) per
    group by age, bin
  ) h;

  select coalesce(jsonb_object_agg(age::text, kw_private.age_curve(age)), '{}'::jsonb)
  into v_curves
  from (select distinct age from public.kw_kids) a;

  select coalesce(jsonb_agg(jsonb_build_object(
    'day', to_char(d, 'YYYY-MM-DD'),
    'kids', coalesce(x.kids, 0),
    'lessons', coalesce(x.lessons, 0)
  ) order by d), '[]'::jsonb)
  into v_daily
  from generate_series(current_date - 29, current_date, interval '1 day') as d
  left join (
    select session_date, count(distinct kid_id) as kids, count(*) as lessons
    from public.kw_sessions
    where session_date >= current_date - 29
    group by session_date
  ) x on x.session_date = d::date;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', f.id,
    'title', f.title,
    'category', f.category,
    'details', f.details,
    'status', f.status,
    'votes', (select count(*) from public.kw_votes v where v.feedback_id = f.id),
    'email', f.email,
    'admin_note', f.admin_note,
    'created_at', f.created_at
  ) order by f.created_at desc), '[]'::jsonb)
  into v_feedback
  from public.kw_feedback f;

  select coalesce(jsonb_agg(to_jsonb(k) order by k.last_day desc nulls last), '[]'::jsonb)
  into v_kids
  from (
    select k.id as kid, k.age,
      count(distinct s.word) filter (where s.mastered) as words,
      count(distinct s.session_date) as days,
      avg(s.trace_accuracy) as trace,
      avg(case when s.first_try then 1.0 when s.first_try is false then 0.0 end) as first_try,
      coalesce(sum(s.stars), 0) as stars,
      coalesce(sum(s.seconds), 0) / 60.0 as minutes,
      max(s.session_date) as last_day,
      k.created_at::date as joined
    from public.kw_kids k
    left join public.kw_sessions s on s.kid_id = k.id
    group by k.id, k.age, k.created_at
    order by max(s.session_date) desc nulls last
    limit 5000
  ) k;

  return jsonb_build_object(
    'generated_at', to_jsonb(now()),
    'default_pass', coalesce(v_default, false),
    'totals', v_totals,
    'by_age', coalesce(v_by_age, '[]'::jsonb),
    'hist', coalesce(v_hist, '[]'::jsonb),
    'curves', coalesce(v_curves, '{}'::jsonb),
    'daily', coalesce(v_daily, '[]'::jsonb),
    'feedback', coalesce(v_feedback, '[]'::jsonb),
    'kids', coalesce(v_kids, '[]'::jsonb)
  );
end;
$$;

create or replace function public.kw_admin_update_feedback(
  p_pass text,
  p_id bigint,
  p_status text,
  p_note text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not kw_private.pass_ok(p_pass) then
    raise exception 'Wrong passcode';
  end if;
  if p_status not in ('new', 'planned', 'building', 'done', 'declined') then
    raise exception 'invalid status';
  end if;
  update public.kw_feedback
    set status = p_status,
        admin_note = nullif(left(btrim(coalesce(p_note, '')), 1000), '')
    where id = p_id;
  if not found then
    raise exception 'idea not found';
  end if;
end;
$$;

revoke all on function public.kw_log_sessions(uuid, text, int, jsonb) from public;
revoke all on function public.kw_delete_kid(uuid, text) from public;
revoke all on function public.kw_submit_feedback(uuid, text, text, text, text) from public;
revoke all on function public.kw_my_feedback(uuid) from public;
revoke all on function public.kw_board(uuid) from public;
revoke all on function public.kw_vote(uuid, bigint) from public;
revoke all on function public.kw_compare(uuid, text) from public;
revoke all on function public.kw_admin_report(text) from public;
revoke all on function public.kw_admin_update_feedback(text, bigint, text, text) from public;

grant execute on function public.kw_log_sessions(uuid, text, int, jsonb) to anon, authenticated;
grant execute on function public.kw_delete_kid(uuid, text) to anon, authenticated;
grant execute on function public.kw_submit_feedback(uuid, text, text, text, text) to anon, authenticated;
grant execute on function public.kw_my_feedback(uuid) to anon, authenticated;
grant execute on function public.kw_board(uuid) to anon, authenticated;
grant execute on function public.kw_vote(uuid, bigint) to anon, authenticated;
grant execute on function public.kw_compare(uuid, text) to anon, authenticated;
grant execute on function public.kw_admin_report(text) to anon, authenticated;
grant execute on function public.kw_admin_update_feedback(text, bigint, text, text) to anon, authenticated;

-- ---------- anonymous funnel (kw_events) ----------
-- The page posts the event name plus referrer, utm fields and is_internal.
-- parent_feedback also sends detail (the tap, plus an optional short note).
-- ?internal=1 on the site sets is_internal. Signed-in owner and cursor-* test
-- mailboxes are forced internal by the trigger. user_id comes from the session.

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
alter table public.kw_events add column if not exists detail text;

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
    'return_visit'::text,
    'parent_feedback'::text,
    'weekly_recap_shown'::text,
    'a2hs_prompt_shown'::text,
    'a2hs_prompt_dismissed'::text,
    'a2hs_installed'::text
  ]));

alter table public.kw_events drop constraint if exists kw_events_detail_check;
alter table public.kw_events add constraint kw_events_detail_check
  check (detail is null or char_length(detail) <= 180);

create or replace function kw_private.flag_internal_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  em text;
begin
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
  if new.detail is not null then
    new.detail := left(btrim(regexp_replace(new.detail, '\s+', ' ', 'g')), 180);
    if new.detail = '' then
      new.detail := null;
    end if;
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
