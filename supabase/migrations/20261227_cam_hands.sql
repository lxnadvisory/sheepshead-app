-- APPLIED Dec 27, 2026 (Jake OK'd). Camera scoring experiment: the camera's own
-- read of each hand, kept apart from the real sessions/hands tables so the two
-- can be compared (/cam?compare).
create table public.cam_hands (
  id               uuid primary key default gen_random_uuid(),
  created_at       timestamptz not null default now(),
  session_id       uuid references public.sessions(id) on delete set null,  -- the real night it shadows (null = practice only)
  hand_number      integer,                 -- the real hand number it should match
  started_at       timestamptz,
  ended_at         timestamptz,
  dealer_pid       text,
  seat_order       text[],                  -- dealt in, in play order (first = led trick 1)
  sit_outs         text[],
  picker_pid       text,
  picker_source    text,                    -- 'camera' (guessed, not corrected) | 'tap'
  partner_pid      text,
  called_jack      text,                    -- JD, or the call-up jack
  is_alone         boolean,
  blind            text[],                  -- only if the blind was seen face up
  bury             text[],                  -- the 2 cards never played
  tricks           jsonb,                   -- [{n, leader, winner, points, plays:[{pid, card, source, conf, at}]}]
  picker_points    integer,                 -- picker + partner, bury included
  defender_points  integer,
  picker_side_tricks integer,
  tier             text,
  shed_clean       boolean,
  no_tricks        boolean,
  smith_rule       boolean,
  blitzes          jsonb,                   -- {pid: {black, red}}
  crackers         text[],
  recrackers       text[],
  doubler_count    integer,
  mult             real,
  scores           jsonb,                   -- {pid: delta}
  flags            jsonb,                   -- misreads fixed, renege / out-of-turn warnings, cloud reads used
  video            jsonb,                   -- {file, start_s, end_s} into the phone's recording
  app_version      text
);
create index cam_hands_session_idx on public.cam_hands (session_id, hand_number);

alter table public.cam_hands enable row level security;
create policy "cam_hands read"   on public.cam_hands for select to anon, authenticated using (true);
create policy "cam_hands insert" on public.cam_hands for insert to anon, authenticated with check (true);
create policy "cam_hands update" on public.cam_hands for update to anon, authenticated using (true) with check (true);
