-- weekly_recap_shown and Add to Home Screen events.
-- Apply this before the page that posts the new events, or the insert is rejected.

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
