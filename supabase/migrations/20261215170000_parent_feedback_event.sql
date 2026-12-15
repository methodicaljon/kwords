-- parent_feedback: one tap from Grown-ups, with an optional short note in detail.
-- Apply this before the page that posts the new event, or the insert is rejected.

alter table public.kw_events add column if not exists detail text;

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
    'parent_feedback'::text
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
